import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ColdStartService } from './cold-start.service';
import { RedisService } from './redis.service';
import { VoiceController } from './voice.controller';
import { VoiceGateway } from './voice.gateway';
import { VoiceService } from './voice.service';
import { TtsPlayerService } from './tts-player.service';
import { IvrOrchestratorService } from './services/ivr-orchestrator.service';
import { IvrLoggerService } from './services/ivr-logger.service';
import { TwilioService } from './services/twilio.service';
import { TextToSpeechService } from './services/text-to-speech.service';
import { CallStatusService } from './services/call-status.service';
import { TranscriptService } from './services/transcript.service';
import { RetryService } from './services/retry.service';
import { RetryProcessorService } from './services/retry-processor.service';

@Module({
  imports: [ConfigModule],
  controllers: [VoiceController],
  providers: [
    VoiceService,
    RedisService,
    VoiceGateway,
    ColdStartService,
    TtsPlayerService,
    IvrOrchestratorService,
    IvrLoggerService,
    TwilioService,
    TextToSpeechService,
    CallStatusService,
    TranscriptService,
    RetryService,
    RetryProcessorService,
  ],
  exports: [
    ColdStartService,
    RedisService,
    TtsPlayerService,
    IvrOrchestratorService,
    IvrLoggerService,
    TwilioService,
    TextToSpeechService,
    CallStatusService,
    TranscriptService,
    RetryService,
    RetryProcessorService,
  ],
})
export class VoiceModule {}
