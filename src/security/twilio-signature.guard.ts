import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Request } from 'express';
import * as twilio from 'twilio';

/** Accepts a webhook only if Twilio signed it for our public URL. */
@Injectable()
export class TwilioSignatureGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<Request>();
    const token = process.env.TWILIO_AUTH_TOKEN;
    const base = (
      process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`
    ).replace(/\/+$/, '');
    const signature = req.header('x-twilio-signature');

    if (
      !token ||
      !signature ||
      !twilio.validateRequest(
        token,
        signature,
        `${base}${req.originalUrl}`,
        (req.body ?? {}) as Record<string, string>,
      )
    ) {
      throw new ForbiddenException('Invalid Twilio signature');
    }
    return true;
  }
}
