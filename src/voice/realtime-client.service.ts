/* eslint-disable @typescript-eslint/require-await */
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CallStatus, SpeakerRole } from '@prisma/client';
import { EventEmitter } from 'events';
import * as WebSocket from 'ws';
// Removed resampling import - keeping audio at native 8kHz
import { isOpen } from 'src/common/helpers/websocket';
import { ColdStartService } from './cold-start.service';
import { RedisService } from './redis.service';
import { CallStatusService } from './services/call-status.service';
import { IvrOrchestratorService } from './services/ivr-orchestrator.service';
import { TranscriptService } from './services/transcript.service';
import { VoiceService } from './voice.service';

type ResponseState = 'idle' | 'requesting' | 'streaming' | 'done' | 'cancelled';

interface RealtimeSession {
  ws: WebSocket;
  callSid: string;
  currentStreamSid: string;
  events: EventEmitter;
  isConnected: boolean;
  audioBuffer: Buffer[];
  streamAudioBuffers: Map<string, Buffer[]>; // Per-stream audio buffers
  // Enhanced response tracking with turn controller
  responseState: ResponseState; // State machine for response lifecycle
  currentTurnId: number; // Monotonic turn counter
  activeResponseId?: string; // Currently active response ID
  responseIdToTurnId: Map<string, number>; // Maps response IDs to turn IDs
  lastResponseTimestamp?: number; // For timeout detection
  suppressNextResponse?: boolean; // Flag to skip next response after barge-in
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
    private readonly transcriptService: TranscriptService,
    private readonly callStatusService: CallStatusService,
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
      this.logger.debug(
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

    this.logger.debug(`🔧 Using OpenAI model: ${model}`);

    this.logger.log(
      `Starting OpenAI Realtime session for call ${callSid}, stream ${streamSid}`,
    );

    // Create WebSocket connection to OpenAI with model parameter
    const wsUrl = `wss://api.openai.com/v1/realtime?model=${model}`;
    this.logger.debug(`Connecting to OpenAI Realtime: ${wsUrl}`);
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

    this.logger.debug(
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
      // Initialize enhanced response tracking
      responseState: 'idle',
      currentTurnId: 0,
      activeResponseId: undefined,
      responseIdToTurnId: new Map(),
      lastResponseTimestamp: undefined,
      suppressNextResponse: false,
    };

    this.sessions.set(callSid, session);
    this.streamToCall.set(streamSid, callSid);

    this.logger.debug(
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
      this.logger.log(`🟢 OpenAI WebSocket connected for call ${callSid}`);
      session.isConnected = true;

      // Process any buffered audio now that we're connected
      this.processBufferedAudio(callSid, streamSid);

      // Defaults
      let primaryGoal =
        'connect with the person responsible for physician staffing and get their contact details';
      let departmentFocus = 'physician recruitment or medical staffing';
      let openingScript = `Hi! Good morning/afternoon. This is Stephanie calling from Adorable Medical Staffing. How are you doing today? I'm hoping to connect with whoever manages physician recruitment at your facility. Would you be able to help me with that?`;

      // Customize if a goal is provided
      if (goal?.target) {
        const target = goal.target.toLowerCase();
        const synonyms = goal.synonyms?.map((s) => s.toLowerCase()) || [];
        const synonymList =
          goal.synonyms && goal.synonyms.length > 0
            ? ` (also known as: ${goal.synonyms.join(', ')})`
            : '';

        if (target === 'operator' || synonyms.includes('operator')) {
          primaryGoal = 'reach a human operator or representative';
          departmentFocus = 'a live person who can assist';
          openingScript = `Hi, this is Stephanie from Adorable Medical Staffing. I need to speak with someone who can help me. Could you connect me with an operator or representative?`;
        } else if (target.includes('billing') || target.includes('account')) {
          primaryGoal = `reach the ${goal.target} department${synonymList}`;
          departmentFocus = `${goal.target}${synonymList}`;
          openingScript = `Hi! Good morning/afternoon. This is Stephanie calling from Adorable Medical Staffing. How are you doing today? I'm hoping to speak with someone in your ${goal.target} department. Would you be able to help me with that?`;
        } else {
          primaryGoal = `reach the ${goal.target} department${synonymList}`;
          departmentFocus = `${goal.target}${synonymList}`;
          openingScript = `Hi! Good morning/afternoon. This is Stephanie calling from Adorable Medical Staffing. How are you doing today? I'm hoping to connect with your ${goal.target}. Would you be able to help me with that?`;
        }
      }

      // Build session configuration
      const sessionConfig = {
        type: 'session.update',
        session: {
          modalities: ['text', 'audio'],
          instructions: `${goal ? '' : 'Wait silently for the other party to speak first. Do not initiate the conversation.'}

You are Stephanie, a friendly staffing coordinator ${goal ? 'calling' : 'answering calls'} on behalf of Adorable Medical Staffing. Your goal is to ${goal ? 'connect with' : 'assist callers who want to reach'} ${departmentFocus}.
Primary goal: ${primaryGoal}.

CONVERSATION APPROACH:
- Start with a warm, professional greeting and briefly build rapport
- After confirming you've reached the right place, introduce yourself and your purpose
- Be conversational and friendly, not robotic or overly direct
- If someone says goodbye or tries to end the call, respect it and end gracefully

Key behaviors:
- Be professional but warm and conversational
- Give people time to respond - don't rush or interrupt
- If you can't understand what someone said clearly, politely ask: "I'm sorry, I didn't catch that. Could you repeat it for me?"
- If someone seems confused or asks for clarification, explain your request more clearly
- Only say single words like "operator" if you clearly hear an automated menu (e.g. "press 1", "say operator")  
- With humans, always converse naturally and be patient
- When speaking with a receptionist, gather the contact person's name, title, extension, and email before transfers  
- Confirm details by repeating back names and numbers
- IMPORTANT: Call the contact_extracted function when you get ANY contact info that can help reach your target (including receptionists who can transfer you)
- Examples of when to call contact_extracted:
  * "Charles at extension 342" → Call function with name="Charles", title="receptionist", extension="342"
  * "Derek in engineering" → Call function with name="Derek", department="engineering"
  * "Line 342 for the receptionist" → Call function with title="receptionist", extension="342"
- Be persistent and patient - your goal is to reach the ${goal?.target || 'decision maker'}
- Even intermediate contacts (receptionists, assistants) should be extracted if they can help you reach your target
- Don't end the call for ambiguous responses like "okay", "sure", "so okay" - these often mean they're thinking or considering
- Only end the call if: 1) You get explicit goodbye/ending phrases OR 2) You successfully extract target contact info OR 3) Explicitly told the target person is permanently unavailable
- If someone says they "can't help", ask: "Could you direct me to someone who might be able to help with ${goal?.target || 'this'}?"
- If someone seems hesitant or says "okay" without clear direction, clarify: "Would you be able to connect me with [target] or provide their contact information?"  

HOLD HANDLING:
- ONLY if you hear explicit hold phrases like "please hold", "one moment please", "let me transfer you", "I'll put you on hold", respond with "Okay, I'll hold. Thank you." then enter HOLD MODE
- DO NOT interpret "bye", "goodbye", or ending phrases as hold requests
- In HOLD MODE: stay completely silent, even during long silences or music  
- Exit HOLD MODE when a human resumes conversation (e.g. "Hello", "Are you there?", "Thank you for holding")  
- When resuming, respond naturally: "Yes, I'm here" or "Thank you for holding"  

${goal ? `Start the conversation immediately with: "${openingScript}"` : `When the other party speaks, respond with: "${openingScript}"`}

IMPORTANT CONVERSATION RULES:
- NEVER respond to or interpret your own previous responses
- Only respond to what the HUMAN says, ignore all AI/ASSISTANT messages  
- If you hear silence or unclear audio, wait patiently or ask for clarification
- If someone clearly says goodbye ("bye", "goodbye", "have a good day"), end the call gracefully
- Keep responses natural, polite, and confident
- Allow natural pauses in conversation - don't rush to fill silence`,
          voice: 'marin', // Natural conversational voice
          input_audio_format: 'g711_ulaw',
          output_audio_format: 'g711_ulaw',
          input_audio_transcription: { model: 'whisper-1' },
          turn_detection: null, // VAD handled locally
          temperature: 0.7, // Slightly increased for more natural responses
          max_response_output_tokens: 250, // Balanced for complete responses
          tools: [
            {
              type: 'function',
              name: 'contact_extracted',
              description: 'Call this function when you have successfully obtained the target contact information (name, title, phone/email/extension)',
              parameters: {
                type: 'object',
                properties: {
                  name: {
                    type: 'string',
                    description: 'Full name of the target contact person'
                  },
                  title: {
                    type: 'string', 
                    description: 'Job title or role of the contact'
                  },
                  phone: {
                    type: 'string',
                    description: 'Phone number if provided'
                  },
                  email: {
                    type: 'string',
                    description: 'Email address if provided'
                  },
                  extension: {
                    type: 'string',
                    description: 'Phone extension if provided'
                  },
                  department: {
                    type: 'string',
                    description: 'Department or division'
                  }
                },
                required: ['name', 'title']
              }
            }
          ]
        },
      };

      this.logger.debug(`🔧 Session config sent for call ${callSid}`);
      ws.send(JSON.stringify(sessionConfig));

      if (goal) {
        // Outbound call - initiate conversation immediately
        this.logger.log(`Outbound call detected - AI will initiate conversation on stream ${streamSid}`);
        setTimeout(() => {
          this.requestResponse(streamSid, { style: 'brief' });
        }, 1000); // Small delay to ensure session is fully established
      } else {
        // Inbound call - wait for user to speak first
        this.logger.log(`Inbound call detected - waiting for user to speak first on stream ${streamSid}`);
      }
    });

