import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import type { users, otp_purpose_type } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { OAuth2Client, TokenPayload } from 'google-auth-library';
import { Twilio } from 'twilio';
import { PrismaService } from '../prisma/prisma.service';
import { LoyaltyService } from '../loyalty/loyalty.service';
import {
  RegisterDto,
  AuthProviderDto,
  LoginDto,
  OtpChannelDto,
  SendOtpDto,
  VerifyOtpDto,
  GoogleAuthDto,
  AppleAuthDto,
} from './dto';
import { JwtPayload } from './strategies/jwt.strategy';

const MAX_OTP_FAILED_ATTEMPTS = 5;
const OTP_LOCKOUT_TTL_MS = 15 * 60 * 1000;
const OTP_ATTEMPTS_MAX_ENTRIES = 5_000;
const TWILIO_HTTP_TIMEOUT_MS = 5_000;
/** Token scope BackendAdminweb's rider portal and socket gateway accept. */
const RIDER_SCOPE = 'rider';

type RiderSessionProfile = { id: string; vehicle_type: string };

interface AppleJwk extends crypto.JsonWebKey {
  kid: string;
  kty: string;
  alg?: string;
}

interface AppleTokenPayload {
  iss?: string;
  aud?: string | string[];
  exp?: number;
  sub?: string;
  email?: string;
  email_verified?: boolean | string;
}

