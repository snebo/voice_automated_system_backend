import { Module } from '@nestjs/common';
import { VoiceController } from './voice.controller';
import { VoiceService } from './voice.service';
import { VoiceGateway } from './voice.gateway';
import { ColdStartService } from './cold-start.service';

@Module({
  controllers: [VoiceController],
  providers: [VoiceService, VoiceGateway, ColdStartService],
  exports: [ColdStartService],
})
export class VoiceModule {}