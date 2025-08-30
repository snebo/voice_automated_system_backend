/* eslint-disable @typescript-eslint/require-await */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter } from 'events';
import * as WebSocket from 'ws';
// Removed resampling import - keeping audio at native 8kHz
import { ColdStartService } from './cold-start.service';
import { RedisService } from './redis.service';
import { IvrOrchestratorService } from './services/ivr-orchestrator.service';
import { VoiceService } from './voice.service';

interface RealtimeSession {
  ws: WebSocket;
  callSid: string;
  currentStreamSid: string;
  events: EventEmitter;
  isConnected: boolean;
  audioBuffer: Buffer[];
  streamAudioBuffers: Map<string, Buffer[]>; // Per-stream audio buffers
  responseInProgress: boolean; // Track if OpenAI is generating a response
  responseId?: string; // Track the current response ID
}

@Injectable()
export class RealtimeClientService {
  private readonly logger = new Logger(RealtimeClientService.name);
  private sessions = new Map<string, RealtimeSession>(); // Keyed by callSid
  private streamToCall = new Map<string, string>(); // Maps streamSid -> callSid
  private conversionQueue: Promise<Buffer> = Promise.resolve(Buffer.alloc(0)); // Serialize conversions
  private shouldFlushQueue = false; // Flag to flush conversion queue on barge-in

  constructor(
    private readonly configService: ConfigService,
    private readonly redis: RedisService,
    private readonly ivrOrchestrator: IvrOrchestratorService,
    private readonly coldStartService: ColdStartService,
    private readonly voiceService: VoiceService,
  ) {}

  async start(
    callSid: string,
    streamSid: string,
    hospital?: string,
    goal?: { target: string; synonyms?: string[] },
  ): Promise<void> {
    // Check if we already have a session for this call
    const existingSession = this.sessions.get(callSid);
    if (existingSession) {
      // Reassociate with new stream
      this.logger.log(
        `Reassociating existing session for call ${callSid} with new stream ${streamSid}`,
      );
      existingSession.currentStreamSid = streamSid;
      existingSession.streamAudioBuffers.set(streamSid, []);
      this.streamToCall.set(streamSid, callSid);
      return;
    }

    const apiKey = this.configService.get('OPENAI_API_KEY');
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY is not configured');
    }

    // Validate API key format
    if (!apiKey.startsWith('sk-')) {
      this.logger.error(
        `Invalid OpenAI API key format - should start with 'sk-'`,
      );
      throw new Error('Invalid OpenAI API key format');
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
    this.logger.log(`Connecting to OpenAI Realtime: ${wsUrl}`);
    this.logger.debug(
      `Using API key: ${apiKey ? `${apiKey.substring(0, 10)}...` : 'MISSING'}`,
    );

    const ws = new WebSocket(wsUrl, {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'OpenAI-Beta': 'realtime=v1',
      },
      handshakeTimeout: 30000, // 30 second timeout
    });

    this.logger.log(
      `WebSocket created, readyState: ${ws.readyState} (CONNECTING=0, OPEN=1, CLOSING=2, CLOSED=3)`,
    );

    // Add immediate state monitoring
    const stateMonitor = setInterval(() => {
      if (session?.isConnected) {
        clearInterval(stateMonitor);
        return;
      }
      this.logger.debug(
        `WebSocket state check - readyState: ${ws.readyState}, connected: ${session?.isConnected || false}`,
      );
    }, 2000);

    const events = new EventEmitter();
    const session: RealtimeSession = {
      ws,
      callSid,
      currentStreamSid: streamSid,
      events,
      isConnected: false,
      audioBuffer: [],
      streamAudioBuffers: new Map([[streamSid, []]]),
      responseInProgress: false,
      responseId: undefined,
    };

    this.sessions.set(callSid, session);
    this.streamToCall.set(streamSid, callSid);

    this.logger.log(
      `Created session mapping: stream ${streamSid} -> call ${callSid}`,
    );

    // Set up connection timeout
    this.logger.debug(`Setting up 30s connection timeout for call ${callSid}`);
    const connectionTimeout = setTimeout(() => {
      if (!session.isConnected) {
        this.logger.error(
          `OpenAI WebSocket connection timeout after 30s for call ${callSid}`,
        );
        this.logger.error(
          `Final WebSocket state: ${ws.readyState}, URL: ${wsUrl}`,
        );
        clearInterval(stateMonitor);
        ws.terminate();
        this.sessions.delete(callSid);
        this.streamToCall.delete(streamSid);
      }
    }, 30000);

