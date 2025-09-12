import { Injectable, Logger, Inject, forwardRef } from '@nestjs/common';
import { CallStatus } from '@prisma/client';
import { ColdStartService } from '../cold-start.service';
import { RetryService } from './retry.service';

interface StatusTransition {
  from: CallStatus;
  to: CallStatus;
  reason?: string;
}

export interface CallStatusWithHistory {
  id: string;
  status: CallStatus;
  statusHistory: Array<{
    id: string;
    status: CallStatus;
    reason: string | null;
    createdAt: Date;
  }>;
}

@Injectable()
export class CallStatusService {
  private readonly logger = new Logger(CallStatusService.name);

  // Valid status transitions
  private readonly validTransitions: Map<CallStatus, CallStatus[]> = new Map([
    [CallStatus.QUEUED, [CallStatus.IN_PROGRESS, CallStatus.FAILED]],
    [
      CallStatus.IN_PROGRESS,
      [CallStatus.HOLD, CallStatus.COMPLETED, CallStatus.FAILED],
    ],
    [
      CallStatus.HOLD,
      [CallStatus.IN_PROGRESS, CallStatus.COMPLETED, CallStatus.FAILED],
    ],
    [CallStatus.COMPLETED, []], // Terminal state
    [CallStatus.FAILED, []], // Terminal state
  ]);

  constructor(
    private readonly coldStartService: ColdStartService,
    @Inject(forwardRef(() => RetryService))
    private readonly retryService: RetryService,
  ) {}

  /**
   * Update call status with history tracking
   */
  async updateStatus(
    callId: string,
    newStatus: CallStatus,
    reason?: string,
  ): Promise<void> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      // Get current call status
      const currentCall = await prisma.call.findUnique({
        where: { id: callId },
        select: { status: true },
      });

      if (!currentCall) {
        throw new Error(`Call ${callId} not found`);
      }

      // Validate transition
      if (!this.isValidTransition(currentCall.status, newStatus)) {
        this.logger.warn(
          `Invalid status transition for call ${callId}: ${currentCall.status} -> ${newStatus}`,
        );
        // Allow the transition but log it as a warning
      }

      // Update call status and create history entry in a transaction
      await prisma.$transaction(async (tx) => {
        // Update call status
        await tx.call.update({
          where: { id: callId },
          data: {
            status: newStatus,
            endedAt: this.isTerminalStatus(newStatus) ? new Date() : undefined,
            endedReason: this.isTerminalStatus(newStatus) ? reason : undefined,
          },
        });

        // Create status history entry
        await tx.callStatusHistory.create({
          data: {
            callId,
            status: newStatus,
            reason,
          },
        });
      });

