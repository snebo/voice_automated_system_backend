import { Injectable, Logger } from '@nestjs/common';
import { SpeakerRole } from '@prisma/client';
import { ColdStartService } from '../cold-start.service';
import { RedisService } from '../redis.service';

interface TranscriptTurnData {
  callId: string;
  role: SpeakerRole;
  text: string;
  startedAt?: Date;
  endedAt?: Date;
  meta?: any;
}

export interface TranscriptTurnWithIvr {
  id: string;
  callId: string;
  seq: number;
  role: SpeakerRole;
  text: string;
  startedAt: Date | null;
  endedAt: Date | null;
  meta: any;
  createdAt: Date;
}

@Injectable()
export class TranscriptService {
  private readonly logger = new Logger(TranscriptService.name);

  constructor(
    private readonly coldStartService: ColdStartService,
    private readonly redis: RedisService,
  ) {}

  /**
   * Add a transcript turn with automatic sequence numbering
   */
  async addTranscriptTurn(turnData: TranscriptTurnData): Promise<number> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      // Get next sequence number from Redis
      const seq = await this.getNextSequence(turnData.callId);

      // Create transcript turn
      const turn = await prisma.transcriptTurn.create({
        data: {
          callId: turnData.callId,
          seq,
          role: turnData.role,
          text: turnData.text,
          startedAt: turnData.startedAt,
          endedAt: turnData.endedAt,
          meta: turnData.meta || undefined,
        },
      });

      this.logger.log(
        `Added transcript turn ${seq} for call ${turnData.callId}: ${turnData.role} - "${turnData.text.substring(0, 100)}${turnData.text.length > 100 ? '...' : ''}"`,
      );