const APPLE_KEYS_URL = 'https://appleid.apple.com/auth/keys';
const APPLE_ISSUER = 'https://appleid.apple.com';
const APPLE_DEFAULT_CLIENT_ID = 'com.juniormatias.fastgo';
const APPLE_KEYS_CACHE_TTL_MS = 60 * 60 * 1000;
const APPLE_KEYS_TIMEOUT_MS = 5_000;

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly googleClient: OAuth2Client;
  private readonly twilioClient: Twilio | null;
  private readonly twilioPhone: string | null;
  private appleKeysCache: { keys: AppleJwk[]; expiresAt: number } | null = null;
  // shortcut: in-memory OTP attempt lockout; move to Redis for shared lockout across instances
  private readonly otpFailedAttempts = new Map<
    string,
    { count: number; expiresAt: number }
  >();

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private readonly loyaltyService: LoyaltyService,
  ) {
    const clientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
    this.googleClient = new OAuth2Client(clientId);

    const accountSid = this.configService.get<string>('TWILIO_ACCOUNT_SID');
    const authToken = this.configService.get<string>('TWILIO_AUTH_TOKEN');
    this.twilioPhone =
      this.configService.get<string>('TWILIO_PHONE_NUMBER') || null;

    if (accountSid && authToken) {
      this.twilioClient = new Twilio(accountSid, authToken, {
        timeout: TWILIO_HTTP_TIMEOUT_MS,
      });
      this.logger.log('Twilio configurado correctamente');
    } else {
      this.twilioClient = null;
    }
  }

  async register(dto: RegisterDto) {
    if (dto.auth_provider === AuthProviderDto.GOOGLE) {
      if (!dto.google_token) {
        throw new BadRequestException('Se requiere un token de Google');
      }
      return this.googleAuth({ id_token: dto.google_token });
    }

    if (dto.auth_provider === AuthProviderDto.APPLE) {
      if (!dto.apple_token) {
        throw new BadRequestException('Se requiere un token de Apple');
      }
      return this.appleAuth({
        identity_token: dto.apple_token,
        first_name: dto.first_name,
        last_name: dto.last_name,
      });
    }

    if (
      dto.auth_provider === AuthProviderDto.EMAIL &&
      (!dto.email || !dto.password)
    ) {
      throw new BadRequestException(
        'Email y contraseña son requeridos para registro con email',
      );
    }

    if (dto.auth_provider === AuthProviderDto.PHONE) {
      if (!dto.phone_e164) {
        throw new BadRequestException(
          'El teléfono es requerido para registro con teléfono',
        );
      }
      if (!dto.otp_code) {
        throw new BadRequestException(
          'El código OTP es requerido para registro con teléfono',
        );
      }
    }

    if (dto.phone_e164) {
      const exists = await this.prisma.users.findUnique({
        where: { phone_e164: dto.phone_e164 },
      });
      if (exists) throw new ConflictException('El teléfono ya está registrado');
    }

    if (dto.email) {
      const exists = await this.prisma.users.findUnique({
        where: { email: dto.email },
      });
      if (exists) throw new ConflictException('El email ya está registrado');
    }

    if (
      dto.auth_provider === AuthProviderDto.PHONE &&
      dto.phone_e164 &&
      dto.otp_code
    ) {
      await this.verifyOtpInternal(dto.phone_e164, dto.otp_code, 'register');
    }

    let passwordHash: string | null = null;
    if (dto.password) {
      passwordHash = await bcrypt.hash(dto.password, 10);
    }

    const userId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();
    const tokens = await this.generateTokens(userId, ['customer'], sessionId);

    const user = await this.prisma.$transaction(async (tx) => {
      const createdUser = await this._createCustomer(tx, {
        id: userId,
        first_name: dto.first_name?.trim() || 'Usuario',
        last_name: dto.last_name,
        phone_e164: dto.phone_e164,
        email: dto.email,
        password_hash: passwordHash,
        auth_provider: dto.auth_provider,
        is_phone_verified: dto.auth_provider === AuthProviderDto.PHONE,
      });

      await tx.user_sessions.create({
        data: this.sessionData(sessionId, createdUser.id, tokens.refresh_token),
      });

      return createdUser;
    });

    await this._grantWelcomeLoyalty(user.id);

    return {
      user: {
        id: user.id,
        first_name: user.first_name,
        last_name: user.last_name,
        email: user.email,
        phone_e164: user.phone_e164,
        ...this.sessionRole(null),
      },
      ...tokens,
    };
  }

  async login(dto: LoginDto) {
    let user: users | null = null;

    if (dto.phone_e164) {
      user = await this.prisma.users.findUnique({
        where: { phone_e164: dto.phone_e164 },
      });
    } else if (dto.email) {
      user = await this.prisma.users.findUnique({
        where: { email: dto.email },
      });
    }

    let signedUp = false;
    if (!user && dto.phone_e164 && dto.otp_code && !dto.password) {
      // Phone OTP is "sign in or sign up": a verified number with no account
      // becomes a new customer, like a first Google sign-in.
      await this.verifyOtpInternal(dto.phone_e164, dto.otp_code, 'login');
      signedUp = true;
      user = await this._signUpVerifiedPhone(dto.phone_e164);
    }

    if (!user) {
      throw new UnauthorizedException('Credenciales inválidas');
    }

    if (user.status !== 'active') {
      throw new UnauthorizedException('Cuenta no activa');
    }

    if (!signedUp) {
      if (dto.password) {
        if (!user.password_hash) {
          throw new BadRequestException(
            'Esta cuenta no usa contraseña. Intenta con OTP o Google.',
          );
        }
        const valid = await bcrypt.compare(dto.password, user.password_hash);
        if (!valid) throw new UnauthorizedException('Credenciales inválidas');
      } else if (dto.otp_code) {
        await this.verifyOtpInternal(
          dto.phone_e164 || dto.email!,
          dto.otp_code,
          'login',
        );
      } else {
        throw new BadRequestException('Debes proporcionar password o otp_code');
      }
    }

    await this.prisma.users.update({
      where: { id: user.id },
      data: { last_login_at: new Date() },
    });

    const roles = await this.getUserRoles(user.id);
    const rider = await this.activeRiderProfile(user.id, roles);
    const sessionId = crypto.randomUUID();
    const tokens = await this.generateTokens(
      user.id,
      roles,
      sessionId,
      rider?.id,
    );
    await this.createSession(sessionId, user.id, tokens.refresh_token);

    return {
      user: {
        id: user.id,
        first_name: user.first_name,
        last_name: user.last_name,
        email: user.email,
        phone_e164: user.phone_e164,
        ...this.sessionRole(rider),
      },
      is_new_user: signedUp,
      ...tokens,
    };
  }

  async sendOtp(dto: SendOtpDto) {
    const provider = this.configService.get<string>('OTP_PROVIDER', 'local');
    if (provider !== 'local' && provider !== 'twilio') {
      throw new BadRequestException('Proveedor OTP no configurado');
    }
    if (provider === 'local' && process.env.NODE_ENV === 'production') {
      throw new BadRequestException('Proveedor OTP no disponible');
    }
    if (provider === 'twilio') {
      if (dto.channel !== OtpChannelDto.SMS) {
        throw new BadRequestException(
          'El proveedor Twilio solo soporta el canal SMS',
        );
      }
      if (!this.twilioClient || !this.twilioPhone) {
        throw new BadRequestException(
          'Twilio no configurado. Revisa TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN y TWILIO_PHONE_NUMBER en .env',
        );
      }
    }
    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const codeHash = await bcrypt.hash(otpCode, 10);
    const expiryMinutes = this.configService.get<number>(
      'OTP_EXPIRY_MINUTES',
      5,
    );

    let userId: string | null = null;
    const user = await this.prisma.users.findFirst({
      where: {
        OR: [{ phone_e164: dto.target }, { email: dto.target }],
      },
    });
    if (user) userId = user.id;

    await this.prisma.otp_verifications.create({
      data: {
        user_id: userId,
        target: dto.target,
        channel: dto.channel,
        purpose: dto.purpose,
        code_hash: codeHash,
        expires_at: new Date(Date.now() + expiryMinutes * 60 * 1000),
      },
    });

    if (provider === 'twilio') {
      if (!this.twilioClient || !this.twilioPhone) {
        throw new BadRequestException(
          'Twilio no configurado. Revisa TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN y TWILIO_PHONE_NUMBER en .env',
        );
      }

      try {
        await this.twilioClient.messages.create({
          body: `Tu codigo de verificacion es: ${otpCode}. Expira en ${expiryMinutes} minutos.`,
          from: this.twilioPhone,
          to: dto.target,
        });
        this.logger.log(`SMS enviado a ${dto.target} via Twilio`);
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`Error enviando SMS via Twilio: ${message}`);
        // Twilio Trial: solo envía a números verificados (códigos 21608, 21614)
        const code =
          typeof error === 'object' && error !== null
            ? 'code' in error
              ? error.code
              : 'status' in error
                ? error.status
                : undefined
            : undefined;
        if (code === 21608 || code === 21614 || message.includes('verified')) {
          throw new BadRequestException(
            'Cuenta Twilio Trial: solo puedes enviar SMS a números verificados. ' +
              'Añade el número en https://console.twilio.com o usa OTP_PROVIDER=local para pruebas.',
          );
        }
        throw new BadRequestException(
          'No se pudo enviar el SMS. Verifica el numero de telefono.',
        );
      }
    } else {
      this.logger.warn(`[DEV] OTP para ${dto.target}: ${otpCode}`);
    }

    return {
      message: 'Código OTP enviado',
      expires_in_seconds: expiryMinutes * 60,
      ...(provider === 'local' && process.env.NODE_ENV !== 'production'
        ? { dev_code: otpCode }
        : {}),
    };
  }

  async verifyOtp(dto: VerifyOtpDto) {
    const verified = await this.verifyOtpInternal(
      dto.target,
      dto.code,
      dto.purpose,
    );
    return { verified, message: 'OTP verificado correctamente' };
  }

  /**
   * Google Sign-In para Android.
   * Recibe el id_token que Flutter obtiene con google_sign_in
   * y lo verifica con la API de Google server-side.
   * Si el usuario no existe, lo crea automáticamente.
   */
  async googleAuth(dto: GoogleAuthDto) {
    const clientId = this.configService.get<string>('GOOGLE_CLIENT_ID');
    if (!clientId) {
      throw new BadRequestException(
        'Google Sign-In no configurado. Agrega GOOGLE_CLIENT_ID en .env (usa el Web Client ID de Google Cloud Console)',
      );
    }

    let payload: TokenPayload | undefined;
    try {
      const ticket = await this.googleClient.verifyIdToken({
        idToken: dto.id_token,
        audience: clientId,
      });
      payload = ticket.getPayload();
    } catch {
      throw new UnauthorizedException('Token de Google inválido o expirado');
    }

    if (!payload || !payload.sub) {
      throw new UnauthorizedException(
        'No se pudo verificar la identidad de Google',
      );
    }

    return this._socialAuth({
      provider: 'google',
      subjectField: 'google_sub',
      subject: payload.sub,
      email: payload.email || null,
      emailVerified: payload.email_verified === true,
      firstName: payload.given_name || payload.name || 'Usuario',
      lastName: payload.family_name || null,
      photoUrl: payload.picture || null,
    });
  }

  /**
   * Sign in with Apple (iOS/macOS). Verifies the identity token JWT
   * cryptographically against Apple's published JWKS.
   */
  async appleAuth(dto: AppleAuthDto) {
    const payload = await this.verifyAppleIdentityToken(dto.identity_token);
    const emailVerified =
      payload.email_verified === true || payload.email_verified === 'true';

    return this._socialAuth({
      provider: 'apple',
      subjectField: 'apple_sub',
      subject: payload.sub!,
      email: payload.email || null,
      emailVerified,
      firstName: dto.first_name?.trim() || 'Usuario',
      lastName: dto.last_name?.trim() || null,
      photoUrl: null,
    });
  }

  private async _socialAuth(params: {
    provider: 'google' | 'apple';
    subjectField: 'google_sub' | 'apple_sub';
    subject: string;
    email: string | null;
    emailVerified: boolean;
    firstName: string;
    lastName: string | null;
    photoUrl: string | null;
  }) {
    const {
      provider,
      subjectField,
      subject,
      email,
      emailVerified,
      firstName,
      lastName,
      photoUrl,
    } = params;

    const { user, isNewUser, createdNewUser, tokens, rider } =
      await this.prisma.$transaction(async (tx) => {
        let existingUser = await tx.users.findUnique({
          where:
            subjectField === 'google_sub'
              ? { google_sub: subject }
              : { apple_sub: subject },
        });
        let created = false;

        if (!existingUser && email && emailVerified) {
          existingUser = await tx.users.findUnique({
            where: { email },
          });
          if (existingUser) {
            const linkedSub = existingUser[subjectField];
            if (
              existingUser.status !== 'active' ||
              (linkedSub && linkedSub !== subject)
            ) {
              throw new UnauthorizedException(
                'Cuenta no disponible para vinculación',
              );
            }
            existingUser = await tx.users.update({
              where: {
                id: existingUser.id,
                status: 'active',
                AND: [
                  subjectField === 'google_sub'
                    ? { google_sub: existingUser.google_sub }
                    : { apple_sub: existingUser.apple_sub },
                ],
              },
              data: {
                ...(subjectField === 'google_sub'
                  ? { google_sub: subject }
                  : { apple_sub: subject }),
                photo_url: existingUser.photo_url || photoUrl,
                is_email_verified: true,
              },
            });
          }
        }

        if (!existingUser) {
          existingUser = await this._createCustomer(tx, {
            ...(subjectField === 'google_sub'
              ? { google_sub: subject }
              : { apple_sub: subject }),
            email,
            first_name: firstName,
            last_name: lastName,
            photo_url: photoUrl,
            auth_provider: provider,
            is_email_verified: !!email && emailVerified,
          });
          created = true;
        }

        if (existingUser.status !== 'active') {
          throw new UnauthorizedException('Cuenta suspendida o eliminada');
        }

        const firstLogin = !existingUser.last_login_at;

        await tx.users.update({
          where: { id: existingUser.id },
          data: { last_login_at: new Date() },
        });

        const userRoles = await tx.user_roles.findMany({
          where: { user_id: existingUser.id },
          include: { roles: true },
        });
        const roles = userRoles.map((ur) => ur.roles.code);
        const riderProfile = await this.activeRiderProfile(
          existingUser.id,
          roles,
          tx,
        );
        const sessionId = crypto.randomUUID();
        const issuedTokens = await this.generateTokens(
          existingUser.id,
          roles,
          sessionId,
          riderProfile?.id,
        );
        await tx.user_sessions.create({
          data: this.sessionData(
            sessionId,
            existingUser.id,
            issuedTokens.refresh_token,
          ),
        });

        return {
          user: existingUser,
          isNewUser: firstLogin,
          createdNewUser: created,
          tokens: issuedTokens,
          rider: riderProfile,
        };
      });

    if (createdNewUser) {
      await this._grantWelcomeLoyalty(user.id);
    }

    return {
      user: {
        id: user.id,
        first_name: user.first_name,
        last_name: user.last_name,
        email: user.email,
        phone_e164: user.phone_e164,
        photo_url: user.photo_url,
        ...this.sessionRole(rider),
      },
      is_new_user: isNewUser,
      ...tokens,
    };
  }

  private async verifyAppleIdentityToken(
    identityToken: string,
  ): Promise<AppleTokenPayload> {
    const parts = identityToken.split('.');
    if (parts.length !== 3) {
      throw new UnauthorizedException('Token de Apple inválido');
    }

    let header: { kid?: string; alg?: string };
    let payload: AppleTokenPayload;
    try {
      header = JSON.parse(
        Buffer.from(parts[0], 'base64url').toString('utf8'),
      ) as { kid?: string; alg?: string };
      payload = JSON.parse(
        Buffer.from(parts[1], 'base64url').toString('utf8'),
      ) as AppleTokenPayload;
    } catch {
      throw new UnauthorizedException('Token de Apple inválido');
    }

    if (header.alg !== 'RS256' || !header.kid) {
      throw new UnauthorizedException('Token de Apple inválido');
    }

    const key = await this.getAppleSigningKey(header.kid);
    const publicKey = crypto.createPublicKey({ key, format: 'jwk' });
    const signedInput = Buffer.from(`${parts[0]}.${parts[1]}`, 'utf8');
    const signature = Buffer.from(parts[2], 'base64url');
    const verified = crypto.verify(
      'RSA-SHA256',
      signedInput,
      publicKey,
      signature,
    );
    if (!verified) {
      throw new UnauthorizedException('Firma de token de Apple inválida');
    }

    const allowedAudiences = (
      this.configService.get<string>('APPLE_CLIENT_IDS') ||
      APPLE_DEFAULT_CLIENT_ID
    )
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);

    const audList = Array.isArray(payload.aud)
      ? payload.aud
      : payload.aud
        ? [payload.aud]
        : [];
    const audienceValid = audList.some((aud) => allowedAudiences.includes(aud));

    if (
      payload.iss !== APPLE_ISSUER ||
      !audienceValid ||
      typeof payload.exp !== 'number' ||
      payload.exp * 1000 <= Date.now() ||
      !payload.sub
    ) {
      throw new UnauthorizedException('Token de Apple inválido o expirado');
    }

    return payload;
  }

  private async getAppleSigningKey(kid: string): Promise<AppleJwk> {
    const now = Date.now();
    let keys =
      this.appleKeysCache && this.appleKeysCache.expiresAt > now
        ? this.appleKeysCache.keys
        : null;

    let match = keys?.find((k) => k.kid === kid && k.kty === 'RSA');
    if (!match) {
      const response = await fetch(APPLE_KEYS_URL, {
        signal: AbortSignal.timeout(APPLE_KEYS_TIMEOUT_MS),
      }).catch(() => null);
      if (!response?.ok) {
        throw new UnauthorizedException(
          'No se pudieron verificar las llaves de Apple',
        );
      }
      let body: { keys?: AppleJwk[] };
      try {
        body = (await response.json()) as { keys?: AppleJwk[] };
      } catch {
        throw new UnauthorizedException(
          'No se pudieron verificar las llaves de Apple',
        );
      }
      keys = Array.isArray(body.keys) ? body.keys : [];
      this.appleKeysCache = {
        keys,
        expiresAt: Date.now() + APPLE_KEYS_CACHE_TTL_MS,
      };
      match = keys.find((k) => k.kid === kid && k.kty === 'RSA');
    }

    if (!match) {
      throw new UnauthorizedException('Llave de Apple no encontrada');
    }
    return match;
  }

  async refreshTokens(refreshToken: string) {
    try {
      const payload = this.jwtService.verify<JwtPayload & { jti?: string }>(
        refreshToken,
        {
          secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
        },
      );

      const jti = payload?.jti;
      if (!jti || typeof jti !== 'string' || typeof payload.sub !== 'string') {
        throw new UnauthorizedException('Refresh token inválido o expirado');
      }

      const session = await this.prisma.user_sessions.findUnique({
        where: { id: jti },
      });

      if (!session || session.user_id !== payload.sub) {
        throw new UnauthorizedException('Sesión no válida o expirada');
      }

      if (session.revoked_at) {
        // Replay detected: revoke all active sessions for this user.
        await this.prisma.user_sessions.updateMany({
          where: { user_id: session.user_id, revoked_at: null },
          data: { revoked_at: new Date() },
        });
        throw new UnauthorizedException('Sesión revocada');
      }

      if (session.expires_at <= new Date()) {
        throw new UnauthorizedException('Sesión no válida o expirada');
      }

      const expectedHash = Buffer.from(session.refresh_token_hash, 'utf8');
      const providedHash = Buffer.from(
        this.hashRefreshToken(refreshToken),
        'utf8',
      );
      if (
        expectedHash.length !== providedHash.length ||
        !crypto.timingSafeEqual(expectedHash, providedHash)
      ) {
        throw new UnauthorizedException('Refresh token inválido o expirado');
      }

      const user = await this.prisma.users.findUnique({
        where: { id: payload.sub },
      });
      if (!user || user.status !== 'active') {
        throw new UnauthorizedException('Usuario no válido');
      }

      const roles = await this.getUserRoles(user.id);
      // A rider-scoped session stays rider-scoped only while the rider is
      // still active; a paused or suspended rider must sign in again.
      let riderProfileId: string | undefined;
      if (payload.scope === RIDER_SCOPE) {
        const rider = await this.activeRiderProfile(user.id, roles);
        if (!rider || rider.id !== payload.rider_profile_id) {
          throw new UnauthorizedException(
            'Tu cuenta de repartidor no está activa',
          );
        }
        riderProfileId = rider.id;
      }
      const newSessionId = crypto.randomUUID();
      const tokens = await this.generateTokens(
        user.id,
        roles,
        newSessionId,
        riderProfileId,
      );
      await this.prisma.$transaction(async (tx) => {
        const revoked = await tx.user_sessions.updateMany({
          where: {
            id: session.id,
            revoked_at: null,
            expires_at: { gt: new Date() },
          },
          data: { revoked_at: new Date() },
        });
        if (revoked.count !== 1) {
          throw new UnauthorizedException('Sesión no válida o expirada');
        }
        await tx.user_sessions.create({
          data: this.sessionData(newSessionId, user.id, tokens.refresh_token),
        });
      });

      return tokens;
    } catch (err) {
      if (err instanceof UnauthorizedException) throw err;
      throw new UnauthorizedException('Refresh token inválido o expirado');
    }
  }

  async logout(userId: string) {
    await this.prisma.user_sessions.updateMany({
      where: { user_id: userId, revoked_at: null },
      data: { revoked_at: new Date() },
    });
    return { message: 'Sesión cerrada correctamente' };
  }

  private async _createCustomer(
    tx: Prisma.TransactionClient,
    data: Omit<Prisma.usersUncheckedCreateInput, 'status'>,
  ) {
    const user = await tx.users.create({ data: { ...data, status: 'active' } });
    const customerRole = await tx.roles.findUnique({
      where: { code: 'customer' },
    });
    if (customerRole) {
      await tx.user_roles.create({
        data: {
          user_id: user.id,
          role_id: customerRole.id,
          scope_type: 'platform',
        },
      });
    }
    return user;
  }

  /** Creates the customer for a phone number whose OTP was just verified. */
  private async _signUpVerifiedPhone(phoneE164: string): Promise<users> {
    try {
      const user = await this.prisma.$transaction((tx) =>
        this._createCustomer(tx, {
          phone_e164: phoneE164,
          first_name: 'Usuario',
          auth_provider: 'phone',
          is_phone_verified: true,
        }),
      );
      await this._grantWelcomeLoyalty(user.id);
      return user;
    } catch (error: unknown) {
      // A concurrent request created the same number first: sign into it.
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await this.prisma.users.findUnique({
          where: { phone_e164: phoneE164 },
        });
        if (existing) return existing;
      }
      throw error;
    }
  }

  private async _grantWelcomeLoyalty(userId: string) {
    try {
      await this.loyaltyService.createWelcomeAccount(userId);
    } catch (err) {
      this.logger.error(
        `No se pudo crear la cuenta de lealtad user=${userId}`,
        err,
      );
    }
  }

  private hashRefreshToken(refreshToken: string): string {
    return crypto.createHash('sha256').update(refreshToken).digest('hex');
  }

  private async generateTokens(
    userId: string,
    roles: string[],
    sessionId: string,
    riderProfileId?: string,
  ): Promise<{ access_token: string; refresh_token: string }> {
    const payload: JwtPayload = riderProfileId
      ? {
          sub: userId,
          roles,
          rider_profile_id: riderProfileId,
          scope: RIDER_SCOPE,
        }
      : { sub: userId, roles };

    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: this.configService.getOrThrow<string>('JWT_SECRET'),
        expiresIn: this.configService.get<
          NonNullable<JwtSignOptions['expiresIn']>
        >('JWT_EXPIRES_IN', '15m'),
      }),
      this.jwtService.signAsync(
        { ...payload, jti: sessionId },
        {
          secret: this.configService.getOrThrow<string>('JWT_REFRESH_SECRET'),
          expiresIn: this.configService.get<
            NonNullable<JwtSignOptions['expiresIn']>
          >('JWT_REFRESH_EXPIRES_IN', '7d'),
        },
      ),
    ]);

    return { access_token: accessToken, refresh_token: refreshToken };
  }

  private async createSession(
    sessionId: string,
    userId: string,
    refreshToken: string,
  ) {
    await this.prisma.user_sessions.create({
      data: this.sessionData(sessionId, userId, refreshToken),
    });
  }

  private sessionData(sessionId: string, userId: string, refreshToken: string) {
    const payload = this.jwtService.decode<{ exp?: number }>(refreshToken);
    if (typeof payload?.exp !== 'number') {
      throw new Error('Refresh token sin expiración');
    }
    return {
      id: sessionId,
      user_id: userId,
      refresh_token_hash: this.hashRefreshToken(refreshToken),
      expires_at: new Date(payload.exp * 1000),
    };
  }

  private async getUserRoles(userId: string): Promise<string[]> {
    const userRoles = await this.prisma.user_roles.findMany({
      where: { user_id: userId },
      include: { roles: true },
    });
    return userRoles.map((ur) => ur.roles.code);
  }

  /**
   * The rider profile a session is scoped to. Only accounts holding the
   * `rider` role with an active profile open the rider console; everyone
   * else, riders pending review or paused included, signs in as a customer.
   */
  private async activeRiderProfile(
    userId: string,
    roles: string[],
    db: Pick<Prisma.TransactionClient, 'rider_profiles'> = this.prisma,
  ): Promise<RiderSessionProfile | null> {
    if (!roles.includes(RIDER_SCOPE)) return null;
    const profile = await db.rider_profiles.findUnique({
      where: { user_id: userId },
      select: { id: true, vehicle_type: true, status: true },
    });
    if (profile?.status !== 'active') return null;
    return { id: profile.id, vehicle_type: profile.vehicle_type };
  }

  /** Tells the app which experience the issued session opens. */
  private sessionRole(rider: RiderSessionProfile | null) {
    return rider
      ? {
          role: 'rider' as const,
          rider_profile_id: rider.id,
          vehicle_type: rider.vehicle_type,
        }
      : { role: 'customer' as const };
  }

  private recordOtpFailure(attemptKey: string): void {
    const now = Date.now();
    const existing = this.otpFailedAttempts.get(attemptKey);
    const nextCount =
      existing && existing.expiresAt > now ? existing.count + 1 : 1;
    if (this.otpFailedAttempts.has(attemptKey)) {
      this.otpFailedAttempts.delete(attemptKey);
    } else if (this.otpFailedAttempts.size >= OTP_ATTEMPTS_MAX_ENTRIES) {
      const oldestKey = this.otpFailedAttempts.keys().next().value;
      if (oldestKey !== undefined) {
        this.otpFailedAttempts.delete(oldestKey);
      }
    }
    this.otpFailedAttempts.set(attemptKey, {
      count: nextCount,
      expiresAt: now + OTP_LOCKOUT_TTL_MS,
    });
  }

  private async verifyOtpInternal(
    target: string,
    code: string,
    purpose: otp_purpose_type,
  ): Promise<boolean> {
    const attemptKey = `${target}:${purpose}`;
    const attempts = this.otpFailedAttempts.get(attemptKey);
    if (attempts) {
      if (attempts.expiresAt <= Date.now()) {
        this.otpFailedAttempts.delete(attemptKey);
      } else if (attempts.count >= MAX_OTP_FAILED_ATTEMPTS) {
        throw new HttpException(
          'Demasiados intentos fallidos. Intenta nuevamente más tarde.',
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    const otp = await this.prisma.otp_verifications.findFirst({
      where: {
        target,
        purpose,
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
    });

    if (!otp || otp.consumed_at || otp.expires_at <= new Date()) {
      throw new BadRequestException('OTP no encontrado o expirado');
    }

    const valid = await bcrypt.compare(code, otp.code_hash);
    if (!valid) {
      this.recordOtpFailure(attemptKey);
      throw new BadRequestException('Código OTP incorrecto');
    }

    const consumed = await this.prisma.otp_verifications.updateMany({
      where: { id: otp.id, consumed_at: null, expires_at: { gt: new Date() } },
      data: { consumed_at: new Date() },
    });
    if (consumed.count !== 1) {
      throw new BadRequestException('OTP no encontrado o expirado');
    }

    this.otpFailedAttempts.delete(attemptKey);
    return true;
  }
}
