import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { CallStatus } from '@prisma/client';
import { ColdStartService } from '../cold-start.service';
import { RedisService } from '../redis.service';
import { VoiceService } from '../voice.service';

export interface RetryConfiguration {
  enabled: boolean;
  maxAttempts: number;
  intervalMinutes: number;
  stopConditions: string[]; // e.g., ["COMPLETED", "MAX_ATTEMPTS"]
}

export interface OriginalCallData {
  to: string;
  hospital?: string;
  goal?: any;
}

@Injectable()
export class RetryService {
  private readonly logger = new Logger(RetryService.name);
  private readonly RETRY_QUEUE_KEY = 'call_retries';

  constructor(
    private readonly coldStartService: ColdStartService,
    private readonly redis: RedisService,
    @Inject(forwardRef(() => VoiceService))
    private readonly voiceService: VoiceService,
  ) {}

  /**
   * Create retry configuration for a call
   */
  async createRetryConfig(
    callId: string,
    config: RetryConfiguration,
    originalCallData: OriginalCallData,
  ): Promise<void> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      await prisma.retryConfig.create({
        data: {
          callId,
          enabled: config.enabled,
          maxAttempts: config.maxAttempts,
          intervalMinutes: config.intervalMinutes,
          stopConditions: config.stopConditions,
          originalCallData: originalCallData as any,
        },
      });

