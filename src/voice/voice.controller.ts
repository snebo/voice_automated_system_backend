import {
  Body,
  Controller,
  Get,
  Logger,
  Post,
  Res,
  Param,
  Query,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import { Response } from 'express';
import { CallStatus } from '@prisma/client';
import { VoiceService } from './voice.service';
import { ApiKeyGuard } from '../security/api-key.guard';
import { TwilioSignatureGuard } from '../security/twilio-signature.guard';
import { ColdStartService } from './cold-start.service';
import { CallStatusService } from './services/call-status.service';
import { TranscriptService } from './services/transcript.service';

@Controller()
export class VoiceController {
  private readonly logger = new Logger(VoiceController.name);

  constructor(
    private readonly voiceService: VoiceService,
    private readonly coldStartService: ColdStartService,
    private readonly callStatusService: CallStatusService,
    private readonly transcriptService: TranscriptService,
  ) {}

  @Post('calls/start')
  @UseGuards(ApiKeyGuard)
  async startCall(
    @Body()
    body: {
      to: string;
      hospital?: string;
      ivrGoal?: { target: string; synonyms?: string[] } | string;
    },
  ) {
    const { to, hospital, ivrGoal } = body;
    if (!/^\+[1-9]\d{6,14}$/.test(to ?? '')) {
      throw new BadRequestException(
        'to must be a phone number in international format, e.g. +15551234567',
      );
    }
    this.logger.log(`Starting outbound call to ${to}`);

    const callId = await this.voiceService.initiateCall(to, hospital, ivrGoal);

    return { callId };
  }

  @Post('voice/answer')
  @UseGuards(TwilioSignatureGuard)
  async handleVoiceAnswer(@Body() body: any, @Res() res: Response) {
    const answeredAt = new Date().toISOString();
    this.logger.log(`Call answered at: ${answeredAt}`);

    // Get hospital name from call record using CallSid
    const hospital = await this.voiceService.getHospitalFromCall(body.CallSid);

    const twiml = this.voiceService.generateAnswerTwiML(hospital, body.CallSid);
    const twimlReturnedAt = new Date().toISOString();
    this.logger.log(`TwiML returned [greeting played at]: ${twimlReturnedAt}`);

    res.status(200).type('text/xml'); // TwiML markup language header response type
    res.send(twiml);
  }

  @Post('voice/status')
  @UseGuards(TwilioSignatureGuard)
  async handleTwilioStatusCallback(@Body() body: any, @Res() res: Response) {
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
      CallSid,
      twilioStatus,
      reason,
    );

    // Twilio expects 200 OK response
    res.status(200).send('OK');
  }

  // New API endpoints for call status management
  @Get('calls/:callId/status')
  @UseGuards(ApiKeyGuard)
  async getCallStatus(@Param('callId') callId: string) {
    const status = await this.callStatusService.getCurrentStatus(callId);

    if (!status) {
      return { error: 'Call not found' };
    }

    return { callId, status };
  }

  @Get('calls/:callId/history')
  @UseGuards(ApiKeyGuard)
  async getCallHistory(@Param('callId') callId: string) {
    const history = await this.callStatusService.getStatusHistory(callId);

    if (!history) {
      return { error: 'Call not found' };
    }

    return history;
  }

  @Get('calls')
  @UseGuards(ApiKeyGuard)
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
  @UseGuards(ApiKeyGuard)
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
  @UseGuards(ApiKeyGuard)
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
  @UseGuards(ApiKeyGuard)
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
  @UseGuards(ApiKeyGuard)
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

      return { callId, contacts: call.contacts || null };
    } catch (error) {
      this.logger.error(`Failed to get contacts for call ${callId}:`, error);
      return { error: 'Call not found or contacts unavailable' };
    }
  }
}
