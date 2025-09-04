import { Injectable, Logger } from '@nestjs/common';
import {
  TwilioClearEvent,
  TwilioMediaOutEvent,
} from './interfaces/twilio.interfaces';
import { RedisService } from './redis.service';

interface PlayerLoop {
  callSid: string;
  streamSid: string;
  ws: WebSocket;
  isRunning: boolean;
  intervalId?: NodeJS.Timeout;
}

@Injectable()
export class TtsPlayerService {
  private readonly logger = new Logger(TtsPlayerService.name);
  private playerLoops = new Map<string, PlayerLoop>();

  constructor(private readonly redis: RedisService) {}

  async playLoop(
    callSid: string,
    streamSid: string,
    ws: WebSocket,
  ): Promise<void> {
    if (this.playerLoops.has(streamSid)) {
      this.logger.warn(`Player loop already exists for stream ${streamSid}`);
      return;
    }

    const loop: PlayerLoop = {
      callSid,
      streamSid,
      ws,
      isRunning: true,
    };

    this.playerLoops.set(streamSid, loop);

    this.logger.debug(`Starting TTS player loop for stream ${streamSid}`);

    // Subscribe to command channel for barge-in and other commands
    await this.redis.subscribe(`call:${callSid}:cmd`, (channel, message) => {
      (async () => {
        if (message === 'barge-in' || message === 'clear') {
          await this.clear(streamSid, ws);
        } else if (message === 'hangup') {
          this.stopLoop(streamSid);
        }
      })().catch((err) => {
        // log errors so they don’t get swallowed
        console.error('Redis handler error:', err);
      });
    });

    // Main playback loop - runs at 50 fps (20ms intervals)
    const playbackLoop = async () => {
      if (!loop.isRunning) {
        return;
      }

      try {
        // Check WebSocket state BEFORE consuming from queue to avoid losing chunks
        if (ws.readyState !== ws.OPEN) {
          this.logger.warn(`WebSocket not open for stream ${streamSid}, stopping loop`);
          this.stopLoop(streamSid);
          return;
        }

        // Pop next chunk from queue only if WebSocket is ready
        const queueKey = `call:${callSid}:tts:q`;
        
        // Process exactly 1 chunk per iteration to match realtime playback rate
        // This prevents over-draining which causes audio gaps
        let chunksProcessed = 0;
        const maxChunksPerIteration = 1;
        
        while (chunksProcessed < maxChunksPerIteration) {
          let chunk;
          
          try {
            chunk = await this.redis.lpop(queueKey);
          } catch (error) {
            this.logger.error(`Redis lpop failed for stream ${streamSid}: ${error.message}`);
            break; // Exit while loop on error
          }

          if (chunk) {
            try {
              // Send media frame to Twilio - WebSocket state already verified
              const mediaMessage: TwilioMediaOutEvent = {
                event: 'media',
                streamSid,
                media: {
                  payload: chunk, // Already base64 encoded μ-law
                },
              };

              ws.send(JSON.stringify(mediaMessage));
              chunksProcessed++;
            } catch (error) {
              this.logger.error(`Failed to send WebSocket message for stream ${streamSid}: ${error.message}`);
              break; // Exit while loop on send error
            }
          } else {
            // No more chunks in queue, exit while loop
            break;
          }
        }
        
        // After processing chunks, check if queue is empty
        if (chunksProcessed === 0) {
          // Queue is empty, check if we should mark playing as false
          try {
            const flags = await this.redis.getJson<any>(`call:${callSid}:flags`);
            if (flags && flags.playing) {
              // Check if queue has been empty for a bit (avoid flapping)
              const queueLength = await this.redis.llen(queueKey);
              if (queueLength === 0) {
                flags.playing = false;
                await this.redis.setJson(`call:${callSid}:flags`, flags, 7200);
                // Removed frequent playing flag logging
              }
            }
          } catch (error) {
            this.logger.error(`Redis flag operations failed for call ${callSid}: ${error.message}`);
            // Continue without updating flags to avoid stopping playback
          }
        }
      } catch (error) {
        this.logger.error(
          `Error in playback loop for stream ${streamSid}:`,
          error,
        );
      }
    };

    // Run loop at 50 fps (20ms intervals)
    loop.intervalId = setInterval(playbackLoop, 20);

    // Also run once immediately
    await playbackLoop();
  }

  async clear(streamSid: string, ws: WebSocket): Promise<void> {
    const loop = this.playerLoops.get(streamSid);
    if (!loop) {
      return;
    }

    // Check if we should actually clear or if it's a false barge-in
    const queueKey = `call:${loop.callSid}:tts:q`;
    const queueLength = await this.redis.llen(queueKey);
    
    // If queue has significant audio remaining (>10 frames = >200ms), be more cautious
    if (queueLength > 10) {
      this.logger.warn(`Barge-in triggered with ${queueLength} audio frames remaining - potential false trigger`);
      // Still clear but log for debugging
    }

    this.logger.debug(`Clearing audio for stream ${streamSid} (${queueLength} frames)`);

    // Send clear event to Twilio
    const clearMessage: TwilioClearEvent = {
      event: 'clear',
      streamSid,
    };

    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(clearMessage));
    }

    // Clear the TTS queue
    await this.redis.del(queueKey);

    // Update flags
    const flags = await this.redis.getJson<any>(`call:${loop.callSid}:flags`);
    if (flags) {
      flags.playing = false;
      await this.redis.setJson(`call:${loop.callSid}:flags`, flags, 7200);
    }

    this.logger.debug(
      `Cleared TTS queue and sent clear event for stream ${streamSid}`,
    );
  }

  stopLoop(streamSid: string): void {
    const loop = this.playerLoops.get(streamSid);
    if (!loop) {
      return;
    }

    this.logger.debug(`Stopping TTS player loop for stream ${streamSid}`);

    loop.isRunning = false;

    if (loop.intervalId) {
      clearInterval(loop.intervalId);
    }

    // Unsubscribe from Redis channels
    this.redis.unsubscribe(`call:${loop.callSid}:cmd`).catch((err) => {
      this.logger.error(`Error unsubscribing from Redis: ${err.message}`);
    });

    this.playerLoops.delete(streamSid);
  }

  // Stop all loops for a specific call (useful during stream switches)
  stopLoopsForCall(callSid: string): void {
    let stoppedCount = 0;
    for (const [streamSid, loop] of this.playerLoops.entries()) {
      if (loop.callSid === callSid) {
        this.stopLoop(streamSid);
        stoppedCount++;
      }
    }
    if (stoppedCount > 0) {
      this.logger.log(
        `Stopped ${stoppedCount} TTS player loop(s) for call ${callSid}`,
      );
    }
  }

  // Utility to check if a stream is actively playing
  async isPlaying(streamSid: string): Promise<boolean> {
    const loop = this.playerLoops.get(streamSid);
    if (!loop) {
      return false;
    }

    const flags = await this.redis.getJson<any>(`call:${loop.callSid}:flags`);
    return flags?.playing || false;
  }

  // Get queue length for monitoring
  async getQueueLength(callSid: string): Promise<number> {
    const queueKey = `call:${callSid}:tts:q`;
    return this.redis.llen(queueKey);
  }

  // Manual queue management (for testing or recovery)
  async addToQueue(callSid: string, audioBase64: string): Promise<void> {
    const queueKey = `call:${callSid}:tts:q`;
    const queueLength = await this.redis.llen(queueKey);

    // Enforce backpressure
    if (queueLength < 40) {
      await this.redis.rpush(queueKey, audioBase64);
    } else {
      this.logger.warn(`TTS queue full for call ${callSid}, dropping frame`);
    }
  }
}