    // Set up WebSocket event handlers
    ws.on('open', () => {
      clearTimeout(connectionTimeout);
      clearInterval(stateMonitor);
      this.logger.log(
        `🟢 OpenAI WebSocket successfully connected for call ${callSid} (stream ${streamSid})`,
      );
      session.isConnected = true;

      // Process any buffered audio now that we're connected
      this.processBufferedAudio(callSid, streamSid);

      // Send session configuration with concise, effective instructions
      const greetingInstruction = hospital
        ? `Start by saying "Hello, am I speaking with ${hospital}?"`
        : `Start by saying "Hello"`;

      // Build goal-aware instructions
      let primaryGoal = 'find the right person who handles physician staffing and get their contact details';
      let departmentFocus = 'physician recruitment/medical staffing departments';
      let openingScript = 'Hi, this is Stephanie with adorable medical staffing agency. I\'m looking to connect with whoever manages physician recruitment. Could you help me reach the right person?';
      
      if (goal) {
        const synonymList = (goal.synonyms && goal.synonyms.length > 0) 
          ? ` (also known as: ${goal.synonyms.join(', ')})` 
          : '';
        
        // Customize based on the goal
        if (goal.target.toLowerCase() === 'operator' || (goal.synonyms && goal.synonyms.some(s => s.toLowerCase() === 'operator'))) {
          primaryGoal = 'reach a human operator or representative';
          departmentFocus = 'a live person who can assist';
          openingScript = 'Hi, this is Stephanie with adorable medical staffing agency. I need to speak with someone who can help me. Could you connect me with an operator or representative?';
        } else if (goal.target.toLowerCase().includes('billing') || goal.target.toLowerCase().includes('account')) {
          primaryGoal = `reach the ${goal.target} department${synonymList}`;
          departmentFocus = `${goal.target}${synonymList}`;
          openingScript = `Hi, this is Stephanie with adorable medical staffing agency. I need to speak with someone in ${goal.target}. Could you help me reach that department?`;
        } else {
          primaryGoal = `reach the ${goal.target} department${synonymList}`;
          departmentFocus = `${goal.target}${synonymList}`;
          openingScript = `Hi, this is Stephanie with adorable medical staffing agency. I'm looking to connect with ${goal.target}. Could you help me reach the right person?`;
        }
      }

      const sessionConfig = {
        type: 'session.update',
        session: {
          modalities: ['text', 'audio'],
          instructions: `${greetingInstruction}

You are Stephanie, a professional staffing coordinator calling to connect with ${departmentFocus}. Your goal: ${primaryGoal}.

Key behaviors:
- Be warm but concise (1-2 sentences per response)  
- If you don't understand what someone said, ask them politely to repeat: "I'm sorry, could you repeat that?"
- ONLY say single words like "operator" if you hear clear automated menus ("press 1", "say operator", etc.)
- When talking to humans, always have normal conversations
- Ask receptionists for the contact person's name, title, extension, and email before transfers
- Confirm details by repeating back names and numbers
- End the call politely if: the person clearly can't help with ${goal ? goal.target : 'physician recruitment'}, or goodbyes are exchanged, or you're told they don't need staffing services
- To end calls, say "Thank you for your time. Have a great day!" then remain silent

Opening script: "${openingScript}"

Keep responses natural and conversational.`,
          voice: 'marin', // Natural conversational voice
          input_audio_format: 'g711_ulaw', // Native Twilio format at 8kHz
          output_audio_format: 'g711_ulaw', // Direct μ-law output for minimal latency
          input_audio_transcription: {
            model: 'whisper-1',
          },
          turn_detection: null, // We handle VAD locally
          temperature: 0.8,
          max_response_output_tokens: 4096,
        },
      };

      this.logger.log(
        `🔧 SENDING SESSION CONFIG: ${JSON.stringify(sessionConfig, null, 2)}`,
      );
      ws.send(JSON.stringify(sessionConfig));
      this.logger.debug(`Sent session config for stream ${streamSid}`);

      // Request initial greeting response with longer delay for audio pipeline setup
      setTimeout(() => {
        if (
          session.ws.readyState === session.ws.OPEN &&
          !session.responseInProgress
        ) {
          session.responseInProgress = true;
          const greetingRequest = {
            type: 'response.create',
            response: {
              modalities: ['text', 'audio'],
              // Don't override session instructions, just trigger response
            },
          };
          session.ws.send(JSON.stringify(greetingRequest));
          this.logger.log(`Requested initial greeting for stream ${streamSid}`);
        }
      }, 100); // Very quick greeting after connection
    });

