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
  ],
  exports: [
    ColdStartService,
    RedisService,
    RealtimeClientService,
    TtsPlayerService,
    VadService,
  ],
})
export class VoiceModule {}
