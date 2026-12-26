import { createHmac, timingSafeEqual } from 'crypto';

/** Signs a call SID with the Twilio auth token, which only we and Twilio hold. */
export function signStream(callSid: string): string {
  return createHmac('sha256', process.env.TWILIO_AUTH_TOKEN ?? '')
    .update(callSid)
    .digest('hex');
}

export function isValidStreamToken(callSid: string, token: unknown): boolean {
  if (!process.env.TWILIO_AUTH_TOKEN || typeof token !== 'string') return false;
  const expected = Buffer.from(signStream(callSid));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}
