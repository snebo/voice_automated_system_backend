/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import {
  Body,
  Controller,
  Get,
  Logger,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { CallStatus } from '@prisma/client';
import { Response } from 'express';
import { ColdStartService } from './cold-start.service';
import { CallStatusService } from './services/call-status.service';
import { IvrOrchestratorService } from './services/ivr-orchestrator.service';
import { TranscriptService } from './services/transcript.service';
import { RetryService, RetryConfiguration } from './services/retry.service';
import { RetryProcessorService } from './services/retry-processor.service';
import { GoalInput } from './types';
import { VoiceService } from './voice.service';

@Controller()
export class VoiceController {
  private readonly logger = new Logger(VoiceController.name);

  constructor(
    private readonly voiceService: VoiceService,
    private readonly ivrOrchestrator: IvrOrchestratorService,
    private readonly coldStartService: ColdStartService,
    private readonly callStatusService: CallStatusService,
    private readonly transcriptService: TranscriptService,
    private readonly retryService: RetryService,
    private readonly retryProcessor: RetryProcessorService,
  ) {}

  @Get('healthz')
  getHealth() {
    return {
      ok: true,
      ts: new Date().toISOString(),
    };
  }

  @Post('calls/start')
  async startCall(
    @Body()
    body: {
      to: string;
      hospital?: string;
      goal?: GoalInput;
      retryConfig?: RetryConfiguration;
    },
  ) {
    const { to, hospital, goal, retryConfig } = body;
    this.logger.log(`🚀 [STEP 1] Starting outbound call to ${to}`);
    this.logger.debug(
      `📋 Call parameters: hospital=${hospital}, goal=${JSON.stringify(goal)}`,
    );

    try {
      const callId = await this.voiceService.initiateCall(to, hospital, goal);
      this.logger.log(
        `✅ [STEP 1 COMPLETE] Call initiated successfully - Database ID: ${callId}`,
      );

      // Create retry configuration if provided
      if (retryConfig && retryConfig.enabled) {
        try {
          await this.retryService.createRetryConfig(callId, retryConfig, {
            to,
            hospital,
            goal,
          });
          this.logger.log(`Retry config created for call ${callId}`);
        } catch (retryError) {
          this.logger.error(`Failed to create retry config: ${retryError.message}`);
          // Don't fail the entire call, just log the error
        }
      }

      return { callId };
    } catch (error) {
      this.logger.error(
        `❌ [STEP 1 FAILED] Call initiation failed: ${error.message}`,
        error.stack,
      );
      throw error;
    }
  }

  @Post('voice/answer')
  async handleVoiceAnswer(@Body() body: any, @Res() res: Response) {
    const answeredAt = new Date().toISOString();
    const callSid = <string>body.CallSid;
    this.logger.log(
      `📞 [STEP 2] Call answered at: ${answeredAt} for call ${callSid}`,
    );
    this.logger.debug(`📋 Twilio callback body: ${JSON.stringify(body)}`);

    try {
      // Get hospital name from call record using CallSid
      this.logger.debug(`🔍 [STEP 2A] Looking up hospital for call ${callSid}`);
      const hospital = await this.voiceService.getHospitalFromCall(callSid);
      this.logger.debug(`🏥 [STEP 2A] Found hospital: ${hospital || 'None'}`);

      this.logger.debug(`📝 [STEP 2B] Generating TwiML for call ${callSid}`);
      const twiml = await this.voiceService.generateAnswerTwiML(
        callSid,
        hospital,
      );
      const twimlReturnedAt = new Date().toISOString();
      this.logger.log(
        `✅ [STEP 2 COMPLETE] TwiML returned at: ${twimlReturnedAt}`,
      );
      this.logger.debug(`📄 TwiML content: ${twiml}`);

      res.status(200).type('text/xml'); // TwiML markup language header response type
      res.send(twiml);
    } catch (error) {
      this.logger.error(
        `❌ [STEP 2 FAILED] Voice answer handling failed: ${error.message}`,
        error.stack,
      );
      res.status(500).send('Error processing call');
    }
  }

  @Post('voice/status')
  async handleTwilioStatusCallback(@Body() body: any, @Res() res: Response) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const {
      CallSid,
      CallStatus: twilioStatus,
      CallDuration,
      ErrorCode,
      ErrorMessage,
    } = body;

    this.logger.log(`Twilio status callback: ${CallSid} = ${twilioStatus}`);

    if (ErrorCode) {
      this.logger.error(
        `Twilio error for call ${CallSid}: ${ErrorCode} - ${ErrorMessage}`,
      );
    }

    // Handle status update via CallStatusService
    const reason = ErrorCode
      ? `Error ${ErrorCode}: ${ErrorMessage}`
      : twilioStatus === 'completed' && CallDuration
        ? `Call completed (${CallDuration}s)`
        : undefined;

    await this.callStatusService.handleTwilioStatusUpdate(
      CallSid as string,
      twilioStatus as string,
      reason,
    );

    // Twilio expects 200 OK response
    res.status(200).send('OK');
  }

  // Test endpoints for IVR functionality
  @Post('test/ivr/simulate-transcript')
  async simulateTranscript(
    @Body() body: { callSid: string; text: string; type?: 'final' | 'partial' },
  ) {
    const { callSid, text, type = 'final' } = body;

    // Get or create a call record
    const prisma = this.coldStartService.getPrismaClient();
    let call = await prisma.call.findUnique({
      where: { twilioCallSid: callSid },
    });

    if (!call) {
      call = await prisma.call.create({
        data: {
          twilioCallSid: callSid,
          from: '+1234567890',
          to: '+0987654321',
          businessName: 'Test Hospital',
          status: CallStatus.IN_PROGRESS,
        },
      });

      // Initialize status history for test call
      await this.callStatusService.initializeCallStatus(
        call.id,
        'Test call created',
      );
      await this.callStatusService.markInProgress(
        call.id,
        'Test simulation started',
      );
    }

    // Simulate ASR transcript
    if (type === 'final') {
      await this.ivrOrchestrator.handleAsrFinal(callSid, call.id, text);
    } else {
      await this.ivrOrchestrator.handleAsrPartial(callSid, call.id, text);
    }

    return {
      success: true,
      message: `Simulated ${type} transcript: "${text}"`,
      callId: call.id,
    };
  }

  @Post('test/ivr/simulate-dtmf')
  async simulateDtmf(@Body() body: { callSid: string; digit: string }) {
    const { callSid, digit } = body;

    const prisma = this.coldStartService.getPrismaClient();
    const call = await prisma.call.findUnique({
      where: { twilioCallSid: callSid },
    });

    if (!call) {
      return { error: 'Call not found' };
    }

    await this.ivrOrchestrator.handleDtmfInbound(callSid, call.id, digit);

    return {
      success: true,
      message: `Simulated DTMF: "${digit}"`,
    };
  }

  @Get('test/ivr/status/:callSid')
  async getIvrStatus(@Param('callSid') callSid: string) {
    const prisma = this.coldStartService.getPrismaClient();
    const call = await prisma.call.findUnique({
      where: { twilioCallSid: callSid },
      include: {
        ivrSteps: { orderBy: { seq: 'asc' } },
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });

    if (!call) {
      return { error: 'Call not found' };
    }

    return {
      call: {
        id: call.id,
        twilioCallSid: call.twilioCallSid,
        status: call.status,
        businessName: call.businessName,
        goal: call.goal,
        endedReason: call.endedReason,
        answeredAt: call.answeredAt,
        endedAt: call.endedAt,
      },
      statusHistory: call.statusHistory,
      ivrSteps: call.ivrSteps,
      totalSteps: call.ivrSteps.length,
    };
  }

  // New API endpoints for call status management
  @Get('calls/:callId/status')
  async getCallStatus(@Param('callId') callId: string) {
    const status = await this.callStatusService.getCurrentStatus(callId);

    if (!status) {
      return { error: 'Call not found' };
    }

    return { callId, status };
  }

  @Get('calls/:callId/history')
  async getCallHistory(@Param('callId') callId: string) {
    const history = await this.callStatusService.getStatusHistory(callId);

    if (!history) {
      return { error: 'Call not found' };
    }

    return history;
  }

  @Get('calls')
  async getCalls(
    @Query('status') status?: CallStatus,
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
  ) {
    const parsedLimit = limit ? parseInt(limit, 10) : 50;
    const parsedOffset = offset ? parseInt(offset, 10) : 0;

    if (status) {
      const calls = await this.callStatusService.getCallsByStatus(
        status,
        parsedLimit,
        parsedOffset,
      );
      return {
        calls,
        total: calls.length,
        status,
        limit: parsedLimit,
        offset: parsedOffset,
      };
    }

    // If no status filter, get all calls from database
    const prisma = this.coldStartService.getPrismaClient();
    const calls = await prisma.call.findMany({
      select: {
        id: true,
        status: true,
        twilioCallSid: true,
        from: true,
        to: true,
        businessName: true,
        goal: true,
        contacts: true,
        endedReason: true,
        answeredAt: true,
        endedAt: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
      take: parsedLimit,
      skip: parsedOffset,
    });

    return {
      calls,
      total: calls.length,
      limit: parsedLimit,
      offset: parsedOffset,
    };
  }

  @Get('calls/:callId/transcript')
  async getCallTranscript(@Param('callId') callId: string) {
    try {
      const transcript = await this.transcriptService.getCallTranscript(callId);
      return transcript;
    } catch (error) {
      this.logger.error(`Failed to get transcript for call ${callId}:`, error);
      return { error: 'Call not found or transcript unavailable' };
    }
  }

  @Get('calls/:callId/transcript/formatted')
  async getFormattedTranscript(@Param('callId') callId: string) {
    try {
      const formatted =
        await this.transcriptService.getFormattedTranscript(callId);
      return { callId, transcript: formatted };
    } catch (error) {
      this.logger.error(
        `Failed to get formatted transcript for call ${callId}:`,
        error,
      );
      return { error: 'Call not found or transcript unavailable' };
    }
  }

  @Get('calls/:callId/stats')
  async getCallStatistics(@Param('callId') callId: string) {
    try {
      const stats = await this.transcriptService.getCallStatistics(callId);
      return { callId, ...stats };
    } catch (error) {
      this.logger.error(`Failed to get call statistics for ${callId}:`, error);
      return { error: 'Call not found or statistics unavailable' };
    }
  }

  @Get('calls/:callId/contacts')
  async getCallContacts(@Param('callId') callId: string) {
    try {
      const prisma = this.coldStartService.getPrismaClient();
      const call = await prisma.call.findUnique({
        where: { id: callId },
        select: { contacts: true },
      });

      if (!call) {
        return { error: 'Call not found' };
      }

      // Transform the raw contacts data to match frontend expectations
      if (call.contacts && Array.isArray(call.contacts)) {
        return {
          callId,
          contacts: {
            extractedAt: new Date().toISOString(),
            extractionSuccess: true,
            contacts: call.contacts,
            extractionError: null,
            totalContacts: call.contacts.length,
          },
        };
      }

      return {
        callId,
        contacts: {
          extractedAt: new Date().toISOString(),
          extractionSuccess: false,
          contacts: [],
          extractionError: 'No contacts found',
          totalContacts: 0,
        },
      };
    } catch (error) {
      this.logger.error(`Failed to get contacts for call ${callId}:`, error);
      return {
        callId,
        contacts: {
          extractedAt: new Date().toISOString(),
          extractionSuccess: false,
          contacts: [],
          extractionError: error.message || 'Failed to extract contacts',
          totalContacts: 0,
        },
      };
    }
  }

  // Retry management endpoints
  @Get('calls/:callId/retry-status')
  async getRetryStatus(@Param('callId') callId: string) {
    try {
      const status = await this.retryService.getRetryStatus(callId);
      return { callId, retryStatus: status };
    } catch (error) {
      this.logger.error(`Failed to get retry status for call ${callId}:`, error);
      return { error: 'Failed to get retry status' };
    }
  }

  @Post('calls/:callId/cancel-retries')
  async cancelRetries(@Param('callId') callId: string) {
    try {
      await this.retryService.cancelRetries(callId);
      return { success: true, message: 'Retries cancelled' };
    } catch (error) {
      this.logger.error(`Failed to cancel retries for call ${callId}:`, error);
      return { error: 'Failed to cancel retries' };
    }
  }

  @Post('admin/trigger-retry-processing')
  async triggerRetryProcessing() {
    try {
      const processed = await this.retryProcessor.triggerRetryProcessing();
      return { success: true, processedCalls: processed };
    } catch (error) {
      this.logger.error('Failed to trigger retry processing:', error);
      return { error: 'Failed to trigger retry processing' };
    }
  }

  @Get('admin/retry-processor-status')
  async getRetryProcessorStatus() {
    try {
      const status = this.retryProcessor.getProcessorStatus();
      return { success: true, status };
    } catch (error) {
      this.logger.error('Failed to get retry processor status:', error);
      return { error: 'Failed to get processor status' };
    }
  }

  @Post('test/create-retry-config/:callId')
  async testCreateRetryConfig(
    @Param('callId') callId: string,
    @Body() body: { to: string; hospital?: string; goal?: any }
  ) {
    try {
      const { to, hospital, goal } = body;
      await this.retryService.createRetryConfig(
        callId,
        {
          enabled: true,
          maxAttempts: 3,
          intervalMinutes: 5,
          stopConditions: ['COMPLETED', 'MAX_ATTEMPTS'],
        },
        { to, hospital, goal }
      );
      return { success: true, message: 'Retry config created for testing' };
    } catch (error) {
      this.logger.error(`Failed to create test retry config: ${error.message}`);
      return { error: 'Failed to create retry config' };
    }
  }

  @Post('test/schedule-retry/:callId')
  async testScheduleRetry(@Param('callId') callId: string) {
    try {
      const scheduled = await this.retryService.scheduleRetry(callId, 'Manual test');
      return { success: true, scheduled };
    } catch (error) {
      this.logger.error(`Failed to schedule test retry: ${error.message}`);
      return { error: 'Failed to schedule retry' };
    }
  }
}
