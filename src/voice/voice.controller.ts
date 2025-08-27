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
  // eslint-disable-next-line @typescript-eslint/require-await
  async handleVoiceAnswer(@Res() res: Response) {
    const answeredAt = new Date().toISOString();
    this.logger.log(`Call answered at: ${answeredAt}`);

    const twiml = this.voiceService.generateAnswerTwiML();
    const twimlReturnedAt = new Date().toISOString();
    this.logger.log(`TwiML returned [greeting played at]: ${twimlReturnedAt}`);

    res.status(200).type('text/xml'); // TwiML markup language header response type
    res.send(twiml);
  }
}
