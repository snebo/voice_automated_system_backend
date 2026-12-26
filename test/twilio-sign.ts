import { createHmac } from 'crypto';

/** The header Twilio would send for an empty POST to the given path. */
export const signatureFor = (path: string) =>
  createHmac('sha1', 'e2e-token')
    .update(`http://localhost:3000${path}`)
    .digest('base64');
