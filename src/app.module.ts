import { DynamicModule, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AppMode, appMode } from './app-mode';
import { DemoModule } from './demo/demo.module';
import { VoiceModule } from './voice/voice.module';
import { ScraperModule } from './scraper/scraper.module';

@Module({})
export class AppModule {
  /**
   * Demo mode needs no database, Redis or API keys. Live mode loads the
   * Twilio, OpenAI and scraper code.
   */
  static register(mode?: AppMode): DynamicModule {
    const config = ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: ['.env', '.env.development.local'],
    });
    const features =
      (mode ?? appMode()) === 'live' ? [VoiceModule, ScraperModule] : [DemoModule];

    return {
      module: AppModule,
      imports: [config, ...features],
      controllers: [AppController],
      providers: [AppService],
    };
  }
}
