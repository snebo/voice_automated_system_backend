import { Inject, Logger } from '@nestjs/common';
import {
  OnGatewayConnection,
  OnGatewayDisconnect,
  WebSocketGateway,
  WebSocketServer,
} from '@nestjs/websockets';
import { Server } from 'ws';
import { base64MuLawToPCM16 } from './audio-utils';
import {
  TwilioMediaEvent,
  TwilioMediaOutEvent,
  TwilioStartEvent,
  TwilioStopEvent,
} from './interfaces/twilio.interfaces';
import { RealtimeClientService } from './realtime-client.service';
import { isValidStreamToken } from '../security/stream-token';
import { RedisService } from './redis.service';
import { TtsPlayerService } from './tts-player.service';
import { VadService } from './vad.service';
import { VoiceService } from './voice.service';
import { IvrOrchestratorService } from './services/ivr-orchestrator.service';
import { ColdStartService } from './cold-start.service';
import { CallStatusService } from './services/call-status.service';
import { ContactExtractionService } from './services/contact-extraction.service';

// creating a websock for twilio to stream audio to
@WebSocketGateway({
  path: '/voice/stream', // websocket path
  transports: ['websocket'],
})
export class VoiceGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(VoiceGateway.name);
  private clientMetadata = new Map<
    WebSocket,
    {
      id: string;
      streamSid?: string;
      callSid?: string;
    }
  >();
  private loggedFirstMedia = false;
  private audioFrameCount = 0;

  constructor(
    @Inject(RedisService) private readonly redis: RedisService,
    @Inject(RealtimeClientService)
    private readonly realtimeClient: RealtimeClientService,
    @Inject(TtsPlayerService) private readonly ttsPlayer: TtsPlayerService,
    @Inject(VadService) private readonly vad: VadService,
    @Inject(VoiceService) private readonly voiceService: VoiceService,
    @Inject(IvrOrchestratorService)
    private readonly ivrOrchestrator: IvrOrchestratorService,
    @Inject(ColdStartService)
    private readonly coldStartService: ColdStartService,
    @Inject(CallStatusService)
    private readonly callStatusService: CallStatusService,
    @Inject(ContactExtractionService)
    private readonly contactExtractionService: ContactExtractionService,
  ) {}

  // when a client connects to the websocket
  handleConnection(client: any) {
    const id = Date.now().toString();
    this.clientMetadata.set(client, { id });
    this.logger.log(`Media stream connected: ${id}`);

    // Handle raw WebSocket messages from Twilio
    client.on('message', async (data: Buffer) => {
      try {
        const message = JSON.parse(data.toString());

        // Only log non-media events to reduce noise
        if (message.event !== 'media') {
          this.logger.debug(`Raw message type: ${message.event}`);
        }

        switch (message.event) {
          case 'start':
            await this.handleStartEvent(message, client);
            break;
          case 'media':
            await this.handleMediaEvent(message, client);
            break;
          case 'stop':
            await this.handleStopEvent(message, client);
            break;
          case 'dtmf':
            await this.handleDtmfEvent(message, client);
            break;
          case 'mark':
            await this.handleMarkEvent(message, client);
            break;
          default:
            this.logger.debug(`Unknown event type: ${message.event}`);
        }
      } catch (error) {
        this.logger.error('Error processing WebSocket message:', error);
      }
    });
  }

  async handleDisconnect(client: WebSocket) {
    const meta = this.clientMetadata.get(client); // get client metadata
    this.logger.debug(`Client disconnected: ${meta?.id}`);

    // Cleanup on disconnect
    if (meta?.callSid && meta?.streamSid) {
      await this.cleanupCall(meta.callSid, meta.streamSid);
    }

    this.clientMetadata.delete(client); // remove client from metadata
  }

  async handleDtmfEvent(data: any, client: WebSocket) {
    const meta = this.clientMetadata.get(client);

    if (!meta?.callSid) {
      this.logger.warn('Received DTMF event without call context');
      return;
    }

    const digit = data.dtmf?.digit;
    if (!digit) {
      this.logger.warn('DTMF event missing digit');
      return;
    }

    this.logger.log(`DTMF received: ${digit} for call ${meta.callSid}`);

    // Get call ID from database
    const prisma = this.coldStartService.getPrismaClient();
    const call = await prisma.call.findUnique({
      where: { twilioCallSid: meta.callSid },
      select: { id: true },
    });

    if (call) {
      await this.ivrOrchestrator.handleDtmfInbound(
        meta.callSid,
        call.id,
        digit,
      );
    }
  }

  async handleMarkEvent(data: any, client: WebSocket) {
    const meta = this.clientMetadata.get(client);

    if (!meta?.callSid) {
      return;
    }

    const markName = data.mark?.name;
    if (markName) {
      this.logger.debug(`Mark received: ${markName} for call ${meta.callSid}`);
    }
  }

  // Remove @SubscribeMessage decorator - we're handling raw messages
  async handleMediaEvent(data: any, client: WebSocket) {
    const meta = this.clientMetadata.get(client);

    if (!meta?.callSid || !meta?.streamSid) {
      // Log first media event structure for debugging
      if (!this.loggedFirstMedia) {
        this.logger.warn('Received media event without call/stream context');
        this.logger.log(`First media event structure: ${JSON.stringify(data)}`);
        this.loggedFirstMedia = true;
      }
      return;
    }

    try {
      // Extract the payload - Twilio sends it in media.payload
      const payload = data.media?.payload || data.payload;
      if (!payload) {
        this.logger.warn('No audio payload in media event');
        return;
      }

      // Validate payload is valid base64
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) {
        this.logger.warn(`Invalid base64 payload for stream ${meta.streamSid}`);
        return;
      }

      // Send raw μ-law directly to OpenAI (g711_ulaw format)
      const muLawBuffer = Buffer.from(payload, 'base64');

      // Validate buffer size (Twilio sends 20ms chunks = 160 bytes at 8kHz)
      if (muLawBuffer.length !== 160) {
        this.logger.debug(
          `Unexpected buffer size: ${muLawBuffer.length} bytes (expected 160) for stream ${meta.streamSid}`,
        );
      }

      // Push raw μ-law audio to OpenAI Realtime Client
      await this.realtimeClient.appendAudio(meta.streamSid, muLawBuffer);

      // For VAD, we still need PCM16 for energy calculation
      const pcm16_8k = base64MuLawToPCM16(payload);
      await this.vad.processAudio(meta.streamSid, pcm16_8k);

      // Increment frame counter for debugging (less frequent logging)
      this.audioFrameCount++;
      if (this.audioFrameCount % 250 === 0) {
        // Log every 250 frames instead of 50
        this.logger.debug(
          `Processed ${this.audioFrameCount} audio frames for stream ${meta.streamSid}`,
        );
      }
    } catch (error) {
      this.logger.error('Error processing media event:', error);
      this.logger.error(`Error details: ${error.stack}`);
    }
  }

  // Remove @SubscribeMessage decorator - we're handling raw messages
  async handleStartEvent(data: any, client: WebSocket) {
    const meta = this.clientMetadata.get(client);

    // Twilio sends the start event with this structure
    const streamSid = data.streamSid;
    const start = data.start;
    const callSid = start?.callSid;

    if (!streamSid || !callSid) {
      this.logger.error(
        `Missing required fields - streamSid: ${streamSid}, callSid: ${callSid}`,
      );
      return;
    }

    if (!isValidStreamToken(callSid, start.customParameters?.token)) {
      this.logger.warn(`Rejected media stream with a bad token: ${streamSid}`);
      (client as unknown as { close: () => void }).close();
      return;
    }

    this.logger.log(
      `Stream started - CallSid: ${callSid}, StreamSid: ${streamSid}`,
    );

    // Update client metadata with IDs
    if (meta) {
      meta.streamSid = streamSid;
      meta.callSid = callSid;
    }

    try {
      // Store stream mapping in Redis
      await this.redis.set(`call:${callSid}:streamSid`, streamSid, 7200);
      await this.redis.set(
        `call:${callSid}:state`,
        JSON.stringify({
          status: 'active',
          startedAt: new Date().toISOString(),
        }),
        7200,
      );

      // Initialize flags
      await this.redis.set(
        `call:${callSid}:flags`,
        JSON.stringify({
          playing: false,
          bargeIn: false,
        }),
        7200,
      );

      // Get hospital name from call record
      const hospital = await this.voiceService.getHospitalFromCall(callSid);

      // Get IVR goal if set
      const goalJson = await this.redis.get(`call:${callSid}:ivr:goal`);
      const goal = goalJson ? JSON.parse(goalJson) : undefined;

      // Check if this is a stream restart (for IVR)
      const expectingRestart = await this.redis.get(
        `call:${callSid}:ivr:expectingRestart`,
      );
      const previousStreamSid = await this.redis.get(
        `call:${callSid}:previousStreamSid`,
      );

      if (expectingRestart === '1') {
        // Get call ID from database
        const prisma = this.coldStartService.getPrismaClient();
        const call = await prisma.call.findUnique({
          where: { twilioCallSid: callSid },
          select: { id: true },
        });

        if (call) {
          await this.ivrOrchestrator.handleStreamRestart(
            callSid,
            call.id,
            streamSid,
          );
        }

        // Clean up any orphaned TTS loops for this call before starting new one
        this.ttsPlayer.stopLoopsForCall(callSid);

        // Switch the existing OpenAI session to the new stream
        if (previousStreamSid) {
          await this.realtimeClient.switchStream(
            callSid,
            previousStreamSid,
            streamSid,
          );
        }
      } else {
        // Start new OpenAI Realtime session with hospital context and goal (first connection)
        await this.realtimeClient.start(callSid, streamSid, hospital, goal);

        // Update call status to IN_PROGRESS when stream starts
        const prisma = this.coldStartService.getPrismaClient();
        const call = await prisma.call.findUnique({
          where: { twilioCallSid: callSid },
          select: { id: true },
        });

        if (call) {
          await this.callStatusService.markInProgress(
            call.id,
            'WebSocket stream started',
          );
        }
      }

      // Store current stream as previous for next restart
      await this.redis.set(
        `call:${callSid}:previousStreamSid`,
        streamSid,
        7200,
      );

      // Start VAD session
      await this.vad.startSession(callSid, streamSid);

      // Spawn TTS player loop (new WebSocket connection requires new loop)
      this.ttsPlayer.playLoop(callSid, streamSid, client).catch((err) => {
        this.logger.error(`TTS Player loop error: ${err.message}`);
      });

      this.logger.log(`Initialized call ${callSid} with stream ${streamSid}`);
    } catch (error) {
      this.logger.error('Error handling start event:', error);
    }
  }

  // Remove @SubscribeMessage decorator - we're handling raw messages
  async handleStopEvent(data: any, client: WebSocket) {
    const meta = this.clientMetadata.get(client);
    this.logger.log(`Stream stopped for client ${meta?.id}`);

    // Check if this is an expected stop for IVR
    if (meta?.callSid) {
      const expectingRestart = await this.redis.get(
        `call:${meta.callSid}:ivr:expectingRestart`,
      );
      if (expectingRestart === '1') {
        this.logger.log(
          `Expected stream stop for IVR digits send on call ${meta.callSid}`,
        );
        // Don't cleanup OpenAI session, just stop VAD and TTS for this stream
        if (meta.streamSid) {
          this.vad.stopSession(meta.streamSid);
          this.ttsPlayer.stopLoop(meta.streamSid);
        }
        return;
      }
    }

    if (meta?.callSid && meta?.streamSid) {
      await this.cleanupCall(meta.callSid, meta.streamSid);
    }
  }

  private async cleanupCall(callSid: string, streamSid: string) {
    try {
      // Get call information to determine completion status
      const prisma = this.coldStartService.getPrismaClient();
      const call = await prisma.call.findUnique({
        where: { twilioCallSid: callSid },
        select: {
          id: true,
          status: true,
          goal: true,
          createdAt: true,
        },
      });

      // Close OpenAI Realtime session (only on final disconnect)
      await this.realtimeClient.close(streamSid);

      // Stop VAD session
      this.vad.stopSession(streamSid);

      // Stop TTS player
      this.ttsPlayer.stopLoop(streamSid);

      // Clean up IVR
      await this.ivrOrchestrator.cleanup(callSid);

      // Determine if call completed successfully or failed
      if (call && call.status !== 'COMPLETED' && call.status !== 'FAILED') {
        const callDurationMs = Date.now() - call.createdAt.getTime();
        const callDurationSeconds = callDurationMs / 1000;

        // Check for technical failures (very short calls)
        if (callDurationSeconds < 10) {
          await this.callStatusService.markFailed(
            call.id,
            `Call too short (${Math.round(callDurationSeconds)}s) - likely connection issue`,
          );
        } else {
          // For calls long enough to potentially succeed, check real-time goal achievement
          try {
            // Check if goal was achieved in real-time during the call
            const goalAchievedData = await this.redis.get(`call:${callSid}:goal_achieved`);
            const hasAchievedGoal = goalAchievedData ? JSON.parse(goalAchievedData).achieved : false;
            
            if (hasAchievedGoal && goalAchievedData) {
              const goalData = JSON.parse(goalAchievedData);
              const contact = goalData.contact;
              
              await this.callStatusService.markCompleted(
                call.id,
                `Goal achieved - extracted contact: ${contact.name} (${contact.title})`,
              );
              
              this.logger.log(
                `Call ${callSid} completed successfully with target contact: ${contact.name} (${contact.title})`,
              );

              // Still run contact extraction for record keeping, but don't use it for success determination
              await this.contactExtractionService.processCallForContacts(call.id);
            } else {
              await this.callStatusService.markFailed(
                call.id,
                `Goal not achieved - target contact not extracted after ${Math.round(callDurationSeconds)}s`,
              );
              
              this.logger.log(
                `Call ${callSid} failed to achieve goal - target contact not extracted despite ${Math.round(callDurationSeconds)}s duration`,
              );
            }
          } catch (extractionError) {
            this.logger.error(
              `Contact extraction failed for call ${call.id}:`,
              extractionError,
            );
            
            // If extraction fails, mark as failed
            await this.callStatusService.markFailed(
              call.id,
              `Contact extraction failed - ${extractionError.message}`,
            );
          }
        }
      }

      // Clean up Redis keys
      const keysToDelete = [
        `call:${callSid}:streamSid`,
        `call:${callSid}:state`,
        `call:${callSid}:stt:last_partial`,
        `call:${callSid}:tts:q`,
        `call:${callSid}:flags`,
      ];

      for (const key of keysToDelete) {
        await this.redis.del(key);
      }

      this.logger.debug(`Cleaned up call ${callSid}`);
    } catch (error) {
      this.logger.error('Error during cleanup:', error);
    }
  }

}
