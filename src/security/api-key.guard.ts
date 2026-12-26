import {
  CanActivate,
  ExecutionContext,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { createHash, timingSafeEqual } from 'crypto';
import { Request } from 'express';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * Protects everything that can spend money or read call data.
 * With no API_ACCESS_KEY set, these routes stay closed.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const expected = process.env.API_ACCESS_KEY;
    if (!expected) {
      throw new ServiceUnavailableException('API_ACCESS_KEY is not configured');
    }
    const given = context.switchToHttp().getRequest<Request>().header('x-api-key');
    if (!given || !timingSafeEqual(digest(given), digest(expected))) {
      throw new UnauthorizedException('Missing or wrong access key');
    }
    return true;
  }
}
