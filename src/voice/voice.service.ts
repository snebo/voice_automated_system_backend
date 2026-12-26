import { Injectable, Logger } from '@nestjs/common';
import { CallStatus } from '@prisma/client';
import * as twilio from 'twilio';
import { ColdStartService } from './cold-start.service';
import { RedisService } from './redis.service';
import { signStream } from '../security/stream-token';
import { CallStatusService } from './services/call-status.service';

@Injectable()
export class VoiceService {
  private readonly logger = new Logger(VoiceService.name);
  private twilioClient: twilio.Twilio;

  constructor(
    private readonly coldStartService: ColdStartService,
    private readonly redis: RedisService,
    private readonly callStatusService: CallStatusService,
  ) {
    this.twilioClient = twilio(
      process.env.TWILIO_ACCOUNT_SID,
      process.env.TWILIO_AUTH_TOKEN,
    );
  }

  async initiateCall(
    to: string,
    hospital?: string,
    ivrGoal?: { target: string; synonyms?: string[] } | string,
  ): Promise<string> {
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
        statusCallback: `${publicUrl}/voice/status`,
        statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
        machineDetection: 'Disable',
      });

      const prisma = this.coldStartService.getPrismaClient();

      // Normalize goal format for database storage
      const goalData = ivrGoal
        ? typeof ivrGoal === 'string'
          ? { target: ivrGoal, synonyms: [] }
          : { target: ivrGoal.target, synonyms: ivrGoal.synonyms || [] }
        : null;

      const callRecord = await prisma.call.create({
        data: {
          twilioCallSid: call.sid,
          from,
          to,
          businessName,
          status: CallStatus.QUEUED,
          goal: goalData || undefined,
        },
      });

      // Initialize status history
      await this.callStatusService.initializeCallStatus(
        callRecord.id,
        'Call created and queued',
      );

      // Store IVR goal in Redis for real-time access (in addition to database)
      if (goalData) {
        await this.redis.setex(
          `call:${call.sid}:ivr:goal`,
          7200, // 2 hours
          JSON.stringify(goalData),
        );
        this.logger.log(
          `Stored IVR goal for call ${call.sid}: ${JSON.stringify(goalData)}`,
        );
      }

      this.logger.log(`Call initiated: ${call.sid}, DB ID: ${callRecord.id}`);
      return callRecord.id;
    } catch (error) {
      this.logger.error('Failed to initiate call:', error);
      throw error;
    }
  }

  async getHospitalFromCall(callSid: string): Promise<string | undefined> {
    if (!callSid) return undefined;

    try {
      const prisma = this.coldStartService.getPrismaClient();
      const call = await prisma.call.findFirst({
        where: {
          twilioCallSid: callSid,
        },
        select: {
          businessName: true,
        },
      });

      return !call ||
        call.businessName === 'Unknown' ||
        call.businessName === null
        ? undefined
        : call.businessName;
    } catch (error) {
      this.logger.error('Failed to get hospital from call:', error);
      return undefined;
    }
  }

  generateAnswerTwiML(_hospital?: string, callSid = ''): string {
    const twiml = new twilio.twiml.VoiceResponse();

    // Connect directly to stream - OpenAI will handle the greeting
    const connect = twiml.connect();
    const wsHost = process.env.HOST || 'localhost:3000';
    const wsUrl = wsHost.includes('localhost')
      ? `ws://${wsHost}/voice/stream`
      : `wss://${wsHost}/voice/stream`;

    this.logger.log(`WebSocket URL for TwiML: ${wsUrl}`);
    const stream = connect.stream({
      url: wsUrl,
    });
    // Lets the gateway check that this stream belongs to a call we answered
    stream.parameter({ name: 'token', value: signStream(callSid) });

    // disabled type check because response is from twilio
    //eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return twiml.toString();
  }

  async hangupCall(callSid: string): Promise<boolean> {
    try {
      this.logger.log(`Hanging up call ${callSid}`);
      await this.twilioClient.calls(callSid).update({ status: 'completed' });
      return true;
    } catch (error) {
      this.logger.error(`Failed to hang up call ${callSid}: ${error.message}`);
      return false;
    }
  }
}
