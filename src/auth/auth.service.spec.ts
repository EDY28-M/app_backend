import {
  BadRequestException,
  HttpStatus,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'crypto';
import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { AuthProviderDto, OtpChannelDto, OtpPurposeDto } from './dto';
import { PrismaService } from '../prisma/prisma.service';
import { LoyaltyService } from '../loyalty/loyalty.service';

describe('AuthService regression checks', () => {
  const jwt = new JwtService();
  const config = new ConfigService({
    JWT_SECRET: 'unit-test-access-secret',
    JWT_REFRESH_SECRET: 'unit-test-refresh-secret',
    JWT_REFRESH_EXPIRES_IN: '2h',
    OTP_PROVIDER: 'local',
  });
  const prisma = {
    otp_verifications: {
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
    user_sessions: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
    users: {
      findUnique: jest.fn(),
      create: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    rider_profiles: { findUnique: jest.fn() },
    roles: { findUnique: jest.fn() },
    user_roles: { findMany: jest.fn(), create: jest.fn() },
    $transaction: jest.fn(),
  };
  const loyaltyService = { createWelcomeAccount: jest.fn() };
  const service = new AuthService(
    prisma as unknown as PrismaService,
    jwt,
    config,
    loyaltyService as unknown as LoyaltyService,
  );
  const otpDto = {
    target: '+51911111111',
    code: '123456',
    purpose: OtpPurposeDto.LOGIN,
  };

  beforeEach(() => jest.resetAllMocks());

  it('rejects Google registration without a verified token', async () => {
    await expect(
      service.register({
        first_name: 'Test',
        auth_provider: AuthProviderDto.GOOGLE,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rejects the latest consumed OTP without falling back to an older one', async () => {
    prisma.otp_verifications.findFirst.mockResolvedValue({
      consumed_at: new Date(),
      expires_at: new Date(Date.now() + 60_000),
    });
    await expect(service.verifyOtp(otpDto)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.otp_verifications.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { target: otpDto.target, purpose: otpDto.purpose },
      }),
    );
    expect(prisma.otp_verifications.updateMany).not.toHaveBeenCalled();
  });

  it('allows only one of two concurrent OTP consumers', async () => {
    prisma.otp_verifications.findFirst.mockResolvedValue({
      id: 'otp',
      consumed_at: null,
      expires_at: new Date(Date.now() + 60_000),
      code_hash: await bcrypt.hash(otpDto.code, 4),
    });
    prisma.otp_verifications.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const results = await Promise.allSettled([
      service.verifyOtp(otpDto),
      service.verifyOtp(otpDto),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });

  it('blocks local OTP delivery in production', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      await expect(
        service.sendOtp({
          target: otpDto.target,
          purpose: otpDto.purpose,
          channel: OtpChannelDto.SMS,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
      expect(prisma.otp_verifications.create).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous;
    }
  });

  function prepareRefresh() {
    const token = jwt.sign(
      { sub: 'user-1', jti: 'session-1' },
      { secret: config.getOrThrow('JWT_REFRESH_SECRET'), expiresIn: '2h' },
    );
    prisma.user_sessions.findUnique.mockResolvedValue({
      id: 'session-1',
      user_id: 'user-1',
      revoked_at: null,
      expires_at: new Date(Date.now() + 60_000),
      refresh_token_hash: createHash('sha256').update(token).digest('hex'),
    });
    prisma.users.findUnique.mockResolvedValue({
      id: 'user-1',
      status: 'active',
    });
    prisma.user_roles.findMany.mockResolvedValue([
      { roles: { code: 'customer' } },
    ]);
    prisma.$transaction.mockImplementation(
      (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma),
    );
    return token;
  }

  it('rejects a second concurrent refresh and stores the actual JWT expiry', async () => {
    const token = prepareRefresh();
    prisma.user_sessions.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });
    const results = await Promise.allSettled([
      service.refreshTokens(token),
      service.refreshTokens(token),
    ]);
    const success = results.find((r) => r.status === 'fulfilled');
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.find((r) => r.status === 'rejected');
    expect(rejected?.reason as unknown).toBeInstanceOf(UnauthorizedException);
    expect(prisma.user_sessions.create).toHaveBeenCalledTimes(1);
    if (success?.status !== 'fulfilled')
      throw new Error('Expected refresh to succeed');
    const { exp } = jwt.decode<{ exp: number }>(success.value.refresh_token);
    const [[sessionCall]] = prisma.user_sessions.create.mock.calls as Array<
      [{ data: { expires_at: Date } }]
    >;
    expect(sessionCall.data.expires_at).toEqual(new Date(exp * 1000));
  });

  describe('rider-scoped sessions', () => {
    const password = 'unit-test-password';
    let passwordHash: string;

    beforeAll(async () => {
      passwordHash = await bcrypt.hash(password, 4);
    });

    function prepareLogin(riderStatus: string | null) {
      prisma.users.findUnique.mockResolvedValue({
        id: 'user-1',
        status: 'active',
        email: 'rider@test.pe',
        first_name: 'Jose',
        last_name: null,
        phone_e164: null,
        password_hash: passwordHash,
      });
      prisma.user_roles.findMany.mockResolvedValue(
        riderStatus === null
          ? [{ roles: { code: 'customer' } }]
          : [{ roles: { code: 'customer' } }, { roles: { code: 'rider' } }],
      );
      prisma.rider_profiles.findUnique.mockResolvedValue(
        riderStatus === null
          ? null
          : { id: 'rider-1', vehicle_type: 'motorcycle', status: riderStatus },
      );
    }

    it('opens the rider console for an active rider', async () => {
      prepareLogin('active');
      const result = await service.login({ email: 'rider@test.pe', password });

      expect(result.user).toMatchObject({
        role: 'rider',
        rider_profile_id: 'rider-1',
        vehicle_type: 'motorcycle',
      });
      const access = jwt.decode<Record<string, unknown>>(result.access_token);
      expect(access).toMatchObject({
        sub: 'user-1',
        rider_profile_id: 'rider-1',
        scope: 'rider',
      });
      const refresh = jwt.decode<Record<string, unknown>>(result.refresh_token);
      expect(refresh.scope).toBe('rider');
      expect(typeof refresh.jti).toBe('string');
    });

    it('signs a paused rider in as a customer', async () => {
      prepareLogin('paused');
      const result = await service.login({ email: 'rider@test.pe', password });

      expect(result.user.role).toBe('customer');
      expect(result.user).not.toHaveProperty('rider_profile_id');
      const access = jwt.decode<Record<string, unknown>>(result.access_token);
      expect(access).not.toHaveProperty('rider_profile_id');
      expect(access).not.toHaveProperty('scope');
    });

    it('signs a plain customer in without touching rider profiles', async () => {
      prepareLogin(null);
      const result = await service.login({ email: 'rider@test.pe', password });

      expect(result.user.role).toBe('customer');
      expect(prisma.rider_profiles.findUnique).not.toHaveBeenCalled();
    });

    function prepareRiderRefresh(riderStatus: string) {
      const token = jwt.sign(
        {
          sub: 'user-1',
          roles: ['customer', 'rider'],
          rider_profile_id: 'rider-1',
          scope: 'rider',
          jti: 'session-1',
        },
        { secret: config.getOrThrow('JWT_REFRESH_SECRET'), expiresIn: '2h' },
      );
      prepareRefresh();
      prisma.user_sessions.findUnique.mockResolvedValue({
        id: 'session-1',
        user_id: 'user-1',
        revoked_at: null,
        expires_at: new Date(Date.now() + 60_000),
        refresh_token_hash: createHash('sha256').update(token).digest('hex'),
      });
      prisma.user_roles.findMany.mockResolvedValue([
        { roles: { code: 'customer' } },
        { roles: { code: 'rider' } },
      ]);
      prisma.rider_profiles.findUnique.mockResolvedValue({
        id: 'rider-1',
        vehicle_type: 'motorcycle',
        status: riderStatus,
      });
      prisma.user_sessions.updateMany.mockResolvedValue({ count: 1 });
      return token;
    }

    it('keeps the rider scope when refreshing an active rider', async () => {
      const tokens = await service.refreshTokens(prepareRiderRefresh('active'));

      const access = jwt.decode<Record<string, unknown>>(tokens.access_token);
      expect(access).toMatchObject({
        rider_profile_id: 'rider-1',
        scope: 'rider',
      });
    });

    it('ends a rider session once the rider is no longer active', async () => {
      await expect(
        service.refreshTokens(prepareRiderRefresh('suspended')),
      ).rejects.toThrow('Tu cuenta de repartidor no está activa');
      expect(prisma.user_sessions.create).not.toHaveBeenCalled();
    });
  });

  it('requires otp_code for phone registration and verifies OTP before creating the user in a transaction', async () => {
    await expect(
      service.register({
        first_name: 'Juan',
        auth_provider: AuthProviderDto.PHONE,
        phone_e164: '+51922222222',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);

    prisma.users.findUnique.mockResolvedValue(null);
    prisma.otp_verifications.findFirst.mockResolvedValue({
      id: 'otp-reg',
      consumed_at: null,
      expires_at: new Date(Date.now() + 60_000),
      code_hash: await bcrypt.hash('654321', 4),
    });
    prisma.otp_verifications.updateMany.mockResolvedValue({ count: 1 });
    prisma.$transaction.mockImplementation(
      (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma),
    );
    prisma.users.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) => Promise.resolve(data),
    );
    prisma.roles.findUnique.mockResolvedValue({ id: 'role-customer' });

    const res = await service.register({
      first_name: 'Juan',
      auth_provider: AuthProviderDto.PHONE,
      phone_e164: '+51922222222',
      otp_code: '654321',
    });

    expect(res.user.phone_e164).toBe('+51922222222');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.users.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          is_phone_verified: true,
        }),
      }),
    );
    expect(prisma.user_roles.create).toHaveBeenCalledTimes(1);
    expect(prisma.user_sessions.create).toHaveBeenCalledTimes(1);
  });

  it('signs up a new phone number on its first verified OTP login and grants the welcome points', async () => {
    prisma.users.findUnique.mockResolvedValue(null);
    prisma.otp_verifications.findFirst.mockResolvedValue({
      id: 'otp-login',
      consumed_at: null,
      expires_at: new Date(Date.now() + 60_000),
      code_hash: await bcrypt.hash('112233', 4),
    });
    prisma.otp_verifications.updateMany.mockResolvedValue({ count: 1 });
    prisma.$transaction.mockImplementation(
      (fn: (tx: typeof prisma) => Promise<unknown>) => fn(prisma),
    );
    prisma.users.create.mockImplementation(
      ({ data }: { data: Record<string, unknown> }) =>
        Promise.resolve({ id: 'new-user', ...data }),
    );
    prisma.roles.findUnique.mockResolvedValue({ id: 'role-customer' });
    prisma.user_roles.findMany.mockResolvedValue([]);

    const res = await service.login({
      phone_e164: '+51933333333',
      otp_code: '112233',
    });

    expect(res.user).toMatchObject({
      id: 'new-user',
      phone_e164: '+51933333333',
    });
    expect(res.is_new_user).toBe(true);
    const [[created]] = prisma.users.create.mock.calls as [
      [{ data: Record<string, unknown> }],
    ];
    expect(created.data).toMatchObject({
      phone_e164: '+51933333333',
      auth_provider: 'phone',
      is_phone_verified: true,
      status: 'active',
    });
    expect(prisma.user_roles.create).toHaveBeenCalledTimes(1);
    expect(loyaltyService.createWelcomeAccount).toHaveBeenCalledWith(
      'new-user',
    );
    // The OTP is consumed once, during sign-up.
    expect(prisma.otp_verifications.updateMany).toHaveBeenCalledTimes(1);
  });

  it('does not create an account for an unknown phone with a wrong OTP', async () => {
    prisma.users.findUnique.mockResolvedValue(null);
    prisma.otp_verifications.findFirst.mockResolvedValue({
      id: 'otp-login',
      consumed_at: null,
      expires_at: new Date(Date.now() + 60_000),
      code_hash: await bcrypt.hash('112233', 4),
    });

    await expect(
      service.login({ phone_e164: '+51944444444', otp_code: '000000' }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.users.create).not.toHaveBeenCalled();
    expect(loyaltyService.createWelcomeAccount).not.toHaveBeenCalled();
  });

  it('keeps rejecting unknown emails instead of creating accounts', async () => {
    prisma.users.findUnique.mockResolvedValue(null);
    await expect(
      service.login({ email: 'nadie@example.com', password: 'secret' }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
    expect(prisma.users.create).not.toHaveBeenCalled();
  });

  it('locks OTP verification after 5 failed attempts for the same target and purpose', async () => {
    const target = '+51933333333';
    prisma.otp_verifications.findFirst.mockResolvedValue({
      id: 'otp-lock',
      consumed_at: null,
      expires_at: new Date(Date.now() + 60_000),
      code_hash: await bcrypt.hash('999999', 4),
    });

    for (let i = 0; i < 5; i++) {
      await expect(
        service.verifyOtp({
          target,
          code: '000000',
          purpose: OtpPurposeDto.LOGIN,
        }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }

    await expect(
      service.verifyOtp({
        target,
        code: '999999',
        purpose: OtpPurposeDto.LOGIN,
      }),
    ).rejects.toMatchObject({
      status: HttpStatus.TOO_MANY_REQUESTS,
    });
    expect(prisma.otp_verifications.findFirst).toHaveBeenCalledTimes(5);
  });

  it('rejects non-SMS channels when OTP_PROVIDER is twilio', async () => {
    const twilioService = new AuthService(
      prisma as unknown as PrismaService,
      jwt,
      new ConfigService({
        JWT_SECRET: 'unit-test-access-secret',
        JWT_REFRESH_SECRET: 'unit-test-refresh-secret',
        OTP_PROVIDER: 'twilio',
      }),
      loyaltyService as unknown as LoyaltyService,
    );

    await expect(
      twilioService.sendOtp({
        target: '+51944444444',
        channel: OtpChannelDto.WHATSAPP,
        purpose: OtpPurposeDto.LOGIN,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.otp_verifications.create).not.toHaveBeenCalled();
  });

  it('verifies Apple identity tokens and creates a customer session', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
    });
    const jwk = {
      ...publicKey.export({ format: 'jwk' }),
      kid: 'apple-test-kid',
      alg: 'RS256',
    };
    const header = Buffer.from(
      JSON.stringify({ alg: 'RS256', kid: 'apple-test-kid' }),
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({
        iss: 'https://appleid.apple.com',
        aud: 'com.juniormatias.fastgo',
        exp: Math.floor(Date.now() / 1000) + 300,
        sub: '001234.apple-user.5678',
        email: 'apple-user@privaterelay.appleid.com',
        email_verified: 'true',
      }),
    ).toString('base64url');
    const sig = cryptoSign(
      'RSA-SHA256',
      Buffer.from(`${header}.${payload}`),
      privateKey,
    ).toString('base64url');

    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ keys: [jwk] }),
    } as Response);

    const tx = {
      users: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'apple-u1',
          first_name: 'Junior',
          last_name: 'Matias',
          email: 'apple-user@privaterelay.appleid.com',
          phone_e164: null,
          photo_url: null,
          status: 'active',
          last_login_at: null,
        }),
        update: jest.fn().mockResolvedValue({}),
      },
      roles: { findUnique: jest.fn().mockResolvedValue({ id: 'role-cust' }) },
      user_roles: {
        create: jest.fn().mockResolvedValue({}),
        findMany: jest
          .fn()
          .mockResolvedValue([{ roles: { code: 'customer' } }]),
      },
      rider_profiles: { findUnique: jest.fn().mockResolvedValue(null) },
      user_sessions: { create: jest.fn().mockResolvedValue({}) },
    };
    prisma.$transaction.mockImplementation(
      (cb: (client: typeof tx) => unknown) => cb(tx),
    );

    try {
      const result = await service.appleAuth({
        identity_token: `${header}.${payload}.${sig}`,
        first_name: 'Junior',
        last_name: 'Matias',
      });
      expect(result.user.id).toBe('apple-u1');
      expect(result.access_token).toEqual(expect.any(String));
      expect(tx.users.create).toHaveBeenCalledWith({
        data: {
          apple_sub: '001234.apple-user.5678',
          email: 'apple-user@privaterelay.appleid.com',
          first_name: 'Junior',
          last_name: 'Matias',
          photo_url: null,
          auth_provider: 'apple',
          is_email_verified: true,
          status: 'active',
        },
      });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
