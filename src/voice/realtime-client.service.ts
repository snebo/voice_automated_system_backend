/* eslint-disable @typescript-eslint/require-await */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'events';
import * as WebSocket from 'ws';
// Removed resampling import - keeping audio at native 8kHz
import { RedisService } from './redis.service';

interface RealtimeSession {
  ws: WebSocket;
  callSid: string;
  streamSid: string;
  events: EventEmitter;
  isConnected: boolean;
  audioBuffer: Buffer[];
}

@Injectable()
export class RealtimeClientService {
  private readonly logger = new Logger(RealtimeClientService.name);
  private sessions = new Map<string, RealtimeSession>();

  constructor(
    private readonly configService: ConfigService,
    private readonly redis: RedisService,
  ) {}

  async start(callSid: string, streamSid: string, hospital?: string): Promise<void> {
    if (this.sessions.has(streamSid)) {
      this.logger.warn(`Session already exists for stream ${streamSid}`);
      return;
    }

    const apiKey = this.configService.get('OPENAI_API_KEY');
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is not configured');
    }

    const model = this.configService.get(
      'OPENAI_REALTIME_MODEL',
      'gpt-4o-realtime-preview-2024-12-17',
    );
    
    this.logger.log(`🔧 Using OpenAI model: ${model}`);

    this.logger.log(
      `Starting OpenAI Realtime session for call ${callSid}, stream ${streamSid}`,
    );