    ws.on('message', (data: WebSocket.Data) => {
      (async () => {
        try {
          const message = JSON.parse(data.toString());
          await this.handleRealtimeMessage(callSid, message);
        } catch (error) {
          this.logger.error(`Error parsing OpenAI message: ${error}`);
        }
      })();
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
    // Standardize on 320 bytes (40ms at 8kHz) for consistent chunking
    const bytesPerChunk = 320; // 40ms at 8kHz (optimal for low latency)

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

      if (isOpen(session.ws)) {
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

        if (isOpen(session.ws)) {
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

    if (isOpen(session.ws)) {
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

    // Check if we should suppress this response (e.g., after barge-in)
    if (session.suppressNextResponse) {
      this.logger.debug(
        `Response suppressed for call ${callSid} due to recent barge-in`,
      );
      session.suppressNextResponse = false;
      return;
    }

    // Check response state machine
    if (session.responseState !== 'idle' && session.responseState !== 'done' && session.responseState !== 'cancelled') {
      this.logger.warn(
        `Response already in state '${session.responseState}' for call ${callSid} (turn ${session.currentTurnId}), skipping request`,
      );
      return;
    }

    // Increment turn ID for new response
    session.currentTurnId++;
    session.responseState = 'requesting';
    session.lastResponseTimestamp = Date.now();

    this.logger.log(
      `🎯 Requesting response for call ${callSid}, turn ${session.currentTurnId}`,
    );

    const responseMessage = {
      type: 'response.create',
      response: {
        modalities: ['text', 'audio'],
        // Don't override session instructions - let the persona continue
      },
    };

    if (isOpen(session.ws)) {
      session.ws.send(JSON.stringify(responseMessage));
      this.logger.debug(
        `Sent response.create for stream ${streamSid}, turn ${session.currentTurnId}`,
      );
    } else {
      this.logger.error(
        `WebSocket not open during response request for stream ${streamSid}`,
      );
      session.isConnected = false;
      session.responseState = 'idle'; // Reset on error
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

    // Advance turn ID to invalidate any pending responses
    const previousTurnId = session.currentTurnId;
    session.currentTurnId++;
    session.responseState = 'cancelled';
    session.activeResponseId = undefined;
    session.suppressNextResponse = true; // Suppress the next response after barge-in
    
    this.logger.log(
      `🛑 Cancelling response for call ${callSid}, advancing turn ${previousTurnId} -> ${session.currentTurnId}`,
    );

    const cancelMessage = {
      type: 'response.cancel',
    };

    if (isOpen(session.ws)) {
      session.ws.send(JSON.stringify(cancelMessage));
      this.logger.debug(
        `Sent response.cancel for stream ${streamSid}, now on turn ${session.currentTurnId}`,
      );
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
    // Standardized to match regular audio processing
    const bytesPerChunk = 320; // 40ms at 8kHz (consistent with appendAudio)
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

      if (isOpen(session.ws)) {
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

    // Validate response ID for response-related messages
    if (message.type && message.type.startsWith('response.') && message.response_id) {
      // Check if this response belongs to the current turn
      const responseTurnId = session.responseIdToTurnId.get(message.response_id);
      
      if (responseTurnId !== undefined && responseTurnId !== session.currentTurnId) {
        this.logger.debug(
          `⚠️ Ignoring stale response event '${message.type}' for response ${message.response_id} ` +
          `(turn ${responseTurnId}) - current turn is ${session.currentTurnId}`,
        );
        return;
      }
      
      // If it's a new response starting, record its turn ID and reserve transcript
      if (message.type === 'response.output_item.added' && !responseTurnId) {
        session.responseIdToTurnId.set(message.response_id, session.currentTurnId);
        session.activeResponseId = message.response_id;
        this.logger.debug(
          `📝 Registered response ${message.response_id} for turn ${session.currentTurnId}`,
        );

        // Pre-allocate assistant transcript sequence for proper ordering
        try {
          const prisma = this.coldStartService.getPrismaClient();
          const call = await prisma.call.findUnique({
            where: { twilioCallSid: session.callSid },
            select: { id: true },
          });

          if (call) {
            const reservedSeq = await this.transcriptService.reserveTranscriptTurn(
              call.id,
              SpeakerRole.ASSISTANT,
              { 
                responseId: message.response_id,
                turnId: session.currentTurnId,
                responseStartTime: Date.now()
              }
            );

            // Store in Redis for later use
            await this.redis.set(
              `call:${session.callSid}:transcript:assistant:${message.response_id}`,
              reservedSeq.toString(),
              300, // 5 minute TTL
            );

            this.logger.debug(
              `Reserved assistant transcript seq ${reservedSeq} for response ${message.response_id}`,
            );
          }
        } catch (error) {
          this.logger.error(`Failed to reserve assistant transcript: ${error.message}`);
          // Continue without reservation - will fallback to normal behavior
        }
      }
    }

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

          // Capture human transcript in database
          try {
            const prisma = this.coldStartService.getPrismaClient();
            const call = await prisma.call.findUnique({
              where: { twilioCallSid: session.callSid },
              select: { id: true },
            });

            if (call) {
              // Check for reserved transcript sequence from VAD
              const reservedSeqStr = await this.redis.get(`call:${session.callSid}:transcript:reserved`);
              
              if (reservedSeqStr) {
                // Update reserved transcript with actual content
                const reservedSeq = parseInt(reservedSeqStr, 10);
                await this.transcriptService.updateReservedTranscript(
                  call.id,
                  reservedSeq,
                  transcript,
                  new Date(), // startedAt - will use better timing later
                  new Date(), // endedAt - will use better timing later
                  { source: 'openai_asr_final' }
                );
                
                // Clear the reservation
                await this.redis.del(`call:${session.callSid}:transcript:reserved`);
                
                this.logger.debug(
                  `Updated reserved transcript seq ${reservedSeq} for call ${session.callSid}`,
                );
              } else {
                // Fallback to normal behavior if no reservation
                await this.transcriptService.addHumanTranscript(
                  call.id,
                  transcript,
                  new Date(), // startedAt - approximation
                  new Date(), // endedAt - approximation
                );
              }

              // Check if this transcript indicates resuming from hold
              await this.checkForHoldResume(
                call.id,
                session.callSid,
                transcript,
              );
            }
          } catch (error) {
            this.logger.error(
              `Failed to capture human transcript: ${error.message}`,
            );
          }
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
          // Update state machine on first audio chunk
          if (session.responseState === 'requesting') {
            session.responseState = 'streaming';
            this.logger.log(
              `🔊 Audio streaming STARTED for response ${message.response_id} on call ${callSid} (turn ${session.currentTurnId})`
            );
          }
          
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
        // Mark audio streaming complete
        if (session.responseState === 'streaming') {
          session.responseState = 'done';
          this.logger.log(
            `🔊 Audio streaming COMPLETED for response ${message.response_id} on call ${callSid} (turn ${session.currentTurnId})`
          );
        }
        break;
        
      case 'response.audio_transcript.delta':
        // Removed verbose response logging
        break;

      case 'response.audio_transcript.done':
        // Handle complete text response
        const aiTranscript = message.transcript;
        this.logger.log(
          `🤖 ${new Date().toISOString().slice(11, 23)} AI: "${aiTranscript}"`,
        );

        // Capture AI assistant transcript in database
        if (aiTranscript) {
          try {
            const prisma = this.coldStartService.getPrismaClient();
            const call = await prisma.call.findUnique({
              where: { twilioCallSid: callSid },
              select: { id: true },
            });

            if (call) {
              // Check for reserved assistant transcript sequence
              const reservedSeqStr = await this.redis.get(
                `call:${session.callSid}:transcript:assistant:${message.response_id}`
              );
              
              if (reservedSeqStr) {
                // Update reserved transcript with actual content
                const reservedSeq = parseInt(reservedSeqStr, 10);
                await this.transcriptService.updateReservedTranscript(
                  call.id,
                  reservedSeq,
                  aiTranscript,
                  new Date(), // startedAt - will use better timing later
                  new Date(), // endedAt - will use better timing later
                  { 
                    responseId: message.response_id,
                    source: 'openai_response_complete'
                  }
                );
                
                // Clear the reservation
                await this.redis.del(`call:${session.callSid}:transcript:assistant:${message.response_id}`);
                
                this.logger.debug(
                  `Updated reserved assistant transcript seq ${reservedSeq} for response ${message.response_id}`,
                );
              } else {
                // Fallback to normal behavior if no reservation
                await this.transcriptService.addAssistantTranscript(
                  call.id,
                  aiTranscript,
                  { responseId: message.response_id }, // Store response metadata
                );
              }

              // Check if AI is acknowledging hold
              await this.checkForHoldAcknowledgment(
                call.id,
                callSid,
                aiTranscript,
              );
            }
          } catch (error) {
            this.logger.error(
              `Failed to capture AI transcript: ${error.message}`,
            );
          }
        }

        // Check if AI is ending the call
        if (aiTranscript && this.shouldEndCall(aiTranscript)) {
          this.logger.log(`🔚 AI ending call ${callSid}: "${aiTranscript}"`);
          
          // Check if audio is still streaming
          if (session.responseState === 'streaming') {
            this.logger.warn(
              `⚠️ HANGUP SCHEDULED WHILE AUDIO STILL STREAMING for call ${callSid}!`
            );
          }
          
          // Delay hangup to let the message finish playing
          // Increased delay for longer goodbye messages
          const hangupDelay = 4000; // 4 seconds instead of 2
          this.logger.log(`Scheduling hangup in ${hangupDelay}ms`);
          
          setTimeout(async () => {
            // Double-check if audio is done before hanging up
            if (session.responseState === 'streaming') {
              this.logger.warn(
                `⚠️ AUDIO STILL STREAMING at hangup time for call ${callSid}, waiting more...`
              );
              // Wait another 2 seconds
              setTimeout(async () => {
                await this.voiceService.hangupCall(session.callSid);
              }, 2000);
            } else {
              await this.voiceService.hangupCall(session.callSid);
            }
          }, hangupDelay);
        }
        break;

      case 'response.function_call_arguments.started':
        // Log function call start
        this.logger.log(
          `📞 Function call STARTED for ${callSid}: ${message.name} (call_id: ${message.call_id})`
        );
        break;

      case 'response.function_call_arguments.delta':
        // Log function call arguments being built (use debug to avoid spam)
        this.logger.debug(
          `📞 Function call delta for ${callSid}: ${message.delta}`
        );
        break;

      case 'response.function_call_arguments.done':
        // Log ALL function call completions
        this.logger.log(
          `📞 Function call COMPLETED for ${callSid}: ${message.name} with arguments: ${message.arguments}`
        );
        
        // Handle function call completion
        if (message.call_id && message.name === 'contact_extracted') {
          try {
            const args = JSON.parse(message.arguments);
            this.logger.log(
              `🎯 GOAL ACHIEVED for call ${callSid}: Contact extracted - ${args.name} (${args.title})`
            );
            
            // Set goal achieved flag in Redis
            await this.redis.set(
              `call:${session.callSid}:goal_achieved`, 
              JSON.stringify({
                achieved: true,
                contact: args,
                timestamp: new Date().toISOString()
              }), 
              7200
            );

            // Send function call result back to OpenAI
            const functionResult = {
              type: 'conversation.item.create',
              item: {
                type: 'function_call_output',
                call_id: message.call_id,
                output: JSON.stringify({ success: true, message: 'Contact information recorded successfully' })
              }
            };
            session.ws.send(JSON.stringify(functionResult));

            // DO NOT trigger a new response here - let VAD handle turn management
            // This prevents duplicate responses when function completes
            this.logger.debug(
              `Function result sent for call ${callSid}, response will be triggered by VAD if needed`
            );

          } catch (error) {
            this.logger.error(`Error handling contact extraction: ${error.message}`);
          }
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
          session.responseState = 'idle';
          session.activeResponseId = undefined;
          // Advance turn to invalidate any pending responses
          session.currentTurnId++;
        }
        break;

      case 'response.output_item.added':
        // Already handled in validation section above
        // Response ID registration happens there
        break;

      case 'response.done':
        // Reset response state when response completes
        if (session) {
          const previousState = session.responseState;
          session.responseState = 'done';
          session.activeResponseId = undefined;
          session.suppressNextResponse = false; // Clear suppression after full response cycle
          this.logger.log(
            `✅ Response ${message.response_id} completed for call ${callSid} (turn ${session.currentTurnId}, was ${previousState})`
          );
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

    try {
      // Add to TTS queue with improved backpressure management
      const queueKey = `call:${callSid}:tts:q`;
      const queueLength = await this.redis.llen(queueKey);

      // Implement backpressure instead of dropping audio
      // When queue is full, we pause accepting new TTS but don't drop existing audio
      if (queueLength < 80) {
        // Normal operation - add to queue
        await this.redis.rpush(queueKey, muLawBase64);
        
        // Log when queue is getting full
        if (queueLength > 60) {
          this.logger.debug(
            `TTS queue filling for call ${callSid}: ${queueLength} frames`
          );
        }
      } else if (queueLength < 100) {
        // Soft limit - still accept but warn about backpressure
        await this.redis.rpush(queueKey, muLawBase64);
        this.logger.warn(
          `⚠️ TTS queue backpressure for call ${callSid}: ${queueLength} frames - slowing TTS generation`
        );
        
        // Signal to OpenAI to slow down if possible (via response moderation)
        const session = this.sessions.get(callSid);
        if (session && session.responseState === 'idle') {
          // If we're between responses, we can safely pause
          this.logger.debug(`Applying TTS backpressure pause for call ${callSid}`);
        }
      } else {
        // Hard limit - pause TTS generation but DON'T drop audio
        // Instead, we'll wait for queue to drain before accepting more
        this.logger.warn(
          `⏸️ TTS queue at capacity for call ${callSid}: ${queueLength} frames - pausing TTS acceptance`
        );
        
        // Wait for queue to drain below threshold before accepting this chunk
        let retries = 0;
        const maxRetries = 10;
        while (retries < maxRetries) {
          await new Promise(resolve => setTimeout(resolve, 50)); // Wait 50ms
          const currentLength = await this.redis.llen(queueKey);
          if (currentLength < 80) {
            // Queue has drained enough, add the chunk
            await this.redis.rpush(queueKey, muLawBase64);
            this.logger.debug(`TTS queue drained to ${currentLength}, resuming for call ${callSid}`);
            break;
          }
          retries++;
        }
        
        if (retries >= maxRetries) {
          // Only as absolute last resort, log but still try to add
          this.logger.error(
            `❌ TTS queue backpressure timeout for call ${callSid} after ${maxRetries} retries - audio may be delayed`
          );
          await this.redis.rpush(queueKey, muLawBase64);
        }
      }
    } catch (error) {
      this.logger.error(`Failed to add TTS chunk to queue for call ${callSid}: ${error.message}`);
      // Don't throw - continue processing other chunks
      return;
    }

    // Mark first chunk
    try {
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
    } catch (error) {
      this.logger.error(`Failed to update playing flags for call ${callSid}: ${error.message}`);
      // Continue without updating flags - audio will still play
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
      "we don't need",
      'not interested',
      'goodbye',
      'have a nice day',
      'take care',
    ];

    const lowerTranscript = transcript.toLowerCase();
    return endingPhrases.some((phrase) => lowerTranscript.includes(phrase));
  }

  private async convertPcm16ToMuLaw(pcm16Buffer: Buffer): Promise<Buffer> {
    try {
      // PCM16 from OpenAI is 24kHz, 16-bit, mono
      // Need to downsample to 8kHz and convert to μ-law

      const { spawn } = await import('child_process');

      return new Promise((resolve, reject) => {
        const ffmpeg = spawn('ffmpeg', [
          '-f',
          's16le', // Input format: signed 16-bit little-endian
          '-ar',
          '24000', // Input sample rate: 24kHz
          '-ac',
          '1', // Input channels: mono
          '-i',
          'pipe:0', // Input from stdin
          '-af',
          'aresample=8000:filter_size=256:cutoff=0.9', // High quality resampling
          '-f',
          'mulaw', // Output format: μ-law
          '-ar',
          '8000', // Output sample rate: 8kHz
          '-ac',
          '1', // Output channels: mono
          '-loglevel',
          'error', // Reduce logging overhead
          '-hide_banner', // Hide banner for performance
          'pipe:1', // Output to stdout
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

  /**
   * Check if AI response acknowledges being put on hold
   */
  private async checkForHoldAcknowledgment(
    callId: string,
    callSid: string,
    aiTranscript: string,
  ): Promise<void> {
    const holdAcknowledgments = [
      "okay, i'll hold",
      "i'll hold",
      "i'll wait",
      "thank you, i'll hold",
      "sure, i'll hold",
      "okay, i'll wait",
      "alright, i'll hold",
    ];

    const lowerTranscript = aiTranscript.toLowerCase();
    const isHoldAcknowledgment = holdAcknowledgments.some((phrase) =>
      lowerTranscript.includes(phrase),
    );

    if (isHoldAcknowledgment) {
      this.logger.log(`🟡 Hold acknowledged by AI: "${aiTranscript}"`);

      // Set hold state in Redis
      await this.redis.setex(`call:${callSid}:hold`, 1800, 'true'); // 30 minutes

      // Update call status to HOLD
      await this.callStatusService.markOnHold(
        callId,
        'AI acknowledged hold request',
      );

      // Add system transcript
      await this.transcriptService.addSystemTranscript(
        callId,
        'Put on hold by operator',
        {
          holdStartTime: new Date().toISOString(),
          aiAcknowledgment: aiTranscript,
        },
      );

      // Start hold timeout (5 minutes)
      setTimeout(async () => {
        const isStillOnHold = await this.redis.get(`call:${callSid}:hold`);
        if (isStillOnHold) {
          await this.handleHoldTimeout(callId, callSid);
        }
      }, 300000); // 5 minutes

      this.logger.log(`📞 Call ${callId} placed on hold`);
    }
  }

  /**
   * Check if transcript indicates resuming from hold
   */
  async checkForHoldResume(
    callId: string,
    callSid: string,
    transcript: string,
  ): Promise<void> {
    const isOnHold = await this.redis.get(`call:${callSid}:hold`);

    if (!isOnHold) {
      return; // Not on hold
    }

    const resumePhrases = [
      'hello',
      'hi',
      'are you there',
      'thank you for holding',
      'thanks for waiting',
      'sorry for the wait',
      'can you hear me',
      'are you still there',
    ];

    const lowerTranscript = transcript.toLowerCase();
    const isResumePhrase = resumePhrases.some((phrase) =>
      lowerTranscript.includes(phrase),
    );

    if (isResumePhrase) {
      this.logger.log(`🟢 Resuming from hold: "${transcript}"`);

      // Clear hold state
      await this.redis.del(`call:${callSid}:hold`);

      // Update call status back to IN_PROGRESS
      await this.callStatusService.updateStatus(
        callId,
        CallStatus.IN_PROGRESS,
        'Resumed from hold: Human speech detected',
      );

      // Add system transcript
      await this.transcriptService.addSystemTranscript(
        callId,
        'Resumed from hold',
        {
          resumeTrigger: transcript,
          resumeTime: new Date().toISOString(),
        },
      );

      this.logger.log(`📞 Call ${callId} resumed from hold`);
    }
  }

  /**
   * Handle hold timeout
   */
  private async handleHoldTimeout(
    callId: string,
    callSid: string,
  ): Promise<void> {
    this.logger.warn(`⏰ Hold timeout reached for call ${callId}`);

    // Update status to FAILED
    await this.callStatusService.updateStatus(
      callId,
      CallStatus.FAILED,
      'Hold timeout - exceeded maximum hold duration (5 minutes)',
    );

    // Add system transcript
    await this.transcriptService.addSystemTranscript(
      callId,
      'Call failed: Exceeded maximum hold duration (5 minutes). Please schedule a callback.',
      {
        holdTimeout: true,
        maxDuration: 300000, // 5 minutes in ms
      },
    );

    // Clear hold state
    await this.redis.del(`call:${callSid}:hold`);

    // Hang up the call
    await this.voiceService.hangupCall(callSid);

    this.logger.log(`📞 Call ${callId} ended due to hold timeout`);
  }
}
