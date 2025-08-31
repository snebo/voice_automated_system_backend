import { Injectable, Logger } from '@nestjs/common';
import OpenAI from 'openai';
import * as ffmpeg from 'fluent-ffmpeg';
import { Readable } from 'stream';
import { pcm16ToMuLaw, resample16kTo8k } from '../audio-utils';

@Injectable()
export class TextToSpeechService {
  private readonly logger = new Logger(TextToSpeechService.name);
  private openai: OpenAI;

  constructor() {
    this.openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
    });
  }

  async synthesize(
    text: string,
    voice: 'alloy' | 'echo' | 'fable' | 'onyx' | 'nova' | 'shimmer' = 'nova',
  ): Promise<Buffer> {
    try {
      this.logger.debug(
        `Synthesizing speech for text: "${text}" with voice: ${voice}`,
      );

      const response = await this.openai.audio.speech.create({
        model: 'tts-1',
        voice,
        input: text,
        response_format: 'mp3',
      });

      const buffer = Buffer.from(await response.arrayBuffer());

      this.logger.debug(
        `Successfully synthesized ${buffer.length} bytes of audio`,
      );

      return buffer;
    } catch (error) {
      this.logger.error(`Failed to synthesize speech: ${error.message}`);
      throw error;
    }
  }

  async synthesizeForIvr(text: string): Promise<Buffer> {
    try {
      this.logger.debug(`Synthesizing IVR speech: "${text}"`);

      // Get MP3 from OpenAI TTS
      const response = await this.openai.audio.speech.create({
        model: 'tts-1',
        voice: 'nova',
        input: text,
        response_format: 'mp3',
      });

      const mp3Buffer = Buffer.from(await response.arrayBuffer());

      // Convert MP3 to PCM16 8kHz using ffmpeg
      const pcm16Buffer = await this.convertMp3ToPCM16_8k(mp3Buffer);

      // Convert PCM16 to μ-law
      const pcm16Array = new Int16Array(
        pcm16Buffer.buffer,
        pcm16Buffer.byteOffset,
        pcm16Buffer.length / 2,
      );
      const muLawBuffer = pcm16ToMuLaw(pcm16Array);

      this.logger.debug(
        `Converted to ${muLawBuffer.length} bytes of μ-law audio`,
      );

      return muLawBuffer;
    } catch (error) {
      this.logger.error(`Failed to synthesize IVR speech: ${error.message}`);
      throw error;
    }
  }

  private async convertMp3ToPCM16_8k(mp3Buffer: Buffer): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];

      const command = ffmpeg()
        .input(Readable.from(mp3Buffer))
        .inputFormat('mp3')
        .audioCodec('pcm_s16le')
        .audioChannels(1)
        .audioFrequency(8000)
        .format('s16le')
        .on('error', (err) => {
          this.logger.error(`FFmpeg error: ${err.message}`);
          reject(err);
        })
        .on('end', () => {
          resolve(Buffer.concat(chunks));
        });

      const stream = command.pipe();
      stream.on('data', (chunk) => chunks.push(chunk));
      stream.on('error', reject);
    });
  }
}
