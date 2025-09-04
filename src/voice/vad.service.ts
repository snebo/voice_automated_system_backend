import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter } from 'events';
import { SpeakerRole } from '@prisma/client';
import { calculateRMS } from './audio-utils';
import { ColdStartService } from './cold-start.service';
import { RealtimeClientService } from './realtime-client.service';
import { RedisService } from './redis.service';
import { TranscriptService } from './services/transcript.service';

interface VadSession {
  callSid: string;
  streamSid: string;
  state: 'idle' | 'speech' | 'trailing_silence';
  speechStartTime?: number;
  silenceStartTime?: number;
  silenceTimer?: NodeJS.Timeout; // Timer-driven turn finalization
  lastRms: number;
  events: EventEmitter;
  config: VadConfig;
  heardSpeechThisTurn: boolean; // Track if we heard real speech
  audioBytesThisTurn: number; // Track audio bytes to distinguish speech from noise
  bargeInStartTime?: number; // Track barge-in start for hysteresis
  cachedPlayingState: boolean; // Cache playing state to avoid Redis calls in audio loop
  lastPlayingCheckTime: number; // Track when we last checked Redis for playing state
  // Transcript pre-allocation tracking
  reservedTranscriptSeq?: number; // Pre-allocated sequence number for this turn
  turnStartTime?: number; // When the current turn started (for timing)
}

interface VadConfig {
  startThreshold: number; // RMS threshold to start speech (0-1)
  endThreshold: number; // RMS threshold to consider silence (0-1)
  minSpeechMs: number; // Minimum speech duration to consider valid
  endSilenceMs: number; // Silence duration to end turn
  smoothingFactor: number; // RMS smoothing factor (0-1)
}

@Injectable()
export class VadService {
  private readonly logger = new Logger(VadService.name);
  private sessions = new Map<string, VadSession>();

  private readonly defaultConfig: VadConfig = {
    startThreshold: 0.035, // Increased from 0.025 to reduce false triggers
    endThreshold: 0.02, // Slightly increased to be more conservative
    minSpeechMs: 400, // Increased from 200ms to 400ms to filter out noise
    endSilenceMs: 1200, // Increased from 700ms to 1200ms to prevent cutting off speech
    smoothingFactor: 0.5, // Increased smoothing to reduce noise sensitivity
  };

  constructor(
    private readonly redis: RedisService,
    private readonly realtimeClient: RealtimeClientService,
    private readonly transcriptService: TranscriptService,
    private readonly coldStartService: ColdStartService,
  ) {}

  async startSession(
    callSid: string,
    streamSid: string,
    config?: Partial<VadConfig>,
  ): Promise<void> {
    if (this.sessions.has(streamSid)) {
      this.logger.warn(`VAD session already exists for stream ${streamSid}`);
      return;
    }

    const session: VadSession = {
      callSid,
      streamSid,
      state: 'idle',
      lastRms: 0,
      events: new EventEmitter(),
      config: { ...this.defaultConfig, ...config },
      heardSpeechThisTurn: false,
      audioBytesThisTurn: 0,
      bargeInStartTime: undefined,
      cachedPlayingState: false,
      lastPlayingCheckTime: 0,
      // Initialize transcript tracking
      reservedTranscriptSeq: undefined,
      turnStartTime: undefined,
    };

    this.sessions.set(streamSid, session);
    this.logger.debug(`Started VAD session for stream ${streamSid}`);
  }

