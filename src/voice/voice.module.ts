import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ColdStartService } from './cold-start.service';
import { RedisService } from './redis.service';
import { VoiceController } from './voice.controller';
import { VoiceGateway } from './voice.gateway';
import { VoiceService } from './voice.service';
import { RealtimeClientService } from './realtime-client.service';
import { TtsPlayerService } from './tts-player.service';
import { VadService } from './vad.service';
import { IvrOrchestratorService } from './services/ivr-orchestrator.service';
import { IvrLoggerService } from './services/ivr-logger.service';
import { TwilioService } from './services/twilio.service';
import { TextToSpeechService } from './services/text-to-speech.service';
import { CallStatusService } from './services/call-status.service';
import { TranscriptService } from './services/transcript.service';
import { ContactExtractionService } from './services/contact-extraction.service';

@Module({
  imports: [ConfigModule],
  controllers: [VoiceController],
  providers: [
    VoiceService,
    RedisService,
    VoiceGateway,
    ColdStartService,
    RealtimeClientService,
    TtsPlayerService,
    VadService,
    IvrOrchestratorService,
    IvrLoggerService,
    TwilioService,
    TextToSpeechService,
    CallStatusService,
    TranscriptService,
    ContactExtractionService,
  ],
  exports: [
    ColdStartService,
    RedisService,
    RealtimeClientService,
    TtsPlayerService,
    VadService,
    IvrOrchestratorService,
    IvrLoggerService,
    TwilioService,
    TextToSpeechService,
    CallStatusService,
    TranscriptService,
    ContactExtractionService,
  ],
})
export class VoiceModule {}