      this.logger.log(
        `Status updated for call ${callId}: ${currentCall.status} -> ${newStatus}${
          reason ? ` (${reason})` : ''
        }`,
      );
    } catch (error) {
      this.logger.error(`Failed to update status for call ${callId}:`, error);
      throw error;
    }
  }

  /**
   * Get current call status
   */
  async getCurrentStatus(callId: string): Promise<CallStatus | null> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      const call = await prisma.call.findUnique({
        where: { id: callId },
        select: { status: true },
      });

      return call?.status || null;
    } catch (error) {
      this.logger.error(`Failed to get status for call ${callId}:`, error);
      return null;
    }
  }

  /**
   * Get call status history
   */
  async getStatusHistory(
    callId: string,
  ): Promise<CallStatusWithHistory | null> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      const call = await prisma.call.findUnique({
        where: { id: callId },
        select: {
          id: true,
          status: true,
          statusHistory: {
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              status: true,
              reason: true,
              createdAt: true,
            },
          },
        },
      });

      return call;
    } catch (error) {
      this.logger.error(
        `Failed to get status history for call ${callId}:`,
        error,
      );
      return null;
    }
  }

  /**
   * Get calls by status with pagination
   */
  async getCallsByStatus(
    status: CallStatus,
    limit = 50,
    offset = 0,
  ): Promise<
    Array<{
      id: string;
      status: CallStatus;
      twilioCallSid: string | null;
      from: string;
      to: string;
      businessName: string | null;
      createdAt: Date;
      answeredAt: Date | null;
      endedAt: Date | null;
    }>
  > {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      const calls = await prisma.call.findMany({
        where: { status },
        select: {
          id: true,
          status: true,
          twilioCallSid: true,
          from: true,
          to: true,
          businessName: true,
          createdAt: true,
          answeredAt: true,
          endedAt: true,
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      });

      return calls;
    } catch (error) {
      this.logger.error(`Failed to get calls by status ${status}:`, error);
      return [];
    }
  }

  /**
   * Update status based on Twilio webhook events
   */
  async handleTwilioStatusUpdate(
    twilioCallSid: string,
    twilioStatus: string,
    reason?: string,
  ): Promise<void> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      // Find call by Twilio SID with recent status history
      const call = await prisma.call.findUnique({
        where: { twilioCallSid },
        select: { 
          id: true, 
          status: true,
          endedReason: true,
          statusHistory: {
            take: 5,
            orderBy: { createdAt: 'desc' }
          }
        },
      });

      if (!call) {
        this.logger.warn(
          `Call not found for Twilio SID ${twilioCallSid}, status: ${twilioStatus}`,
        );
        return;
      }

      // Map Twilio status to our CallStatus
      const mappedStatus = this.mapTwilioStatus(twilioStatus);
      if (!mappedStatus) {
        this.logger.debug(
          `Ignoring Twilio status ${twilioStatus} for call ${call.id}`,
        );
        return;
      }

      // Check if call already has a goal-based terminal status
      if (this.isTerminalStatus(call.status) && call.endedReason) {
        const isGoalBased = call.endedReason.includes('Goal achieved') || 
                           call.endedReason.includes('Goal not achieved') ||
                           call.endedReason.includes('contacts extracted') ||
                           call.endedReason.includes('no contacts extracted');
        
        // Don't override goal-based decisions with generic Twilio status
        if (isGoalBased && twilioStatus === 'completed') {
          this.logger.debug(
            `Not overriding goal-based status for call ${call.id}: ${call.status} (${call.endedReason})`
          );
          return;
        }
        
        // Only override if Twilio has more specific error information
        const hasError = reason && (reason.includes('Error') || reason.includes('failed'));
        if (isGoalBased && !hasError) {
          this.logger.debug(
            `Not overriding goal-based status for call ${call.id} with generic Twilio status: ${twilioStatus}`
          );
          return;
        }
      }

      await this.updateStatus(
        call.id,
        mappedStatus,
        reason || `Twilio: ${twilioStatus}`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to handle Twilio status update for ${twilioCallSid}:`,
        error,
      );
    }
  }

  /**
   * Check if a status transition is valid
   */
  private isValidTransition(from: CallStatus, to: CallStatus): boolean {
    const allowedTransitions = this.validTransitions.get(from) || [];
    return allowedTransitions.includes(to);
  }

  /**
   * Check if status is terminal (call ended)
   */
  private isTerminalStatus(status: CallStatus): boolean {
    return status === CallStatus.COMPLETED || status === CallStatus.FAILED;
  }

  /**
   * Map Twilio status to our CallStatus enum
   */
  private mapTwilioStatus(twilioStatus: string): CallStatus | null {
    switch (twilioStatus.toLowerCase()) {
      case 'initiated':
      case 'ringing':
        return null; // Don't update - we'll handle this via WebSocket events
      case 'answered':
      case 'in-progress':
        return CallStatus.IN_PROGRESS;
      case 'completed':
        return CallStatus.COMPLETED;
      case 'failed':
      case 'busy':
      case 'no-answer':
      case 'canceled':
        return CallStatus.FAILED;
      default:
        return null;
    }
  }

  /**
   * Initialize call status when creating a new call
   */
  async initializeCallStatus(callId: string, reason?: string): Promise<void> {
    await this.updateStatus(
      callId,
      CallStatus.QUEUED,
      reason || 'Call created',
    );
  }

  /**
   * Mark call as in progress (when WebSocket stream starts)
   */
  async markInProgress(callId: string, reason?: string): Promise<void> {
    await this.updateStatus(
      callId,
      CallStatus.IN_PROGRESS,
      reason || 'Stream started',
    );
  }

  /**
   * Mark call as completed (successful goal achievement)
   */
  async markCompleted(callId: string, reason?: string): Promise<void> {
    const completionReason = reason || 'Goal achieved';
    this.logger.log(`🎆 Marking call ${callId} as COMPLETED: ${completionReason}`);
    
    await this.updateStatus(
      callId,
      CallStatus.COMPLETED,
      completionReason,
    );
    
    // Check if goal is achieved and disable retries
    try {
      this.logger.debug(`🎯 Checking goal achievement for call ${callId}...`);
      const goalAchieved = await this.retryService.checkCallSuccess(callId);
      if (goalAchieved) {
        this.logger.log(`✅ Goal achieved for call ${callId}, retries will be disabled`);
      } else {
        this.logger.debug(`⚠️ Call ${callId} marked completed but goal not verified as achieved`);
      }
    } catch (error) {
      this.logger.error(`❌ Failed to check goal achievement for call ${callId}:`, error);
    }
  }

  /**
   * Mark call as failed (goal not achieved or error)
   */
  async markFailed(callId: string, reason?: string): Promise<void> {
    const failureReason = reason || 'Call failed';
    this.logger.log(`❌ Marking call ${callId} as FAILED: ${failureReason}`);
    
    await this.updateStatus(callId, CallStatus.FAILED, failureReason);
    
    // Try to schedule a retry if configured
    try {
      this.logger.debug(`🔄 Attempting to schedule retry for failed call ${callId}...`);
      const retryScheduled = await this.retryService.scheduleRetry(callId, reason);
      if (retryScheduled) {
        this.logger.log(`✅ Retry scheduled for failed call ${callId}`);
      } else {
        this.logger.log(`⚠️ No retry scheduled for failed call ${callId} (max attempts reached or retries disabled)`);
      }
    } catch (error) {
      this.logger.error(`❌ Failed to schedule retry for call ${callId}:`, error);
    }
  }

  /**
   * Mark call on hold (detected by HoldDetector - future enhancement)
   */
  async markOnHold(callId: string, reason?: string): Promise<void> {
    await this.updateStatus(callId, CallStatus.HOLD, reason || 'Call on hold');
  }
}
