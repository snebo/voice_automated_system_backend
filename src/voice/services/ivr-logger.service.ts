import { Injectable, Logger } from '@nestjs/common';
import { ColdStartService } from '../cold-start.service';
import { RedisService } from '../redis.service';
import { IvrStep } from '@prisma/client';

@Injectable()
export class IvrLoggerService {
  private readonly logger = new Logger(IvrLoggerService.name);

  constructor(
    private readonly coldStartService: ColdStartService,
    private readonly redis: RedisService,
  ) {}

  async logStep(params: {
    callSid: string;
    callId: string;
    inputType: string;
    inputValue?: string;
    promptText?: string;
    matchedRule?: string;
    decisionScore?: number;
  }): Promise<IvrStep> {
    try {
      const seqKey = `call:${params.callSid}:seq`;
      const seq = await this.redis.incr(seqKey);

      await this.redis.expire(seqKey, 7200);

      const prisma = this.coldStartService.getPrismaClient();
      const step = await prisma.ivrStep.create({
        data: {
          callId: params.callId,
          seq,
          inputType: params.inputType,
          inputValue: params.inputValue,
          promptText: params.promptText,
          matchedRule: params.matchedRule,
          decisionScore: params.decisionScore,
        },
      });

      this.logger.log(
        `IVR step logged: callSid=${params.callSid}, seq=${seq}, type=${params.inputType}, value=${params.inputValue}`,
      );

      await this.redis.publish(
        `call:${params.callSid}:events`,
        JSON.stringify({
          event: 'ivr_step_logged',
          seq,
          inputType: params.inputType,
          inputValue: params.inputValue,
          matchedRule: params.matchedRule,
          timestamp: new Date().toISOString(),
        }),
      );

      return step;
    } catch (error) {
      this.logger.error(
        `Failed to log IVR step for call ${params.callSid}: ${error.message}`,
      );
      throw error;
    }
  }

  async getCallSteps(callId: string): Promise<IvrStep[]> {
    const prisma = this.coldStartService.getPrismaClient();
    return prisma.ivrStep.findMany({
      where: { callId },
      orderBy: { seq: 'asc' },
    });
  }

  async getRecentSteps(callId: string, limit = 5): Promise<IvrStep[]> {
    const prisma = this.coldStartService.getPrismaClient();
    return prisma.ivrStep.findMany({
      where: { callId },
      orderBy: { seq: 'desc' },
      take: limit,
    });
  }

  async logIvrPath(callId: string, ivrPath: any): Promise<void> {
    try {
      this.logger.log(`IVR path for call ${callId}: ${JSON.stringify(ivrPath)}`);
      
      if (ivrPath.hops && ivrPath.hops.length > 0) {
        for (const hop of ivrPath.hops) {
          await this.logStep({
            callSid: callId,
            callId: callId,
            inputType: 'dtmf',
            inputValue: hop.dtmf_sent,
            promptText: hop.prompt,
            matchedRule: hop.chosen_option,
          });
        }
      }
    } catch (error) {
      this.logger.error(`Failed to log IVR path for call ${callId}: ${error.message}`);
    }
  }
}
