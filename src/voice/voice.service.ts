import { Injectable } from '@nestjs/common';
import * as twilio from 'twilio';

@Injectable()
export class VoiceService {
  generateAnswerTwiML(): string {
    const twiml = new twilio.twiml.VoiceResponse();

    const connect = twiml.connect();
    connect.stream({
      url: `wss://${process.env.HOST || 'localhost:3000'}/voice/stream`,
    });

    // disabled type check because response is from twilio
    //eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return twiml.toString();
  }
}
