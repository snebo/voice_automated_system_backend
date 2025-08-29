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
import { RedisService } from './redis.service';
import { TtsPlayerService } from './tts-player.service';
import { VadService } from './vad.service';
import { VoiceService } from './voice.service';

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
  ) {}

  // when a client connects to the websocket
  handleConnection(client: any) {
    const mediaStreamConnectedAt = new Date().toISOString();
    this.logger.log(`Media stream connected at: ${mediaStreamConnectedAt}`);

    const id = Date.now().toString();
    this.clientMetadata.set(client, { id });
    this.logger.log(`Client connected: ${id}`);
    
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
    this.logger.log(`Client disconnected: ${meta?.id}`);

    // Cleanup on disconnect
    if (meta?.callSid && meta?.streamSid) {
      await this.cleanupCall(meta.callSid, meta.streamSid);
    }

    this.clientMetadata.delete(client); // remove client from metadata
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
        this.logger.debug(`Unexpected buffer size: ${muLawBuffer.length} bytes (expected 160) for stream ${meta.streamSid}`);
      }

      // Push raw μ-law audio to OpenAI Realtime Client
      await this.realtimeClient.appendAudio(meta.streamSid, muLawBuffer);
      
      // For VAD, we still need PCM16 for energy calculation
      const pcm16_8k = base64MuLawToPCM16(payload);
      await this.vad.processAudio(meta.streamSid, pcm16_8k);

      // Increment frame counter for debugging (less frequent logging)
      this.audioFrameCount++;
      if (this.audioFrameCount % 250 === 0) { // Log every 250 frames instead of 50
        this.logger.debug(`Processed ${this.audioFrameCount} audio frames for stream ${meta.streamSid}`);
      }
    } catch (error) {
      this.logger.error('Error processing media event:', error);
      this.logger.error(`Error details: ${error.stack}`);
    }
  }

  // Remove @SubscribeMessage decorator - we're handling raw messages
  async handleStartEvent(data: any, client: WebSocket) {
    const meta = this.clientMetadata.get(client);
    
    // Log the actual data structure from Twilio
    this.logger.log(`Start event received:`);
    this.logger.log(JSON.stringify(data, null, 2));
    
    // Twilio sends the start event with this structure
    const streamSid = data.streamSid;
    const start = data.start;
    const callSid = start?.callSid;
    
    if (!streamSid || !callSid) {
      this.logger.error(`Missing required fields - streamSid: ${streamSid}, callSid: ${callSid}`);
      return;
    }

    this.logger.log(
      `Stream started - CallSid: ${callSid}, StreamSid: ${streamSid}`,
    );
    this.logger.debug(`Stream metadata: ${JSON.stringify(data)}`);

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
      
      // Start OpenAI Realtime session with hospital context
      await this.realtimeClient.start(callSid, streamSid, hospital);
      
      // Start VAD session
      await this.vad.startSession(callSid, streamSid);

      // Spawn TTS player loop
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

    if (meta?.callSid && meta?.streamSid) {
      await this.cleanupCall(meta.callSid, meta.streamSid);
    }
  }

  private async cleanupCall(callSid: string, streamSid: string) {
    try {
      // Close OpenAI Realtime session
      await this.realtimeClient.close(streamSid);
      
      // Stop VAD session
      this.vad.stopSession(streamSid);
      
      // Stop TTS player
      this.ttsPlayer.stopLoop(streamSid);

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

      this.logger.log(`Cleaned up call ${callSid}`);
    } catch (error) {
      this.logger.error('Error during cleanup:', error);
    }
  }
}