      return seq;
    } catch (error) {
      this.logger.error(
        `Failed to add transcript turn for call ${turnData.callId}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Add human transcript from ASR final
   */
  async addHumanTranscript(
    callId: string,
    text: string,
    startedAt?: Date,
    endedAt?: Date,
  ): Promise<number> {
    return this.addTranscriptTurn({
      callId,
      role: SpeakerRole.HUMAN,
      text,
      startedAt,
      endedAt,
    });
  }

  /**
   * Add AI assistant transcript from response completion
   */
  async addAssistantTranscript(
    callId: string,
    text: string,
    meta?: any,
  ): Promise<number> {
    return this.addTranscriptTurn({
      callId,
      role: SpeakerRole.ASSISTANT,
      text,
      meta,
    });
  }

  /**
   * Add IVR prompt transcript when detected/normalized
   */
  async addIvrTranscript(
    callId: string,
    text: string,
    meta?: any,
  ): Promise<number> {
    return this.addTranscriptTurn({
      callId,
      role: SpeakerRole.IVR,
      text,
      meta,
    });
  }

  /**
   * Add system note/reason transcript
   */
  async addSystemTranscript(
    callId: string,
    text: string,
    meta?: any,
  ): Promise<number> {
    return this.addTranscriptTurn({
      callId,
      role: SpeakerRole.SYSTEM,
      text,
      meta,
    });
  }

  /**
   * Get complete transcript for a call with IVR steps
   */
  async getCallTranscript(callId: string): Promise<{
    transcriptTurns: TranscriptTurnWithIvr[];
    ivrSteps: any[];
    summary: {
      totalTurns: number;
      humanTurns: number;
      assistantTurns: number;
      ivrTurns: number;
      systemTurns: number;
    };
  }> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      // Get call with transcript turns and IVR steps
      const call = await prisma.call.findUnique({
        where: { id: callId },
        select: {
          id: true,
          transcriptTurns: {
            orderBy: { seq: 'asc' },
            select: {
              id: true,
              callId: true,
              seq: true,
              role: true,
              text: true,
              startedAt: true,
              endedAt: true,
              meta: true,
              createdAt: true,
            },
          },
          ivrSteps: {
            orderBy: { seq: 'asc' },
            select: {
              id: true,
              seq: true,
              inputType: true,
              inputValue: true,
              promptText: true,
              matchedRule: true,
              decisionScore: true,
              createdAt: true,
            },
          },
        },
      });

      if (!call) {
        throw new Error(`Call ${callId} not found`);
      }

      // Calculate summary statistics
      const summary = {
        totalTurns: call.transcriptTurns.length,
        humanTurns: call.transcriptTurns.filter(
          (t) => t.role === SpeakerRole.HUMAN,
        ).length,
        assistantTurns: call.transcriptTurns.filter(
          (t) => t.role === SpeakerRole.ASSISTANT,
        ).length,
        ivrTurns: call.transcriptTurns.filter((t) => t.role === SpeakerRole.IVR)
          .length,
        systemTurns: call.transcriptTurns.filter(
          (t) => t.role === SpeakerRole.SYSTEM,
        ).length,
      };

      return {
        transcriptTurns: call.transcriptTurns,
        ivrSteps: call.ivrSteps,
        summary,
      };
    } catch (error) {
      this.logger.error(`Failed to get transcript for call ${callId}:`, error);
      throw error;
    }
  }

  /**
   * Get transcript turns by role
   */
  async getTranscriptByRole(
    callId: string,
    role: SpeakerRole,
  ): Promise<TranscriptTurnWithIvr[]> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      const turns = await prisma.transcriptTurn.findMany({
        where: {
          callId,
          role,
        },
        orderBy: { seq: 'asc' },
        select: {
          id: true,
          callId: true,
          seq: true,
          role: true,
          text: true,
          startedAt: true,
          endedAt: true,
          meta: true,
          createdAt: true,
        },
      });

      return turns;
    } catch (error) {
      this.logger.error(
        `Failed to get ${role} transcript for call ${callId}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Search transcripts by text content
   */
  async searchTranscripts(
    callId: string,
    searchText: string,
    role?: SpeakerRole,
  ): Promise<TranscriptTurnWithIvr[]> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      const whereClause: any = {
        callId,
        text: {
          contains: searchText,
          mode: 'insensitive',
        },
      };

      if (role) {
        whereClause.role = role;
      }

      const turns = await prisma.transcriptTurn.findMany({
        where: whereClause,
        orderBy: { seq: 'asc' },
        select: {
          id: true,
          callId: true,
          seq: true,
          role: true,
          text: true,
          startedAt: true,
          endedAt: true,
          meta: true,
          createdAt: true,
        },
      });

      return turns;
    } catch (error) {
      this.logger.error(
        `Failed to search transcripts for call ${callId}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Get conversation flow as formatted text
   */
  async getFormattedTranscript(callId: string): Promise<string> {
    const { transcriptTurns } = await this.getCallTranscript(callId);

    const formatted = transcriptTurns
      .map((turn) => {
        const timestamp = turn.createdAt.toISOString().slice(11, 19);
        const roleLabel = this.getRoleLabel(turn.role);
        return `[${timestamp}] ${roleLabel}: ${turn.text}`;
      })
      .join('\n');

    return formatted;
  }

  /**
   * Clean up old transcript data (optional retention policy)
   */
  async cleanupOldTranscripts(olderThanDays: number = 90): Promise<number> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      const cutoffDate = new Date(
        Date.now() - olderThanDays * 24 * 60 * 60 * 1000,
      );

      const result = await prisma.transcriptTurn.deleteMany({
        where: {
          createdAt: {
            lt: cutoffDate,
          },
        },
      });

      this.logger.log(
        `Cleaned up ${result.count} transcript turns older than ${olderThanDays} days`,
      );
      return result.count;
    } catch (error) {
      this.logger.error('Failed to cleanup old transcripts:', error);
      throw error;
    }
  }

  /**
   * Reserve a transcript turn with a sequence number (placeholder)
   * Used to ensure proper ordering by allocating seq at turn boundaries
   */
  async reserveTranscriptTurn(
    callId: string,
    role: SpeakerRole,
    meta?: any,
  ): Promise<number> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      // Get next sequence number from Redis
      const seq = await this.getNextSequence(callId);

      // Create placeholder transcript turn
      const turn = await prisma.transcriptTurn.create({
        data: {
          callId,
          seq,
          role,
          text: '(pending)', // Placeholder text
          startedAt: new Date(), // Will be updated later
          meta: { ...meta, reserved: true, reservedAt: new Date().toISOString() },
        },
      });

      this.logger.debug(
        `Reserved transcript turn ${seq} for call ${callId}: ${role}`,
      );

      return seq;
    } catch (error) {
      this.logger.error(
        `Failed to reserve transcript turn for call ${callId}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Update a reserved transcript turn with actual content
   */
  async updateReservedTranscript(
    callId: string,
    seq: number,
    text: string,
    startedAt?: Date,
    endedAt?: Date,
    additionalMeta?: any,
  ): Promise<void> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      // Find the reserved turn
      const existingTurn = await prisma.transcriptTurn.findFirst({
        where: { callId, seq },
      });

      if (!existingTurn) {
        this.logger.warn(
          `No reserved turn found for call ${callId} seq ${seq}, creating new`,
        );
        // Fallback: create new turn if reservation doesn't exist
        await prisma.transcriptTurn.create({
          data: {
            callId,
            seq,
            role: SpeakerRole.HUMAN, // Default, should be passed
            text,
            startedAt,
            endedAt,
            meta: additionalMeta,
          },
        });
        return;
      }

      // Update the reserved turn
      const meta = existingTurn.meta as any || {};
      delete meta.reserved; // Remove reservation flag
      
      await prisma.transcriptTurn.update({
        where: { id: existingTurn.id },
        data: {
          text,
          startedAt: startedAt || existingTurn.startedAt,
          endedAt: endedAt || new Date(),
          meta: { ...meta, ...additionalMeta, updatedAt: new Date().toISOString() },
        },
      });

      this.logger.log(
        `Updated reserved transcript ${seq} for call ${callId}: "${text.substring(0, 100)}${text.length > 100 ? '...' : ''}"`,
      );
    } catch (error) {
      this.logger.error(
        `Failed to update reserved transcript for call ${callId} seq ${seq}:`,
        error,
      );
      throw error;
    }
  }

  /**
   * Get next sequence number for a call using Redis INCR
   */
  private async getNextSequence(callId: string): Promise<number> {
    const seqKey = `call:${callId}:seq`;
    const seq = await this.redis.incr(seqKey);

    // Set expiration for sequence counter (24 hours after last increment)
    await this.redis.expire(seqKey, 86400);

    return seq;
  }

  /**
   * Get human-readable role label
   */
  private getRoleLabel(role: SpeakerRole): string {
    switch (role) {
      case SpeakerRole.HUMAN:
        return 'HUMAN';
      case SpeakerRole.ASSISTANT:
        return 'AI';
      case SpeakerRole.IVR:
        return 'IVR';
      case SpeakerRole.SYSTEM:
        return 'SYSTEM';
      default:
        return 'UNKNOWN';
    }
  }

  /**
   * Get call statistics including transcript metrics
   */
  async getCallStatistics(callId: string): Promise<{
    totalTurns: number;
    turnsByRole: Record<string, number>;
    averageTurnLength: number;
    conversationDuration?: number;
    firstTurn?: Date;
    lastTurn?: Date;
  }> {
    const prisma = this.coldStartService.getPrismaClient();

    try {
      const turns = await prisma.transcriptTurn.findMany({
        where: { callId },
        select: {
          role: true,
          text: true,
          createdAt: true,
        },
        orderBy: { seq: 'asc' },
      });

      if (turns.length === 0) {
        return {
          totalTurns: 0,
          turnsByRole: {},
          averageTurnLength: 0,
        };
      }

      const turnsByRole: Record<string, number> = {};
      let totalTextLength = 0;

      turns.forEach((turn) => {
        turnsByRole[turn.role] = (turnsByRole[turn.role] || 0) + 1;
        totalTextLength += turn.text.length;
      });

      const firstTurn = turns[0].createdAt;
      const lastTurn = turns[turns.length - 1].createdAt;
      const conversationDuration = lastTurn.getTime() - firstTurn.getTime();

      return {
        totalTurns: turns.length,
        turnsByRole,
        averageTurnLength: Math.round(totalTextLength / turns.length),
        conversationDuration,
        firstTurn,
        lastTurn,
      };
    } catch (error) {
      this.logger.error(`Failed to get call statistics for ${callId}:`, error);
      throw error;
    }
  }
}
