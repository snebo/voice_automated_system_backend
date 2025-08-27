import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

@Injectable()
export class ColdStartService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ColdStartService.name);
  private prisma!: PrismaClient; // !: Definite assignment assertion

  /**
   * on module init
   * initializes prisma client, llm client, and tts client and keeps them running
   * == this is supposed to help with latency issues ==
   */
  async onModuleInit() {
    this.logger.log('Initializing cold-start services...');

    this.prisma = new PrismaClient();
    await this.prisma.$connect();
    this.logger.log('Prisma client connected');

    await this.initializeLLMClient();
    await this.initializeTTSClient();

    this.logger.log('Cold-start services initialized successfully');
  }

  private async initializeLLMClient() {
    this.logger.log('Initializing LLM client (stub)');
    await Promise.resolve();
  }

  private async initializeTTSClient() {
    this.logger.log('Initializing TTS client (stub)');
    await Promise.resolve();
  }
  // eslint-disable-next-line @typescript-eslint/require-await
  async fakeTTS(): Promise<Buffer> {
    return Buffer.from('');
  }
  // eslint-disable-next-line @typescript-eslint/require-await
  async fakeLLM(prompt: string): Promise<string> {
    return `Response to: ${prompt}`;
  }

  getPrismaClient(): PrismaClient {
    if (!this.prisma) {
      // guard rail againt failed prisma client initialization
      throw new Error('Prisma client not initialized');
    }
    return this.prisma;
  }

  async onModuleDestroy() {
    await this.prisma.$disconnect();
  }
}