      this.logger.log(`Retry config created for call ${callId}: ${config.maxAttempts} attempts, ${config.intervalMinutes}min intervals`);
    } catch (error) {
      this.logger.error(`Failed to create retry config for call ${callId}:`, error);
      throw error;
    }
  }

  /**
   * Schedule a retry for a failed call
   */
  async scheduleRetry(callId: string, reason?: string): Promise<boolean> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      // Get retry configuration
      const retryConfig = await prisma.retryConfig.findUnique({
        where: { callId },
        include: { call: true },
      });

      if (!retryConfig) {
        this.logger.debug(`No retry config found for call ${callId}`);
        return false;
      }
      
      if (!retryConfig.enabled) {
        this.logger.debug(`Retry config disabled for call ${callId}`);
        return false;
      }
      
      this.logger.debug(`Found retry config for call ${callId}: attempt ${retryConfig.currentAttempt}/${retryConfig.maxAttempts}, interval ${retryConfig.intervalMinutes}min`);

      // Check if max attempts reached
      if (retryConfig.currentAttempt >= retryConfig.maxAttempts) {
        this.logger.log(`Max retry attempts (${retryConfig.maxAttempts}) reached for call ${callId}`);
        await this.disableRetries(callId, 'MAX_ATTEMPTS');
        return false;
      }

      // Check stop conditions
      const stopConditions = Array.isArray(retryConfig.stopConditions) 
        ? retryConfig.stopConditions 
        : JSON.parse(retryConfig.stopConditions as string);

      if (stopConditions.includes(retryConfig.call.status)) {
        this.logger.log(`Stop condition met (${retryConfig.call.status}) for call ${callId}`);
        await this.disableRetries(callId, `STOP_CONDITION_${retryConfig.call.status}`);
        return false;
      }

      // Calculate next retry time
      const nextRetryAt = new Date();
      nextRetryAt.setMinutes(nextRetryAt.getMinutes() + retryConfig.intervalMinutes);

      // Update retry config
      await prisma.retryConfig.update({
        where: { callId },
        data: {
          currentAttempt: retryConfig.currentAttempt + 1,
          nextRetryAt,
        },
      });

      // Add to Redis retry queue (sorted set with timestamp as score)
      const retryTimestamp = Math.floor(nextRetryAt.getTime() / 1000);
      await this.redis.zadd(this.RETRY_QUEUE_KEY, retryTimestamp, callId);
      this.logger.debug(`Added call ${callId} to Redis retry queue with timestamp ${retryTimestamp} (${nextRetryAt.toISOString()})`);

      this.logger.log(
        `Retry scheduled for call ${callId}: attempt ${retryConfig.currentAttempt + 1}/${retryConfig.maxAttempts} at ${nextRetryAt.toISOString()}${reason ? ` (reason: ${reason})` : ''}`
      );

      return true;
    } catch (error) {
      this.logger.error(`Failed to schedule retry for call ${callId}:`, error);
      return false;
    }
  }

  /**
   * Get calls that are due for retry
   */
  async getDueRetries(): Promise<string[]> {
    const currentTimestamp = Math.floor(Date.now() / 1000);
    
    try {
      // Get all calls due for retry from Redis sorted set
      const dueCallIds = await this.redis.zrangebyscore(
        this.RETRY_QUEUE_KEY,
        '-inf',
        currentTimestamp.toString()
      );

      if (dueCallIds.length > 0) {
        this.logger.log(`Found ${dueCallIds.length} calls due for retry: [${dueCallIds.join(', ')}]`);
      } else {
        this.logger.debug(`No calls currently due for retry (checked at timestamp ${currentTimestamp})`);
      }

      return dueCallIds;
    } catch (error) {
      this.logger.error('Failed to get due retries:', error);
      return [];
    }
  }

  /**
   * Execute a retry for a specific call
   */
  async executeRetry(callId: string): Promise<boolean> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      // Get retry configuration with original call data
      const retryConfig = await prisma.retryConfig.findUnique({
        where: { callId },
        include: { call: true },
      });

      if (!retryConfig || !retryConfig.enabled) {
        this.logger.warn(`Retry config not found or disabled for call ${callId}`);
        return false;
      }

      // Remove from retry queue since we're processing it
      const removed = await this.redis.zrem(this.RETRY_QUEUE_KEY, callId);
      this.logger.debug(`Removed call ${callId} from retry queue (${removed} items removed)`);

      // Parse original call data
      const originalCallData = retryConfig.originalCallData as unknown as OriginalCallData;

      this.logger.log(
        `Executing retry ${retryConfig.currentAttempt}/${retryConfig.maxAttempts} for call ${callId} to ${originalCallData.to}`
      );

      // Initiate a new call with original parameters
      const newCallId = await this.voiceService.initiateCall(
        originalCallData.to,
        originalCallData.hospital,
        originalCallData.goal,
      );

      // Create retry config for the new call (inheriting from original)
      await this.createRetryConfig(newCallId, {
        enabled: retryConfig.enabled,
        maxAttempts: retryConfig.maxAttempts,
        intervalMinutes: retryConfig.intervalMinutes,
        stopConditions: Array.isArray(retryConfig.stopConditions) 
          ? retryConfig.stopConditions 
          : JSON.parse(retryConfig.stopConditions as string),
      }, originalCallData);

      // Copy current attempt count to new call's retry config
      await prisma.retryConfig.update({
        where: { callId: newCallId },
        data: {
          currentAttempt: retryConfig.currentAttempt,
        },
      });

      this.logger.log(`Retry call initiated: ${newCallId} (original: ${callId})`);
      return true;

    } catch (error) {
      this.logger.error(`Failed to execute retry for call ${callId}:`, error);
      return false;
    }
  }

  /**
   * Process all due retries
   */
  async processDueRetries(): Promise<number> {
    const dueCallIds = await this.getDueRetries();
    let processedCount = 0;

    for (const callId of dueCallIds) {
      try {
        const success = await this.executeRetry(callId);
        if (success) {
          processedCount++;
        }
      } catch (error) {
        this.logger.error(`Error processing retry for call ${callId}:`, error);
      }
    }

    if (processedCount > 0) {
      this.logger.log(`Processed ${processedCount} retry calls`);
    }

    return processedCount;
  }

  /**
   * Disable retries for a call
   */
  async disableRetries(callId: string, reason?: string): Promise<void> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      await prisma.retryConfig.update({
        where: { callId },
        data: { enabled: false },
      });

      // Remove from retry queue
      const removed = await this.redis.zrem(this.RETRY_QUEUE_KEY, callId);
      this.logger.debug(`Removed call ${callId} from retry queue (${removed} items removed)`);

      this.logger.log(`Retries disabled for call ${callId}${reason ? ` (${reason})` : ''}`);
    } catch (error) {
      this.logger.error(`Failed to disable retries for call ${callId}:`, error);
    }
  }

  /**
   * Cancel retries for a call (manual override)
   */
  async cancelRetries(callId: string): Promise<void> {
    await this.disableRetries(callId, 'MANUALLY_CANCELLED');
  }

  /**
   * Get retry status for a call
   */
  async getRetryStatus(callId: string): Promise<{
    enabled: boolean;
    currentAttempt: number;
    maxAttempts: number;
    nextRetryAt: Date | null;
    intervalMinutes: number;
  } | null> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      const retryConfig = await prisma.retryConfig.findUnique({
        where: { callId },
        select: {
          enabled: true,
          currentAttempt: true,
          maxAttempts: true,
          nextRetryAt: true,
          intervalMinutes: true,
        },
      });

      return retryConfig;
    } catch (error) {
      this.logger.error(`Failed to get retry status for call ${callId}:`, error);
      return null;
    }
  }

  /**
   * Check if call achieved its goal (has contacts)
   */
  async checkCallSuccess(callId: string): Promise<boolean> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      const call = await prisma.call.findUnique({
        where: { id: callId },
        select: { 
          status: true, 
          contacts: true 
        },
      });

      if (!call) return false;

      // Call is successful if it's completed and has contacts
      const hasContacts = call.contacts && 
        Array.isArray(call.contacts) && 
        call.contacts.length > 0;

      const isCompleted = call.status === CallStatus.COMPLETED;
      
      this.logger.debug(`Checking call success for ${callId}: status=${call.status}, hasContacts=${hasContacts}, contactCount=${hasContacts ? (call.contacts as any[]).length : 0}`);

      if (isCompleted && hasContacts) {
        this.logger.log(`Call ${callId} achieved goal: status=${call.status}, contacts=${(call.contacts as any[]).length}`);
        await this.disableRetries(callId, 'GOAL_ACHIEVED');
        return true;
      }

      this.logger.debug(`Call ${callId} has not achieved goal yet: completed=${isCompleted}, hasContacts=${hasContacts}`);
      return false;
    } catch (error) {
      this.logger.error(`Failed to check call success for ${callId}:`, error);
      return false;
    }
  }
}