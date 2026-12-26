import { Injectable, Logger } from '@nestjs/common';
import * as twilio from 'twilio';
import { RedisService } from '../redis.service';
import { signStream } from '../../security/stream-token';

@Injectable()
export class TwilioService {
  private readonly logger = new Logger(TwilioService.name);
  private twilioClient: twilio.Twilio;

  constructor(private readonly redis: RedisService) {
    this.twilioClient = twilio(
      process.env.TWILIO_ACCOUNT_SID,
      process.env.TWILIO_AUTH_TOKEN,
    );
  }

  async sendDigitsAndReconnect(callSid: string, digits: string): Promise<void> {
    try {
      const wsUrl = `wss://${process.env.HOST || 'localhost:3000'}/voice/stream`;

      const twiml = new twilio.twiml.VoiceResponse();

      twiml.play({ digits });

      const connect = twiml.connect();
      const stream = connect.stream({
        url: wsUrl,
      });
      stream.parameter({ name: 'token', value: signStream(callSid) });

      const twimlString = twiml.toString();

      this.logger.log(`Updating call ${callSid} with DTMF digits: ${digits}`);

      // Set expecting restart flag with short TTL
      await this.redis.setex(`call:${callSid}:ivr:expectingRestart`, 5, '1');

      try {
        await this.twilioClient.calls(callSid).update({
          twiml: twimlString,
        });

        this.logger.log(
          `Successfully sent DTMF digits and initiated reconnect for ${callSid}`,
        );
      } catch (twilioError) {
        // Rollback the expectingRestart flag if Twilio update fails
        this.logger.error(
          `Twilio update failed for call ${callSid}, clearing expectingRestart flag`,
        );
        await this.redis.del(`call:${callSid}:ivr:expectingRestart`);
        throw twilioError;
      }
    } catch (error) {
      this.logger.error(`Failed to send digits for call ${callSid}:`, error);
      throw error;
    }
  }

  async updateCallWithTwiml(callSid: string, twiml: string): Promise<void> {
    try {
      await this.twilioClient.calls(callSid).update({
        twiml,
      });
    } catch (error) {
      this.logger.error(`Failed to update call ${callSid} with TwiML:`, error);
      throw error;
    }
  }

  async endCall(callSid: string): Promise<void> {
    try {
      await this.twilioClient.calls(callSid).update({
        status: 'completed',
      });
      this.logger.log(`Call ${callSid} ended`);
    } catch (error) {
      this.logger.error(`Failed to end call ${callSid}:`, error);
      throw error;
    }
  }

  async getCallStatus(callSid: string): Promise<string> {
    try {
      const call = await this.twilioClient.calls(callSid).fetch();
      return call.status;
    } catch (error) {
      this.logger.error(`Failed to get status for call ${callSid}:`, error);
      throw error;
    }
  }
}
