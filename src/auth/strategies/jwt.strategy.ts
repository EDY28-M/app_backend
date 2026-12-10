import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { PrismaService } from '../../prisma/prisma.service';

export interface JwtPayload {
  sub: string;
  email?: string;
  phone?: string;
  roles: string[];
  /** Present on rider-scoped sessions, checked by BackendAdminweb. */
  rider_profile_id?: string;
  scope?: 'rider';
}

export interface ValidatedJwtUser {
  id: string;
  email: string | null;
  phone_e164: string | null;
  first_name: string;
  last_name: string | null;
  status: string;
  roles: string[];
}

interface CachedUserEntry {
  user: ValidatedJwtUser;
  expiresAt: number;
}

const USER_CACHE_TTL_MS = 30_000;
const USER_CACHE_MAX_ENTRIES = 2_000;

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
  // shortcut: bounded in-memory user cache; move to Redis with explicit invalidation on role/status changes at multi-instance scale
  private readonly userCache = new Map<string, CachedUserEntry>();

  constructor(
    configService: ConfigService,
    private prisma: PrismaService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.getOrThrow<string>('JWT_SECRET'),
    });
  }

  clearCache(userId?: string): void {
    if (userId) {
      this.userCache.delete(userId);
      return;
    }
    this.userCache.clear();
  }

  async validate(payload: JwtPayload): Promise<ValidatedJwtUser> {
    const now = Date.now();
    const cached = this.userCache.get(payload.sub);
    if (cached) {
      if (cached.expiresAt > now) {
        // Refresh LRU recency on hit.
        this.userCache.delete(payload.sub);
        this.userCache.set(payload.sub, cached);
        return { ...cached.user, roles: [...cached.user.roles] };
      }
      this.userCache.delete(payload.sub);
    }

    const user = await this.prisma.users.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        phone_e164: true,
        first_name: true,
        last_name: true,
        status: true,
        user_roles: { select: { roles: { select: { code: true } } } },
      },
    });

    if (!user || user.status !== 'active') {
      this.userCache.delete(payload.sub);
      throw new UnauthorizedException('Usuario no válido o inactivo');
    }

    const { user_roles, ...profile } = user;
    const validated: ValidatedJwtUser = {
      ...profile,
      roles: user_roles.map(({ roles }) => roles.code),
    };

    if (this.userCache.size >= USER_CACHE_MAX_ENTRIES) {
      const oldestKey = this.userCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.userCache.delete(oldestKey);
      }
    }
    this.userCache.set(payload.sub, {
      user: validated,
      expiresAt: now + USER_CACHE_TTL_MS,
    });

    return { ...validated, roles: [...validated.roles] };
  }
}