    // Create WebSocket connection to OpenAI with model parameter
    const wsUrl = `wss://api.openai.com/v1/realtime?model=${model}`;
    this.logger.debug(`Connecting to OpenAI Realtime: ${wsUrl}`);
    const ws = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'OpenAI-Beta': 'realtime=v1',
      },
    });

    const events = new EventEmitter();
    const session: RealtimeSession = {
      ws,
      callSid,
      streamSid,
      events,
      isConnected: false,
      audioBuffer: [],
    };

    this.sessions.set(streamSid, session);

    // Set up WebSocket event handlers
    ws.on('open', () => {
      this.logger.log(`OpenAI WebSocket connected for stream ${streamSid}`);
      session.isConnected = true;

      // Send session configuration
      const greetingInstruction = hospital 
        ? `Start the conversation by saying "Hello, am I speaking with ${hospital}?" then continue as a helpful AI assistant.` 
        : 'Start the conversation by saying "Hello" then continue as a helpful AI assistant.';
      
      const sessionConfig = {
        type: 'session.update',
        session: {
          modalities: ['text', 'audio'],
          instructions:
            `${greetingInstruction} Be concise and natural in your responses. Use a friendly, conversational tone. Always respond with both text and audio. Keep responses brief - 1-2 sentences maximum.`,
          voice: 'ash', // Natural conversational voice
          input_audio_format: 'g711_ulaw', // Native Twilio format at 8kHz
          output_audio_format: 'g711_ulaw', // Native Twilio format at 8kHz
          input_audio_transcription: {
            model: 'whisper-1',
          },
          turn_detection: null, // We handle VAD locally
          temperature: 0.8,
          max_response_output_tokens: 4096,
        },
      };

      this.logger.log(`🔧 SENDING SESSION CONFIG: ${JSON.stringify(sessionConfig, null, 2)}`);
      ws.send(JSON.stringify(sessionConfig));
      this.logger.debug(`Sent session config for stream ${streamSid}`);
      
      // Request initial greeting response
      setTimeout(() => {
        if (session.ws.readyState === session.ws.OPEN) {
          const greetingRequest = {
            type: 'response.create',
            response: {
              modalities: ['text', 'audio'],
              instructions: hospital 
                ? `Say "Hello, am I speaking with ${hospital}?" in a friendly tone.`
                : 'Say "Hello" in a friendly tone.',
            },
          };
          session.ws.send(JSON.stringify(greetingRequest));
          this.logger.log(`Requested initial greeting for stream ${streamSid}`);
        }
      }, 100); // Small delay to ensure session is ready
    });

    ws.on('message', async (data: WebSocket.Data) => {
      try {
        const message = JSON.parse(data.toString());
        await this.handleRealtimeMessage(streamSid, message);
      } catch (error) {
        this.logger.error(`Error parsing OpenAI message: ${error}`);
      }
    });

    ws.on('error', (error) => {
      this.logger.error(
        `OpenAI WebSocket error for stream ${streamSid}: ${error.message}`,
      );
      this.logger.error(`WebSocket error stack: ${error.stack}`);
      session.isConnected = false;
    });

    ws.on('close', () => {
      this.logger.log(`OpenAI WebSocket closed for stream ${streamSid}`);
      session.isConnected = false;
      this.sessions.delete(streamSid);
    });
  }

  async appendAudio(streamSid: string, muLawBuffer: Buffer): Promise<void> {
    const session = this.sessions.get(streamSid);
    if (!session || !session.isConnected) {
      this.logger.warn(`Cannot append audio: session not found or not connected for stream ${streamSid}`);
      return;
    }

    if (!muLawBuffer || muLawBuffer.length === 0) {
      this.logger.warn(`Empty audio buffer received for stream ${streamSid}`);
      return;
    }

    // For g711_ulaw, send raw μ-law data directly to OpenAI
    // 200ms at 8kHz = 1600 bytes of μ-law data (increased for better transcription)
    const bytesPerChunk = 1600; // 200ms at 8kHz (better for speech recognition)
    
    // Add to buffer (but now it's a Buffer array, not Int16Array)
    session.audioBuffer = session.audioBuffer || [];
    session.audioBuffer.push(muLawBuffer);

    // Calculate total buffered bytes
    const totalBytes = session.audioBuffer.reduce(
      (sum, buf) => sum + buf.length,
      0,
    );

    // Removed frequent audio buffer logging

    if (totalBytes >= bytesPerChunk) {
      // Concatenate buffered audio
      const combined = Buffer.concat(session.audioBuffer);
      session.audioBuffer = [];

      // Convert to base64 for OpenAI (already in g711_ulaw format)
      const audioBase64 = combined.toString('base64');

      const audioMessage = {
        type: 'input_audio_buffer.append',
        audio: audioBase64,
      };

      // Removed verbose audio send logging
      
      if (session.ws.readyState === session.ws.OPEN) {
        session.ws.send(JSON.stringify(audioMessage));
      } else {
        this.logger.error(`WebSocket not open for stream ${streamSid}, readyState: ${session.ws.readyState}`);
        session.isConnected = false;
      }
    }
  }

  async commitSegment(streamSid: string): Promise<void> {
    const session = this.sessions.get(streamSid);
    if (!session || !session.isConnected) {
      this.logger.warn(`Cannot commit segment: session not found or not connected for stream ${streamSid}`);
      return;
    }

    let totalAudioBytes = 0;

    // Flush any remaining audio buffer
    if (session.audioBuffer && session.audioBuffer.length > 0) {
      const combined = Buffer.concat(session.audioBuffer);
      const bufferSizeBytes = combined.length;
      totalAudioBytes += bufferSizeBytes;
      session.audioBuffer = [];

      if (bufferSizeBytes > 0) {
        const audioBase64 = combined.toString('base64');
        const audioMessage = {
          type: 'input_audio_buffer.append',
          audio: audioBase64,
        };
        // Removed verbose audio quality logging
        
        if (session.ws.readyState === session.ws.OPEN) {
          session.ws.send(JSON.stringify(audioMessage));
        } else {
          this.logger.error(`WebSocket not open during flush for stream ${streamSid}`);
          session.isConnected = false;
          return;
        }
      }
    }

    // Commit the audio buffer
    const commitMessage = {
      type: 'input_audio_buffer.commit',
    };

    if (session.ws.readyState === session.ws.OPEN) {
      session.ws.send(JSON.stringify(commitMessage));
      // Removed verbose commit logging
    } else {
      this.logger.error(`WebSocket not open during commit for stream ${streamSid}`);
      session.isConnected = false;
    }
  }

  async requestResponse(
    streamSid: string,
    options?: { style?: 'brief' | 'detailed' },
  ): Promise<void> {
    const session = this.sessions.get(streamSid);
    if (!session || !session.isConnected) {
      return;
    }

    const responseMessage = {
      type: 'response.create',
      response: {
        modalities: ['text', 'audio'],
        instructions:
          options?.style === 'detailed'
            ? 'Provide a detailed response.'
            : 'Keep your response brief and to the point. Maximum 2 sentences.',
      },
    };

    if (session.ws.readyState === session.ws.OPEN) {
      session.ws.send(JSON.stringify(responseMessage));
      this.logger.debug(`Requested response for stream ${streamSid}`);
    } else {
      this.logger.error(`WebSocket not open during response request for stream ${streamSid}`);
      session.isConnected = false;
    }
  }

  async cancelResponse(streamSid: string): Promise<void> {
    const session = this.sessions.get(streamSid);
    if (!session || !session.isConnected) {
      return;
    }

    const cancelMessage = {
      type: 'response.cancel',
    };

    if (session.ws.readyState === session.ws.OPEN) {
      session.ws.send(JSON.stringify(cancelMessage));
      this.logger.debug(`Cancelled response for stream ${streamSid}`);
    } else {
      this.logger.error(`WebSocket not open during cancellation for stream ${streamSid}`);
      session.isConnected = false;
    }
  }

  async close(streamSid: string): Promise<void> {
    const session = this.sessions.get(streamSid);
    if (!session) {
      return;
    }

    if (session.ws.readyState === WebSocket.OPEN) {
      session.ws.close();
    }

    this.sessions.delete(streamSid);
    this.logger.log(`Closed OpenAI session for stream ${streamSid}`);
  }

  private async handleRealtimeMessage(
    streamSid: string,
    message: any,
  ): Promise<void> {
    const session = this.sessions.get(streamSid);
    if (!session) {
      return;
    }

    // Removed verbose OpenAI message logging

    switch (message.type) {
      case 'session.created':
      case 'session.updated':
        // Removed verbose session logging
        break;

      case 'input_audio_buffer.speech_started':
      case 'input_audio_buffer.speech_stopped':
        // Removed verbose speech buffer logging
        break;

      case 'conversation.item.input_audio_transcription.completed':
        const transcript = message.transcript;
        
        // Check for empty or missing transcript
        if (!transcript || transcript.trim() === '') {
          this.logger.error(`🎤 EMPTY TRANSCRIPT for stream ${streamSid}! Duration: ${message.usage?.seconds}s. This will cause AI to respond with random context.`);
          this.logger.warn(`🎤 Empty transcript details: ${JSON.stringify(message, null, 2)}`);
        } else {
          this.logger.log(`🎤 ${new Date().toISOString().slice(11, 23)} USER: "${transcript}"`);
        }

        // Store final transcript
        await this.redis.set(
          `call:${session.callSid}:stt:last_final`,
          transcript || '',
          7200,
        );

        // Publish event
        await this.redis.publish(
          `call:${session.callSid}:events`,
          JSON.stringify({
            type: 'final',
            text: transcript || '',
            timestamp: new Date().toISOString(),
          }),
        );

        session.events.emit('final', transcript || '');
        break;

      case 'conversation.item.input_audio_transcription.delta':
        // Removed verbose partial transcript logging
        break;

      case 'conversation.item.input_audio_transcription.failed':
        this.logger.error(
          `Transcription failed for stream ${streamSid}: ${message.error}`,
        );
        break;

      case 'response.audio.delta':
        // Handle TTS audio chunks (g711_ulaw format, ready for Twilio)
        if (message.delta) {
          const muLawBuffer = Buffer.from(message.delta, 'base64');

          session.events.emit('tts_chunk', muLawBuffer);

          // Handle through TtsPlayerService (no conversion needed)
          await this.handleTtsChunk(session.callSid, streamSid, muLawBuffer);
          
          // Removed verbose TTS chunk logging
        }
        break;

      case 'response.audio.done':
      case 'response.audio_transcript.delta':
        // Removed verbose response logging
        break;

      case 'response.audio_transcript.done':
        // Handle complete text response
        this.logger.log(`🤖 ${new Date().toISOString().slice(11, 23)} AI: "${message.transcript}"`);
        break;

      case 'error':
        this.logger.error(`⚠️ ${new Date().toISOString().slice(11, 23)} OpenAI Error: ${JSON.stringify(message.error)}`);
        break;

      case 'response.output_item.added':
      case 'response.done':
      case 'conversation.item.created':
      case 'input_audio_buffer.committed':
        // Removed verbose response/conversation logging
        break;
      
      default:
        // Removed verbose unhandled message logging
    }
  }

  private async handleTtsChunk(
    callSid: string,
    streamSid: string,
    muLawBuffer: Buffer,
  ): Promise<void> {
    // Audio is already in g711_ulaw format, just base64 encode for Redis queue
    const muLawBase64 = muLawBuffer.toString('base64');

    // Add to TTS queue with backpressure management
    const queueKey = `call:${callSid}:tts:q`;
    const queueLength = await this.redis.llen(queueKey);

    // Cap at 40 frames (~800ms)
    if (queueLength < 40) {
      await this.redis.rpush(queueKey, muLawBase64);
    } else {
      // Drop oldest frames if queue is too long
      await this.redis.lpop(queueKey);
      await this.redis.rpush(queueKey, muLawBase64);
      this.logger.warn(
        `TTS queue overflow for call ${callSid}, dropping oldest frame`,
      );
    }

    // Mark first chunk
    const flags = await this.redis.getJson<any>(`call:${callSid}:flags`);
    if (flags && !flags.playing) {
      flags.playing = true;
      await this.redis.setJson(`call:${callSid}:flags`, flags, 7200);

      await this.redis.publish(
        `call:${callSid}:events`,
        JSON.stringify({
          type: 'tts_first_chunk',
          timestamp: new Date().toISOString(),
        }),
      );
    }
  }

  // Event handler registration
  onPartial(
    streamSid: string,
    callback: (text: string, confidence?: number) => void,
  ): void {
    const session = this.sessions.get(streamSid);
    if (session) {
      session.events.on('partial', callback);
    }
  }

  onFinal(streamSid: string, callback: (text: string) => void): void {
    const session = this.sessions.get(streamSid);
    if (session) {
      session.events.on('final', callback);
    }
  }

  onTtsChunk(streamSid: string, callback: (pcm16: Int16Array) => void): void {
    const session = this.sessions.get(streamSid);
    if (session) {
      session.events.on('tts_chunk', callback);
    }
  }
}
