import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis.service';
import { TwilioService } from './twilio.service';
import { IvrLoggerService } from './ivr-logger.service';
import { TextToSpeechService } from './text-to-speech.service';
import { TranscriptService } from './transcript.service';
import {
  IvrState,
  IvrEvent,
  IvrEffect,
  Goal,
  reduce,
  getInitialState,
  shouldEnterIvrMode,
  isHumanDetected,
  PROMPT_SILENCE_TIMEOUT_MS,
  WAIT_AFTER_DTMF_MS,
  WAIT_AFTER_SPEAK_MS,
} from '../../conv-engine/ivr';

@Injectable()
export class IvrOrchestratorService {
  private readonly logger = new Logger(IvrOrchestratorService.name);
  private readonly timeoutHandles = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly redis: RedisService,
    private readonly twilio: TwilioService,
    private readonly ivrLogger: IvrLoggerService,
    private readonly tts: TextToSpeechService,
    private readonly transcriptService: TranscriptService,
  ) {}

  async handleAsrPartial(
    callSid: string,
    callId: string,
    text: string,
  ): Promise<void> {
    const mode = await this.getIvrMode(callSid);

    if (mode === 'off') {
      if (shouldEnterIvrMode(text)) {
        await this.enterIvrMode(callSid);
        await this.handleEvent(callSid, callId, { kind: 'asr.final', text });
      }
      return;
    }

    // Track last partial to detect if partials are cumulative or incremental
    const lastPartialKey = `call:${callSid}:ivr:lastPartial`;
    const lastPartial = (await this.redis.get(lastPartialKey)) || '';

    let deltaText = text;

    // Check if this partial appears to be cumulative (contains the previous partial)
    if (lastPartial && text.startsWith(lastPartial)) {
      // It's cumulative - extract only the new part
      deltaText = text.slice(lastPartial.length).trim();
      this.logger.debug(
        `Detected cumulative partial, extracted delta: "${deltaText}"`,
      );
    }

    // Store current partial for next comparison
    await this.redis.setex(lastPartialKey, 60, text);

    // Only process if there's actual new content
    if (deltaText) {
      await this.handleEvent(callSid, callId, {
        kind: 'asr.partial',
        text: deltaText,
      });
    }
  }

  async handleAsrFinal(
    callSid: string,
    callId: string,
    text: string,
  ): Promise<void> {
    const mode = await this.getIvrMode(callSid);

    this.logger.debug(`ASR Final: "${text}" (IVR mode: ${mode})`);

    // Clear the partial tracker since we have a final transcript
    await this.redis.del(`call:${callSid}:ivr:lastPartial`);

    if (mode === 'off') {
      if (shouldEnterIvrMode(text)) {
        this.logger.log(`🤖 IVR detected in: "${text}" - entering IVR mode`);
        await this.enterIvrMode(callSid);
        await this.handleEvent(callSid, callId, { kind: 'asr.final', text });
      } else {
        this.logger.debug(`No IVR cues detected in: "${text}"`);
      }
      return;
    }

    if (isHumanDetected(text)) {
      this.logger.log(`👤 Human detected in: "${text}" - exiting IVR mode`);
      await this.handleEvent(callSid, callId, { kind: 'human.detected' });
      return;
    }

    await this.handleEvent(callSid, callId, { kind: 'asr.final', text });
  }

  async handleDtmfInbound(
    callSid: string,
    callId: string,
    digit: string,
  ): Promise<void> {
    await this.ivrLogger.logStep({
      callSid,
      callId,
      inputType: 'dtmf',
      inputValue: digit,
    });

    await this.handleEvent(callSid, callId, { kind: 'dtmf.inbound', digit });
  }

  async handleStreamRestart(
    callSid: string,
    callId: string,
    newStreamSid: string,
  ): Promise<void> {
    const expectingRestart = await this.redis.get(
      `call:${callSid}:ivr:expectingRestart`,
    );

    if (expectingRestart === '1') {
      await this.redis.del(`call:${callSid}:ivr:expectingRestart`);
      await this.redis.setex(`call:${callSid}:streamSid`, 7200, newStreamSid);
      await this.handleEvent(callSid, callId, {
        kind: 'stream.restarted',
        streamSid: newStreamSid,
      });
    }
  }

  async handleTimeout(callSid: string, callId: string): Promise<void> {
    await this.handleEvent(callSid, callId, { kind: 'timeout' });
  }

  private async handleEvent(
    callSid: string,
    callId: string,
    event: IvrEvent,
  ): Promise<void> {
    try {
      const state = await this.loadState(callSid);
      const goal = await this.loadGoal(callSid);

      const { state: nextState, effects } = reduce(state, event, goal);

      for (const effect of effects) {
        await this.executeEffect(callSid, callId, effect);
      }

      await this.saveState(callSid, nextState);

      // The reducer picks a menu option on the event after it enters
      // Deciding. Do that now, or the call waits for more speech.
      if (nextState.type === 'Deciding' && state.type !== 'Deciding') {
        await this.handleEvent(callSid, callId, { kind: 'timeout' });
        return;
      }

      // Schedule appropriate timer for the new state
      this.scheduleNextTimer(callSid, callId, nextState);

      // Special case: if we're still in ListeningPrompt and received ASR events,
      // reschedule the timeout since lastHeardAt was refreshed
      if (
        state.type === 'ListeningPrompt' &&
        nextState.type === 'ListeningPrompt' &&
        (event.kind === 'asr.partial' || event.kind === 'asr.final')
      ) {
        this.scheduleTimeout(callSid, callId, PROMPT_SILENCE_TIMEOUT_MS);
        this.logger.debug(
          `Rescheduled ListeningPrompt timeout after ASR event: ${event.kind}`,
        );
      }

      this.logger.debug(
        `IVR state transition: ${state.type} -> ${nextState.type} on event ${event.kind}`,
      );
    } catch (error) {
      this.logger.error(
        `Error handling IVR event: ${error.message}`,
        error.stack,
      );
      await this.handleEvent(callSid, callId, {
        kind: 'error',
        message: error.message,
      });
    }
  }

  private async executeEffect(
    callSid: string,
    callId: string,
    effect: IvrEffect,
  ): Promise<void> {
    switch (effect.do) {
      case 'sendDTMF':
        await this.sendDtmf(callSid, effect.digits);
        break;

      case 'speak':
        await this.speak(callSid, effect.text);
        break;

      case 'wait':
        await new Promise((resolve) => setTimeout(resolve, effect.ms));
        break;

      case 'capturePrompt':
        await this.redis.setex(
          `call:${callSid}:ivr:lastPrompt`,
          300,
          effect.text,
        );

        // Add IVR transcript for captured prompts
        await this.transcriptService.addIvrTranscript(callId, effect.text, {
          source: 'prompt_capture',
          callSid,
        });
        break;

      case 'logStep':
        await this.ivrLogger.logStep({
          callSid,
          callId,
          ...effect.step,
        });
        break;

      case 'setMode':
        await this.setIvrMode(callSid, effect.mode);
        break;
    }
  }

  private async sendDtmf(callSid: string, digits: string): Promise<void> {
    this.logger.log(`Sending DTMF digits: ${digits} for call ${callSid}`);
    await this.twilio.sendDigitsAndReconnect(callSid, digits);
  }

  private async speak(callSid: string, text: string): Promise<void> {
    this.logger.log(`Speaking text: "${text}" for call ${callSid}`);
    const ulaw8k = await this.tts.synthesizeForIvr(text);

    // Push μ-law 8kHz frames into the queue (20ms frames = 160 bytes @ 8kHz)
    const bytesPerFrame = 160;
    const queueKey = `call:${callSid}:tts:q`;

    for (let i = 0; i < ulaw8k.length; i += bytesPerFrame) {
      const frame = ulaw8k.subarray(i, i + bytesPerFrame);
      await this.redis.rpush(queueKey, frame.toString('base64'));
    }

    // Optional: cap queue length to prevent memory issues (keep last 15 seconds = 750 frames)
    const queueLength = await this.redis.llen(queueKey);
    if (queueLength > 750) {
      const excessFrames = queueLength - 750;
      await this.redis.ltrim(queueKey, excessFrames, -1);
      this.logger.warn(`Queue was too long, trimmed ${excessFrames} frames`);
    }

    this.logger.debug(
      `Pushed ${Math.ceil(ulaw8k.length / bytesPerFrame)} audio frames to queue`,
    );
  }

  private async loadState(callSid: string): Promise<IvrState> {
    const stateJson = await this.redis.get(`call:${callSid}:ivr:state`);
    if (stateJson) {
      return JSON.parse(stateJson);
    }
    return getInitialState();
  }

  private async saveState(callSid: string, state: IvrState): Promise<void> {
    await this.redis.setex(
      `call:${callSid}:ivr:state`,
      7200,
      JSON.stringify(state),
    );
  }

  private async loadGoal(callSid: string): Promise<Goal | undefined> {
    const goalJson = await this.redis.get(`call:${callSid}:ivr:goal`);
    if (goalJson) {
      return JSON.parse(goalJson);
    }
    return undefined;
  }

  async setGoal(callSid: string, goal: Goal): Promise<void> {
    await this.redis.setex(
      `call:${callSid}:ivr:goal`,
      7200,
      JSON.stringify(goal),
    );
  }

  private async getIvrMode(callSid: string): Promise<'on' | 'off'> {
    const mode = await this.redis.get(`call:${callSid}:ivr:mode`);
    return mode === 'on' ? 'on' : 'off';
  }

  private async setIvrMode(callSid: string, mode: 'on' | 'off'): Promise<void> {
    if (mode === 'on') {
      await this.redis.setex(`call:${callSid}:ivr:mode`, 7200, mode);
      this.logger.log(`IVR mode activated for call ${callSid}`);
    } else {
      await this.redis.del(`call:${callSid}:ivr:mode`);
      this.logger.log(`IVR mode deactivated for call ${callSid}`);
    }

    await this.redis.publish(
      `call:${callSid}:events`,
      JSON.stringify({
        event: mode === 'on' ? 'entered_ivr' : 'exited_ivr',
        timestamp: new Date().toISOString(),
      }),
    );
  }

  private async enterIvrMode(callSid: string): Promise<void> {
    await this.setIvrMode(callSid, 'on');
    const initialState = getInitialState();
    await this.saveState(callSid, initialState);

    // Check if goal was already set during call initiation
    const existingGoal = await this.loadGoal(callSid);

    if (!existingGoal) {
      // Set a default goal if none was provided
      const defaultGoal = {
        target: 'support',
        synonyms: ['help', 'assistance', 'customer service'],
      };
      await this.setGoal(callSid, defaultGoal);
      this.logger.log(`Set default IVR goal: ${JSON.stringify(defaultGoal)}`);
    } else {
      this.logger.log(
        `Using existing IVR goal: ${JSON.stringify(existingGoal)}`,
      );
    }

    // Schedule timer for initial state (Idle - no timer needed)
    // Timer will be scheduled when first event transitions to another state
    this.clearTimeout(callSid);
  }

  private scheduleTimeout(callSid: string, callId: string, ms: number): void {
    this.clearTimeout(callSid);

    const handle = setTimeout(() => {
      this.handleTimeout(callSid, callId).catch((error) => {
        this.logger.error(`Error in timeout handler: ${error.message}`);
      });
      this.timeoutHandles.delete(callSid);
    }, ms);

    this.timeoutHandles.set(callSid, handle);
  }

  private scheduleNextTimer(
    callSid: string,
    callId: string,
    state: IvrState,
  ): void {
    switch (state.type) {
      case 'ListeningPrompt':
        // Schedule timeout for trailing silence detection
        this.scheduleTimeout(callSid, callId, PROMPT_SILENCE_TIMEOUT_MS);
        this.logger.debug(
          `Scheduled ListeningPrompt timeout: ${PROMPT_SILENCE_TIMEOUT_MS}ms`,
        );
        break;

      case 'WaitingPrompt':
        // Schedule timeout based on state.until timestamp
        const waitMs = Math.max(1, (state as any).until - Date.now());
        this.scheduleTimeout(callSid, callId, waitMs);
        this.logger.debug(`Scheduled WaitingPrompt timeout: ${waitMs}ms`);
        break;

      case 'Speaking':
        // Schedule timeout based on state.until timestamp
        const speakMs = Math.max(1, (state as any).until - Date.now());
        this.scheduleTimeout(callSid, callId, speakMs);
        this.logger.debug(`Scheduled Speaking timeout: ${speakMs}ms`);
        break;

      default:
        // Clear timeout for other states (Idle, Deciding, SendingDTMF, Done)
        this.clearTimeout(callSid);
        this.logger.debug(`Cleared timeout for state: ${state.type}`);
    }
  }

  private clearTimeout(callSid: string): void {
    const handle = this.timeoutHandles.get(callSid);
    if (handle) {
      clearTimeout(handle);
      this.timeoutHandles.delete(callSid);
    }
  }

  async cleanup(callSid: string): Promise<void> {
    this.clearTimeout(callSid);
    const keys = [
      `call:${callSid}:ivr:mode`,
      `call:${callSid}:ivr:state`,
      `call:${callSid}:ivr:goal`,
      `call:${callSid}:ivr:lastPrompt`,
      `call:${callSid}:ivr:lastPartial`,
      `call:${callSid}:ivr:expectingRestart`,
    ];
    await this.redis.del(keys);
  }
}