  async processAudio(streamSid: string, pcm16: Int16Array): Promise<void> {
    const session = this.sessions.get(streamSid);
    if (!session) {
      return;
    }

    // Track audio bytes for this turn
    session.audioBytesThisTurn += pcm16.length * 2; // Int16Array is 2 bytes per sample

    // Calculate RMS energy
    const rms = calculateRMS(pcm16);

    // Apply smoothing to reduce noise
    const smoothedRms =
      session.config.smoothingFactor * rms +
      (1 - session.config.smoothingFactor) * session.lastRms;
    session.lastRms = smoothedRms;

    const now = Date.now();

    // Removed periodic VAD state logging to reduce noise

    switch (session.state) {
      case 'idle':
        if (smoothedRms > session.config.startThreshold) {
          // Speech detected
          session.state = 'speech';
          session.speechStartTime = now;
          session.turnStartTime = now; // Record turn start for timing
          session.silenceStartTime = undefined;
          session.heardSpeechThisTurn = true; // Mark that we heard real speech

          // Clear any pending silence timer
          this.clearSilenceTimer(session);

          this.logger.debug(
            `🎤 ${new Date().toISOString().slice(11, 23)} SPEECH START`,
          );

          await this.handleSpeechStart(session);
        }
        break;

      case 'speech':
        if (smoothedRms < session.config.endThreshold) {
          // Potential end of speech - start tracking silence
          if (!session.silenceStartTime) {
            session.silenceStartTime = now;
            this.logger.debug(
              `🔇 ${new Date().toISOString().slice(11, 23)} SILENCE START`,
            );

            // Start the silence timer - this will fire even if no more frames arrive
            this.startSilenceTimer(session);
          }

          const silenceDuration = now - session.silenceStartTime;

          // Removed frequent silence progress logging
        } else {
          // Still speaking - cancel pending turn end
          session.silenceStartTime = undefined;
          this.clearSilenceTimer(session);

          // Removed frequent speech resumed logging
        }
        break;

      case 'trailing_silence':
        // This state is for future enhancements - timer handles turn finalization now
        break;
    }

    // Check for barge-in conditions
    await this.checkBargeIn(session, smoothedRms);
  }

  private async handleSpeechStart(session: VadSession): Promise<void> {
    // Emit speech start event
    session.events.emit('speech_start');

    // Publish to Redis
    await this.redis.publish(
      `call:${session.callSid}:events`,
      JSON.stringify({
        type: 'vad_speech_start',
        timestamp: new Date().toISOString(),
      }),
    );
  }

