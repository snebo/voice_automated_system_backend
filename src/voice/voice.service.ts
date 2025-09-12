import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { CallStatus } from '@prisma/client';
import * as twilio from 'twilio';
import { ColdStartService } from './cold-start.service';
import { RedisService } from './redis.service';
import { CallStatusService } from './services/call-status.service';
import { GoalData, GoalInput, normalizeGoal } from './types';

@Injectable()
export class VoiceService {
  private readonly logger = new Logger(VoiceService.name);
  private twilioClient: twilio.Twilio;

  constructor(
    private readonly coldStartService: ColdStartService,
    private readonly redis: RedisService,
    @Inject(forwardRef(() => CallStatusService))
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
    goal?: GoalInput,
  ): Promise<string> {
    this.logger.debug(`🔧 [STEP 1.1] Checking environment variables`);
    const publicUrl =
      process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3000}`;
    this.logger.debug(`🌐 [STEP 1.1] Public URL: ${publicUrl}`);

    const from = process.env.TWILIO_PHONE_NUMBER;
    if (!from) {
      this.logger.error(
        `❌ [STEP 1.1 FAILED] TWILIO_PHONE_NUMBER not configured`,
      );
      throw new Error('TWILIO_PHONE_NUMBER environment variable is required');
    }
    this.logger.debug(`📞 [STEP 1.1] From number: ${from}`);

    const businessName = hospital ?? 'Unknown';
    this.logger.debug(`🏥 [STEP 1.1] Business name: ${businessName}`);

    try {
      this.logger.debug(`📡 [STEP 1.2] Creating Twilio call`);
      const call = await this.twilioClient.calls.create({
        to,
        from: process.env.TWILIO_PHONE_NUMBER!,
        url: `${publicUrl}/voice/answer`,
        statusCallback: `${publicUrl}/voice/status`,
        statusCallbackEvent: ['initiated', 'ringing', 'answered', 'completed'],
        machineDetection: 'Disable',
      });
      this.logger.log(`✅ [STEP 1.2] Twilio call created: ${call.sid}`);

      this.logger.debug(`🗄️ [STEP 1.3] Initializing database connection`);
      const prisma = this.coldStartService.getPrismaClient();

      this.logger.debug(`🎯 [STEP 1.4] Normalizing goal data`);
      const goalData: { target: string; synonyms: string[] } = normalizeGoal(
        goal,
      ) || { target: '', synonyms: [] };
      this.logger.debug(
        `🎯 [STEP 1.4] Normalized goal: ${JSON.stringify(goalData)}`,
      );

      this.logger.debug(`💾 [STEP 1.5] Creating call record in database`);
      const callRecord = await prisma.call.create({
        data: {
          twilioCallSid: call.sid,
          from,
          to,
          businessName,
          status: CallStatus.QUEUED,
          goal: goalData,
        },
      });
      this.logger.log(
        `✅ [STEP 1.5] Database record created: ${callRecord.id}`,
      );

      this.logger.debug(`📊 [STEP 1.6] Initializing call status history`);
      await this.callStatusService.initializeCallStatus(
        callRecord.id,
        'Call created and queued',
      );
      this.logger.debug(`✅ [STEP 1.6] Status history initialized`);

      this.logger.debug(`🗂️ [STEP 1.7] Storing session data in Redis`);
      const sessionData = {
        callId: callRecord.id,
        business: businessName,
        goal: goalData,
        createdAt: new Date().toISOString(),
      };

      await this.redis.setJson(
        `call:${call.sid}:session`,
        sessionData,
        7200, // 2 hours
      );
      this.logger.debug(
        `✅ [STEP 1.7] Session data stored in Redis with key: call:${call.sid}:session`,
      );

      this.logger.log(
        `🎉 [STEP 1 SUCCESS] Call initiated: Twilio SID=${call.sid}, DB ID=${callRecord.id}`,
      );
      return callRecord.id;
    } catch (error) {
      this.logger.error(
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        `❌ [STEP 1 ERROR] Failed to initiate call: ${error.message}`,
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        error.stack,
      );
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

  async getSessionData(callSid: string): Promise<{
    callId: string;
    business: string;
    goal?: GoalData;
    createdAt: string;
  } | null> {
    if (!callSid) return null;

    try {
      const sessionData = await this.redis.getJson<{
        callId: string;
        business: string;
        goal?: GoalData;
        createdAt: string;
      }>(`call:${callSid}:session`);

      return sessionData;
    } catch (error) {
      this.logger.error('Failed to get session data:', error);
      return null;
    }
  }

  async generateAnswerTwiML(
    callSid: string,
    _hospital?: string,
  ): Promise<string> {
    this.logger.debug(
      `📝 [STEP 2B.1] Creating TwiML response for call ${callSid}`,
    );
    const twiml = new twilio.twiml.VoiceResponse();

    this.logger.debug(`🗂️ [STEP 2B.2] Retrieving session data from Redis`);
    const sessionData = await this.getSessionData(callSid);
    const business = sessionData?.business || _hospital || '';
    const goal = sessionData?.goal;
    this.logger.debug(
      `🏥 [STEP 2B.2] Business: ${business}, Goal: ${JSON.stringify(goal)}`,
    );

    this.logger.debug(
      `🔗 [STEP 2B.3] Setting up WebSocket connection parameters`,
    );
    const connect = twiml.connect();
    const wsHost = process.env.HOST || 'localhost:3000';
    const wsUrl = wsHost.includes('localhost')
      ? `ws://${wsHost}/voice/stream`
      : `wss://${wsHost}/voice/stream`;

    this.logger.log(`🌐 [STEP 2B.3] WebSocket URL for TwiML: ${wsUrl}`);
    const stream = connect.stream({
      url: wsUrl,
    });

    this.logger.debug(`📋 [STEP 2B.4] Adding stream parameters`);
    // Pass business and goal as parameters
    if (business) {
      stream.parameter({
        name: 'business',
        value: business,
      });
      this.logger.debug(`✅ [STEP 2B.4] Added business parameter: ${business}`);
    }

    if (goal) {
      const goalValue = typeof goal === 'string' ? goal : goal.target;
      stream.parameter({
        name: 'goal',
        value: goalValue,
      });
      this.logger.debug(`✅ [STEP 2B.4] Added goal parameter: ${goalValue}`);
    }

    const twimlString: string = twiml.toString() as string;
    this.logger.debug(`✅ [STEP 2B SUCCESS] TwiML generated successfully`);
    // disabled type check because response is from twilio

    return twimlString;
  }

  async hangupCall(callSid: string): Promise<boolean> {
    try {
      this.logger.log(`Hanging up call ${callSid}`);
      await this.twilioClient.calls(callSid).update({ status: 'completed' });
      return true;
    } catch (error) {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
      this.logger.error(`Failed to hang up call ${callSid}: ${error.message}`);
      return false;
    }
  }
}
