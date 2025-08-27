import { Injectable, Logger } from '@nestjs/common';
import * as twilio from 'twilio';
import { ColdStartService } from './cold-start.service';

@Injectable()
export class VoiceService {
  private readonly logger = new Logger(VoiceService.name);
  private twilioClient: twilio.Twilio;

  constructor(private readonly coldStartService: ColdStartService) {
    this.twilioClient = twilio(
      process.env.TWILIO_ACCOUNT_SID,
      process.env.TWILIO_AUTH_TOKEN,
    );
  }

  async initiateCall(to: string, hospital?: string): Promise<string> {
    const publicUrl =
      process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`;

    const from = process.env.TWILIO_PHONE_NUMBER;
    if (!from) {
      throw new Error('TWILIO_PHONE_NUMBER environment variable is required');
    }
    const businessName = hospital ?? 'Unknown';

    try {
      const call = await this.twilioClient.calls.create({
        to,
        from: process.env.TWILIO_PHONE_NUMBER!,
        url: `${publicUrl}/voice/answer`,
        machineDetection: 'Disable',
      });

      const prisma = this.coldStartService.getPrismaClient();
      const callRecord = await prisma.call.create({
        data: {
          twilioCallSid: call.sid,
          from,
          to,
          businessName,
          status: 'initiated',
          answeredAt: new Date(),
        },
      });

      this.logger.log(`Call initiated: ${call.sid}, DB ID: ${callRecord.id}`);
      return callRecord.id;
    } catch (error) {
      this.logger.error('Failed to initiate call:', error);
      throw error;
    }
  }

  generateAnswerTwiML(): string {
    const twiml = new twilio.twiml.VoiceResponse();

    // Add greeting before connecting stream
    twiml.say('Hi, one moment...');

    const connect = twiml.connect();
    connect.stream({
      url: `wss://${process.env.HOST || 'localhost:3000'}/voice/stream`,
    });

    // disabled type check because response is from twilio
    //eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return twiml.toString();
  }
}