  private async handleTurnEnd(session: VadSession): Promise<void> {
    // Removed verbose turn end sequence logging

    // Emit turn end event
    session.events.emit('turn_end');

    // Reset barge-in flag when user finishes speaking
    const flags = await this.redis.getJson<any>(
      `call:${session.callSid}:flags`,
    );
    if (flags && flags.bargeIn) {
      flags.bargeIn = false;
      await this.redis.setJson(`call:${session.callSid}:flags`, flags, 7200);
      this.logger.debug(`Reset barge-in flag for call ${session.callSid}`);
    }

    // Publish to Redis
    await this.redis.publish(
      `call:${session.callSid}:events`,
      JSON.stringify({
        type: 'vad_turn_end',
        timestamp: new Date().toISOString(),
      }),
    );

    // Check if we're in IVR mode
    const ivrMode = await this.redis.get(`call:${session.callSid}:ivr:mode`);
    if (ivrMode === 'on') {
      this.logger.debug('IVR mode active; skipping LLM response request.');
      // Still commit the segment to clear the audio buffer, but don't request response
      await this.realtimeClient.commitSegment(session.streamSid);
      return;
    }

    // Only request response if we actually heard meaningful speech
    if (session.heardSpeechThisTurn && session.audioBytesThisTurn > 2000) {
      // ~250ms @ 8kHz u-law (2000 bytes)
      this.logger.debug(
        `Real speech detected (${session.audioBytesThisTurn} bytes), requesting response`,
      );

      // PRE-ALLOCATE transcript sequence number for proper ordering
      try {
        // Get call ID from database for transcript reservation
        const prisma = this.coldStartService.getPrismaClient();
        if (prisma) {
          const call = await prisma.call.findUnique({
            where: { twilioCallSid: session.callSid },
            select: { id: true },
          });

          if (call) {
            // Reserve transcript sequence for this turn
            const reservedSeq = await this.transcriptService.reserveTranscriptTurn(
              call.id,
              SpeakerRole.HUMAN,
              { 
                vadTurnStartTime: session.turnStartTime,
                vadTurnEndTime: Date.now(),
                audioBytes: session.audioBytesThisTurn 
              }
            );
            
            session.reservedTranscriptSeq = reservedSeq;
            
            // Store in Redis for RealtimeClient to retrieve
            await this.redis.set(
              `call:${session.callSid}:transcript:reserved`,
              reservedSeq.toString(),
              300, // 5 minute TTL
            );
            
            this.logger.debug(
              `Reserved transcript seq ${reservedSeq} for call ${session.callSid}`,
            );
          }
        }
      } catch (error) {
        this.logger.error(`Failed to reserve transcript: ${error.message}`);
        // Continue without reservation - will fallback to normal behavior
      }
      
      // Add small delay to ensure all buffered audio is sent to OpenAI
      // At 100ms chunk size, max 1 chunk might still be buffering
      await new Promise((resolve) => setTimeout(resolve, 100));

      // Commit audio segment and request response from OpenAI
      await this.realtimeClient.commitSegment(session.streamSid);
      await this.realtimeClient.requestResponse(session.streamSid, {
        style: 'brief',
      });
    } else {
      // Nothing meaningful captured; don't ask the model to speak
      this.logger.debug(
        `No real speech detected (heard: ${session.heardSpeechThisTurn}, bytes: ${session.audioBytesThisTurn}), discarding segment`,
      );
      // Note: discardSegment method needs to be implemented in realtimeClient
      await this.realtimeClient.commitSegment(session.streamSid);
      // We'll still commit but not request response
    }

    // Reset turn tracking (but keep reservedTranscriptSeq for later use)
    session.heardSpeechThisTurn = false;
    session.audioBytesThisTurn = 0;
  }

  private async checkBargeIn(session: VadSession, rms: number): Promise<void> {
    const now = Date.now();
    
    // Only check Redis every 100ms to reduce latency in audio loop
    if (now - session.lastPlayingCheckTime > 100) {
      const flags = await this.redis.getJson<any>(
        `call:${session.callSid}:flags`,
      );
      
      session.cachedPlayingState = flags?.playing || false;
      session.lastPlayingCheckTime = now;
      
      // If barge-in flag is set or not playing, reset barge-in tracking
      if (!flags || !flags.playing || flags.bargeIn) {
        session.bargeInStartTime = undefined;
        return;
      }
    } else {
      // Use cached state for performance
      if (!session.cachedPlayingState) {
        session.bargeInStartTime = undefined;
        return;
      }
    }

    const bargeInThreshold = session.config.startThreshold * 4.0; // Further increased from 2.5 to 4.0 to prevent false barge-ins

    // Check if user is speaking while bot is playing
    if (rms > bargeInThreshold) {
      // Track barge-in start time for hysteresis
      if (!session.bargeInStartTime) {
        session.bargeInStartTime = now;
        this.logger.debug(
          `Potential barge-in detected, starting hysteresis timer`,
        );
        return; // Don't trigger yet, wait for hysteresis
      }

      // Check if we've exceeded hysteresis duration (200ms)
      if (now - session.bargeInStartTime >= 200) {
        this.logger.log(`⚡ ${new Date().toISOString().slice(11, 23)} BARGE-IN`);

        // Clear any pending silence timer since user is speaking again
        this.clearSilenceTimer(session);

        // Cancel ongoing response
        await this.realtimeClient.cancelResponse(session.streamSid);

        // Publish barge-in command
        await this.redis.publish(`call:${session.callSid}:cmd`, 'barge-in');

        // Update flags - need to fetch current flags to update them
        const currentFlags = await this.redis.getJson<any>(`call:${session.callSid}:flags`) || {};
        currentFlags.bargeIn = true;
        currentFlags.playing = false;
        await this.redis.setJson(`call:${session.callSid}:flags`, currentFlags, 7200);

        // Emit barge-in event
        session.events.emit('barge_in');

        // Publish to events channel
        await this.redis.publish(
          `call:${session.callSid}:events`,
          JSON.stringify({
            type: 'barge_in',
            timestamp: new Date().toISOString(),
          }),
        );
        
        // Reset barge-in timer after triggering
        session.bargeInStartTime = undefined;
      }
    } else {
      // RMS below threshold, reset barge-in tracking
      session.bargeInStartTime = undefined;
    }
  }

