import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Request } from 'express';
import { timingSafeEqual } from 'crypto';

function secretsMatch(provided: unknown, expected: string): boolean {
  if (typeof provided !== 'string') return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

@Injectable()
export class InternalSecretGuard implements CanActivate {
  constructor(private readonly configService: ConfigService) {}

  canActivate(context: ExecutionContext): boolean {
    const expectedSecret = this.configService.get<string>(
      'INTERNAL_EVENTS_SECRET',
    );

    if (!expectedSecret) {
      throw new UnauthorizedException('Internal events secret not configured');
    }

    const request = context.switchToHttp().getRequest<Request>();
    const providedSecret = request.headers['x-internal-secret'];

    if (!secretsMatch(providedSecret, expectedSecret)) {
      throw new UnauthorizedException('Invalid internal secret');
    }

    return true;
  }
}
