import { Body, Controller, Get, Logger, Post, Res, Param } from '@nestjs/common';
import { Response } from 'express';
import { VoiceService } from './voice.service';
import { IvrOrchestratorService } from './services/ivr-orchestrator.service';
import { ColdStartService } from './cold-start.service';

@Controller()
export class VoiceController {
  private readonly logger = new Logger(VoiceController.name);

  constructor(
    private readonly voiceService: VoiceService,
    private readonly ivrOrchestrator: IvrOrchestratorService,
    private readonly coldStartService: ColdStartService,
  ) {}

  @Get('healthz')
  getHealth() {
    return {
      ok: true,
      ts: new Date().toISOString(),
    };
  }

  @Post('calls/start')
  async startCall(@Body() body: { 
    to: string; 
    hospital?: string;
    ivrGoal?: { target: string; synonyms?: string[] } | string;
  }) {
    const { to, hospital, ivrGoal } = body;
    this.logger.log(`Starting outbound call to ${to}`);

    const callId = await this.voiceService.initiateCall(to, hospital, ivrGoal);

    return { callId };
  }

  @Post('voice/answer')
  async handleVoiceAnswer(@Body() body: any, @Res() res: Response) {
    const answeredAt = new Date().toISOString();
    this.logger.log(`Call answered at: ${answeredAt}`);

    // Get hospital name from call record using CallSid
    const hospital = await this.voiceService.getHospitalFromCall(body.CallSid);
    
    const twiml = this.voiceService.generateAnswerTwiML(hospital);
    const twimlReturnedAt = new Date().toISOString();
    this.logger.log(`TwiML returned [greeting played at]: ${twimlReturnedAt}`);

    res.status(200).type('text/xml'); // TwiML markup language header response type
    res.send(twiml);
  }

  // Test endpoints for IVR functionality
  @Post('test/ivr/simulate-transcript')
  async simulateTranscript(@Body() body: { 
    callSid: string; 
    text: string; 
    type?: 'final' | 'partial';
  }) {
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
          status: 'in-progress',
          answeredAt: new Date(),
        },
      });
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
      callId: call.id 
    };
  }

  @Post('test/ivr/simulate-dtmf')
  async simulateDtmf(@Body() body: { callSid: string; digit: string; }) {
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
      message: `Simulated DTMF: "${digit}"` 
    };
  }

  @Get('test/ivr/status/:callSid')
  async getIvrStatus(@Param('callSid') callSid: string) {
    
    const prisma = this.coldStartService.getPrismaClient();
    const call = await prisma.call.findUnique({
      where: { twilioCallSid: callSid },
      include: { ivrSteps: { orderBy: { seq: 'asc' } } },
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
      },
      ivrSteps: call.ivrSteps,
      totalSteps: call.ivrSteps.length,
    };
  }
}