  stopSession(streamSid: string): void {
    const session = this.sessions.get(streamSid);
    if (!session) {
      return;
    }

    // Clean up any pending silence timer
    this.clearSilenceTimer(session);

    this.sessions.delete(streamSid);
    this.logger.debug(`Stopped VAD session for stream ${streamSid}`);
  }

  /**
   * Get and consume the reserved transcript sequence for a stream
   * This is called by RealtimeClient when ASR final arrives
   */
  getReservedTranscriptSeq(streamSid: string): number | undefined {
    const session = this.sessions.get(streamSid);
    if (session && session.reservedTranscriptSeq) {
      const seq = session.reservedTranscriptSeq;
      session.reservedTranscriptSeq = undefined; // Clear after use
      return seq;
    }
    return undefined;
  }

  // Event handler registration
  onSpeechStart(streamSid: string, callback: () => void): void {
    const session = this.sessions.get(streamSid);
    if (session) {
      session.events.on('speech_start', callback);
    }
  }

  onTurnEnd(streamSid: string, callback: () => void): void {
    const session = this.sessions.get(streamSid);
    if (session) {
      session.events.on('turn_end', callback);
    }
  }

  onBargeIn(streamSid: string, callback: () => void): void {
    const session = this.sessions.get(streamSid);
    if (session) {
      session.events.on('barge_in', callback);
    }
  }

  // Get current VAD state (for debugging/monitoring)
  getState(streamSid: string): string | undefined {
    return this.sessions.get(streamSid)?.state;
  }

  // Update config on the fly
  updateConfig(streamSid: string, config: Partial<VadConfig>): void {
    const session = this.sessions.get(streamSid);
    if (session) {
      session.config = { ...session.config, ...config };
      this.logger.debug(`Updated VAD config for stream ${streamSid}`);
    }
  }

  // Timer management helpers for turn finalization
  private startSilenceTimer(session: VadSession): void {
    if (session.silenceTimer) {
      clearTimeout(session.silenceTimer);
    }

    const waitMs = session.config.endSilenceMs;

    session.silenceTimer = setTimeout(async () => {
      // Timer is authoritative - if it fires, we finalize the turn
      // Check minimum speech duration before finalizing
      const speechDuration =
        Date.now() - (session.speechStartTime || Date.now());
      if (speechDuration >= session.config.minSpeechMs) {
        this.logger.log(
          `🎯 ${new Date().toISOString().slice(11, 23)} TURN END (${speechDuration}ms)`,
        );

        session.state = 'idle';
        session.speechStartTime = undefined;
        session.silenceStartTime = undefined;
        session.silenceTimer = undefined;

        await this.handleTurnEnd(session);
      } else {
        this.logger.warn(
          `Timer fired but speech too short (${speechDuration}ms < ${session.config.minSpeechMs}ms), treating as noise - this might explain empty transcripts`,
        );
        session.state = 'idle';
        session.speechStartTime = undefined;
        session.silenceStartTime = undefined;
        session.silenceTimer = undefined;
      }
    }, waitMs);
  }

  private clearSilenceTimer(session: VadSession): void {
    if (session.silenceTimer) {
      clearTimeout(session.silenceTimer);
      session.silenceTimer = undefined;
    }
  }
}
