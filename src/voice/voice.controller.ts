import { Body, Controller, Get, Logger, Post, Res } from '@nestjs/common';
import { Response } from 'express';
import { VoiceService } from './voice.service';

@Controller()
export class VoiceController {
  private readonly logger = new Logger(VoiceController.name);

  constructor(private readonly voiceService: VoiceService) {}

  @Get('healthz')
  getHealth() {
    return {
      ok: true,
      ts: new Date().toISOString(),
    };
  }

  @Post('calls/start')
  async startCall(@Body() body: { to: string; hospital?: string }) {
    const { to, hospital } = body;
    this.logger.log(`Starting outbound call to ${to}`);

    const callId = await this.voiceService.initiateCall(to, hospital);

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
}