    ws.on('message', async (data: WebSocket.Data) => {
      try {
        const message = JSON.parse(data.toString());
        await this.handleRealtimeMessage(callSid, message);
      } catch (error) {
        this.logger.error(`Error parsing OpenAI message: ${error}`);
      }
    });

    ws.on('error', (error) => {
      clearTimeout(connectionTimeout);
      clearInterval(stateMonitor);
      this.logger.error(
        `🔴 OpenAI WebSocket error for call ${callSid} (stream ${streamSid}): ${error.message}`,
      );
      this.logger.error(`WebSocket error stack: ${error.stack}`);
      this.logger.error(`WebSocket readyState at error: ${ws.readyState}`);

      // Check if this is a connection error vs runtime error
      if (!session.isConnected) {
        this.logger.error(
          `Connection failed during handshake for call ${callSid}`,
        );
        this.sessions.delete(callSid);
        this.streamToCall.delete(streamSid);
      } else {
        session.isConnected = false;
      }
    });

    ws.on('close', (code, reason) => {
      clearTimeout(connectionTimeout);
      clearInterval(stateMonitor);
      this.logger.log(
        `🔴 OpenAI WebSocket closed for call ${callSid} (stream ${streamSid}), code: ${code}, reason: ${reason || 'no reason provided'}`,
      );
      session.isConnected = false;
      this.sessions.delete(callSid); // FIX: Use callSid instead of streamSid
    });
  }

  async appendAudio(streamSid: string, muLawBuffer: Buffer): Promise<void> {
    const callSid = this.streamToCall.get(streamSid);
    if (!callSid) {
      this.logger.warn(
        `No call mapping found for stream ${streamSid}. Available mappings: ${Array.from(this.streamToCall.keys()).join(', ')}`,
      );
      return;
    }
    const session = this.sessions.get(callSid);
    if (!session) {
      this.logger.warn(
        `No session found for call ${callSid} (stream ${streamSid})`,
      );
      return;
    }
    if (!session.isConnected) {
      this.logger.debug(
        `Session not yet connected for call ${callSid} (stream ${streamSid}), buffering audio`,
      );
      // Buffer audio until connection is ready
      const streamBuffer = session.streamAudioBuffers.get(streamSid) || [];
      streamBuffer.push(muLawBuffer);
      session.streamAudioBuffers.set(streamSid, streamBuffer);
      return;
    }

    if (!muLawBuffer || muLawBuffer.length === 0) {
      this.logger.warn(`Empty audio buffer received for stream ${streamSid}`);
      return;
    }

    // For g711_ulaw, send raw μ-law data directly to OpenAI
    // 200ms at 8kHz = 1600 bytes of μ-law data (increased for better transcription)
    const bytesPerChunk = 1600; // 200ms at 8kHz (better for speech recognition)

    // Add to the current stream's buffer
    const streamBuffer = session.streamAudioBuffers.get(streamSid) || [];
    streamBuffer.push(muLawBuffer);
    session.streamAudioBuffers.set(streamSid, streamBuffer);

    // Also update the main audio buffer if this is the current stream
    if (streamSid === session.currentStreamSid) {
      session.audioBuffer = session.audioBuffer || [];
      session.audioBuffer.push(muLawBuffer);
    } else {
      // Different stream, don't process audio
      return;
    }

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
        this.logger.error(
          `WebSocket not open for stream ${streamSid}, readyState: ${session.ws.readyState}`,
        );
        session.isConnected = false;
      }
    }
  }

  async commitSegment(streamSid: string): Promise<void> {
    const callSid = this.streamToCall.get(streamSid);
    if (!callSid) {
      this.logger.warn(
        `No call mapping found for stream ${streamSid} in commitSegment`,
      );
      return;
    }
    const session = this.sessions.get(callSid);
    if (!session || !session.isConnected) {
      this.logger.warn(
        `Cannot commit segment: session not found or not connected for call ${callSid} (stream ${streamSid})`,
      );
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
          this.logger.error(
            `WebSocket not open during flush for stream ${streamSid}`,
          );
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
      this.logger.error(
        `WebSocket not open during commit for stream ${streamSid}`,
      );
      session.isConnected = false;
    }
  }

  async requestResponse(
    streamSid: string,
    options?: { style?: 'brief' | 'detailed' },
  ): Promise<void> {
    const callSid = this.streamToCall.get(streamSid);
    if (!callSid) {
      return;
    }
    const session = this.sessions.get(callSid);
    if (!session || !session.isConnected) {
      return;
    }

    // Check if response is already in progress
    if (session.responseInProgress) {
      this.logger.warn(
        `Response already in progress for call ${callSid}, skipping request`,
      );
      return;
    }

    session.responseInProgress = true;

    const responseMessage = {
      type: 'response.create',
      response: {
        modalities: ['text', 'audio'],
        // Don't override session instructions - let the persona continue
      },
    };

    if (session.ws.readyState === session.ws.OPEN) {
      session.ws.send(JSON.stringify(responseMessage));
      this.logger.debug(`Requested response for stream ${streamSid}`);
    } else {
      this.logger.error(
        `WebSocket not open during response request for stream ${streamSid}`,
      );
      session.isConnected = false;
      session.responseInProgress = false; // Reset on error
    }
  }

  async cancelResponse(streamSid: string): Promise<void> {
    const callSid = this.streamToCall.get(streamSid);
    if (!callSid) {
      return;
    }
    const session = this.sessions.get(callSid);
    if (!session || !session.isConnected) {
      return;
    }

    // No queue to flush - direct μ-law processing

    const cancelMessage = {
      type: 'response.cancel',
    };

    if (session.ws.readyState === session.ws.OPEN) {
      session.ws.send(JSON.stringify(cancelMessage));
      this.logger.debug(`Cancelled response for stream ${streamSid}`);
    } else {
      this.logger.error(
        `WebSocket not open during cancellation for stream ${streamSid}`,
      );
      session.isConnected = false;
    }
  }

  async switchStream(
    callSid: string,
    oldStreamSid: string,
    newStreamSid: string,
  ): Promise<void> {
    const session = this.sessions.get(callSid);
    if (!session) {
      this.logger.warn(
        `No session found for call ${callSid} during stream switch`,
      );
      return;
    }

    this.logger.log(
      `Switching stream for call ${callSid}: ${oldStreamSid} -> ${newStreamSid}`,
    );

    // Update the current stream
    session.currentStreamSid = newStreamSid;

    // Initialize buffer for new stream
    session.streamAudioBuffers.set(newStreamSid, []);

    // Update stream mapping
    this.streamToCall.delete(oldStreamSid);
    this.streamToCall.set(newStreamSid, callSid);

    // Clean up old stream's buffer after a delay (in case of late packets)
    setTimeout(() => {
      session.streamAudioBuffers.delete(oldStreamSid);
    }, 5000);
  }

  private processBufferedAudio(callSid: string, streamSid: string): void {
    const session = this.sessions.get(callSid);
    if (!session || !session.isConnected) {
      return;
    }

    const bufferedAudio = session.streamAudioBuffers.get(streamSid) || [];
    if (bufferedAudio.length > 0) {
      this.logger.log(
        `Processing ${bufferedAudio.length} buffered audio chunks for call ${callSid} (stream ${streamSid})`,
      );

      // Move buffered audio to main buffer for processing
      session.audioBuffer.push(...bufferedAudio);

      // Clear the stream buffer
      session.streamAudioBuffers.set(streamSid, []);

      // Process the buffered audio immediately
      this.processPendingAudio(session);
    }
  }

  private processPendingAudio(session: RealtimeSession): void {
    if (session.audioBuffer.length === 0) {
      return;
    }

    // Use the same chunking logic as the regular appendAudio
    const bytesPerChunk = 1600; // 200ms at 8kHz
    const totalBytes = session.audioBuffer.reduce(
      (sum, buf) => sum + buf.length,
      0,
    );

    if (totalBytes >= bytesPerChunk) {
      const combined = Buffer.concat(session.audioBuffer);
      session.audioBuffer = [];

      const audioBase64 = combined.toString('base64');
      const audioMessage = {
        type: 'input_audio_buffer.append',
        audio: audioBase64,
      };

      if (session.ws.readyState === session.ws.OPEN) {
        session.ws.send(JSON.stringify(audioMessage));
        this.logger.debug(
          `Sent ${combined.length} bytes of buffered audio to OpenAI`,
        );
      }
    }
  }

  async close(streamSid: string): Promise<void> {
    const callSid = this.streamToCall.get(streamSid);
    if (!callSid) {
      return;
    }

    const session = this.sessions.get(callSid);
    if (!session) {
      return;
    }

    // Only close if this is the final stream for the call
    if (session.ws.readyState === WebSocket.OPEN) {
      session.ws.close();
    }

    // Clean up all mappings
    this.sessions.delete(callSid);
    for (const [sid, cid] of this.streamToCall.entries()) {
      if (cid === callSid) {
        this.streamToCall.delete(sid);
      }
    }

    this.logger.log(`Closed OpenAI session for call ${callSid}`);
  }

  private async handleRealtimeMessage(
    callSid: string,
    message: any,
  ): Promise<void> {
    const session = this.sessions.get(callSid);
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
          this.logger.warn(
            `🎤 EMPTY TRANSCRIPT for call ${callSid}! Duration: ${message.usage?.seconds}s. Skipping response to prevent random context.`,
          );
          // Skip processing empty transcripts to prevent "operator" responses
          break;
        } else {
          this.logger.log(
            `🎤 ${new Date().toISOString().slice(11, 23)} USER: "${transcript}"`,
          );
        }

        // Store final transcript
        await this.redis.set(
          `call:${session.callSid}:stt:last_final`,
          transcript || '',
          7200,
        );

        // Always forward transcripts to IVR orchestrator for detection/processing
        if (transcript) {
          // Get call ID from database
          const prisma = this.coldStartService.getPrismaClient();
          const call = await prisma.call.findUnique({
            where: { twilioCallSid: session.callSid },
            select: { id: true },
          });

          if (call) {
            await this.ivrOrchestrator.handleAsrFinal(
              session.callSid,
              call.id,
              transcript,
            );
          }
        }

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
        // Always forward partial transcripts to IVR for detection/processing
        const partialTranscript = message.delta;
        if (partialTranscript) {
          // Get call ID from database
          const prisma = this.coldStartService.getPrismaClient();
          const call = await prisma.call.findUnique({
            where: { twilioCallSid: session.callSid },
            select: { id: true },
          });

          if (call) {
            await this.ivrOrchestrator.handleAsrPartial(
              session.callSid,
              call.id,
              partialTranscript,
            );
          }
        }
        break;

      case 'conversation.item.input_audio_transcription.failed':
        this.logger.error(
          `Transcription failed for call ${callSid}: ${message.error}`,
        );
        break;

      case 'response.audio.delta':
        // Handle TTS audio chunks (direct g711_ulaw format, ready for Twilio)
        if (message.delta) {
          // Check if we're in IVR mode - if so, suppress OpenAI responses
          const ivrModeTts = await this.redis.get(
            `call:${session.callSid}:ivr:mode`,
          );
          if (ivrModeTts === 'on') {
            // Suppress OpenAI TTS during IVR mode
            break;
          }

          const muLawBuffer = Buffer.from(message.delta, 'base64');

          session.events.emit('tts_chunk', muLawBuffer);

          // Handle through TtsPlayerService (no conversion needed)
          await this.handleTtsChunk(
            session.callSid,
            session.currentStreamSid,
            muLawBuffer,
          );

          // Removed verbose TTS chunk logging
        }
        break;

      case 'response.audio.done':
      case 'response.audio_transcript.delta':
        // Removed verbose response logging
        break;

      case 'response.audio_transcript.done':
        // Handle complete text response
        const aiTranscript = message.transcript;
        this.logger.log(
          `🤖 ${new Date().toISOString().slice(11, 23)} AI: "${aiTranscript}"`,
        );
        
        // Check if AI is ending the call
        if (aiTranscript && this.shouldEndCall(aiTranscript)) {
          this.logger.log(`🔚 AI ending call ${callSid}: "${aiTranscript}"`);
          // Delay hangup slightly to let the message finish playing
          setTimeout(async () => {
            await this.voiceService.hangupCall(session.callSid);
          }, 2000);
        }
        break;

      case 'error':
        this.logger.error(
          `⚠️ ${new Date().toISOString().slice(11, 23)} OpenAI Error: ${JSON.stringify(message.error)}`,
        );

        // Reset response state on error (especially for "conversation_already_has_active_response")
        if (
          session &&
          message.error?.code === 'conversation_already_has_active_response'
        ) {
          this.logger.warn(
            `Resetting response state due to concurrent response error for call ${callSid}`,
          );
          session.responseInProgress = false;
          session.responseId = undefined;
        }
        break;

      case 'response.output_item.added':
        // Track response ID for state management
        if (message.response_id && session) {
          session.responseId = message.response_id;
        }
        break;

      case 'response.done':
        // Reset response state when response completes
        if (session) {
          session.responseInProgress = false;
          session.responseId = undefined;
          this.logger.debug(`Response completed for call ${callSid}`);
        }
        break;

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
    const callSid = this.streamToCall.get(streamSid);
    if (!callSid) return;
    const session = this.sessions.get(callSid);
    if (session) {
      session.events.on('partial', callback);
    }
  }

  onFinal(streamSid: string, callback: (text: string) => void): void {
    const callSid = this.streamToCall.get(streamSid);
    if (!callSid) return;
    const session = this.sessions.get(callSid);
    if (session) {
      session.events.on('final', callback);
    }
  }

  onTtsChunk(streamSid: string, callback: (pcm16: Int16Array) => void): void {
    const callSid = this.streamToCall.get(streamSid);
    if (!callSid) return;
    const session = this.sessions.get(callSid);
    if (session) {
      session.events.on('tts_chunk', callback);
    }
  }

  private shouldEndCall(transcript: string): boolean {
    const endingPhrases = [
      'thank you for your time',
      'have a great day',
      'thanks for your help',
      'we don\'t need',
      'not interested',
      'goodbye',
      'have a nice day',
      'take care'
    ];
    
    const lowerTranscript = transcript.toLowerCase();
    return endingPhrases.some(phrase => lowerTranscript.includes(phrase));
  }

  private async convertPcm16ToMuLaw(pcm16Buffer: Buffer): Promise<Buffer> {
    try {
      // PCM16 from OpenAI is 24kHz, 16-bit, mono
      // Need to downsample to 8kHz and convert to μ-law

      const { spawn } = await import('child_process');

      return new Promise((resolve, reject) => {
        const ffmpeg = spawn('ffmpeg', [
          '-f', 's16le',           // Input format: signed 16-bit little-endian
          '-ar', '24000',          // Input sample rate: 24kHz
          '-ac', '1',              // Input channels: mono
          '-i', 'pipe:0',          // Input from stdin
          '-af', 'aresample=8000:filter_size=256:cutoff=0.9', // High quality resampling
          '-f', 'mulaw',           // Output format: μ-law
          '-ar', '8000',           // Output sample rate: 8kHz
          '-ac', '1',              // Output channels: mono
          '-loglevel', 'error',    // Reduce logging overhead
          '-hide_banner',          // Hide banner for performance
          'pipe:1',                // Output to stdout
        ]);

        const chunks: Buffer[] = [];

        ffmpeg.stdout.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });

        ffmpeg.on('close', (code) => {
          if (code === 0) {
            resolve(Buffer.concat(chunks));
          } else {
            reject(new Error(`ffmpeg exited with code ${code}`));
          }
        });

        ffmpeg.on('error', (error) => {
          reject(error);
        });

        // Write PCM16 data to ffmpeg
        ffmpeg.stdin.write(pcm16Buffer);
        ffmpeg.stdin.end();
      });
    } catch (error) {
      this.logger.error(`Error converting PCM16 to μ-law: ${error.message}`);
      // Fallback: return original buffer (will cause audio issues but won't crash)
      return pcm16Buffer;
    }
  }
}
