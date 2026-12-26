export interface Goal {
  target: string;
  synonyms: string[];
}

export type IvrState =
  | { type: 'Idle' }
  | {
      type: 'ListeningPrompt';
      acc: string;
      startedAt: number;
      lastHeardAt: number;
    }
  | { type: 'Deciding'; promptText: string }
  | { type: 'SendingDTMF'; digits: string }
  | { type: 'WaitingPrompt'; until: number }
  | { type: 'Speaking'; text: string; until: number }
  | { type: 'Done'; reason?: string };

export type IvrEvent =
  | { kind: 'asr.partial'; text: string }
  | { kind: 'asr.final'; text: string }
  | { kind: 'timeout' }
  | { kind: 'stream.restarted'; streamSid: string }
  | { kind: 'human.detected' }
  | { kind: 'dtmf.inbound'; digit: string }
  | { kind: 'error'; message: string };

export type IvrEffect =
  | { do: 'sendDTMF'; digits: string }
  | { do: 'speak'; text: string }
  | { do: 'wait'; ms: number }
  | { do: 'capturePrompt'; text: string }
  | { do: 'logStep'; step: any }
  | { do: 'setMode'; mode: 'on' | 'off' };

export const PROMPT_SILENCE_TIMEOUT_MS = 500;
export const WAIT_AFTER_DTMF_MS = 800;
export const WAIT_AFTER_SPEAK_MS = 500;
const MAX_PROMPT_LENGTH = 1000;

function detectIvrCues(text: string): boolean {
  const ivrPatterns = [
    /press\s+\d/i,
    /for\s+\w+\s+press/i,
    /press\s+\d+\s+for/i,
    /say\s+\w+/i,
    /to\s+reach\s+\w+/i,
    /if you know your party's extension/i,
    /please select from the following/i,
    /main menu/i,
    /dial\s+it\s+at\s+any\s+time/i,
    /extension.*dial/i,
    /for.*support.*press/i,
    /for.*sales.*press/i,
    /for.*billing.*press/i,
  ];
  return ivrPatterns.some((pattern) => pattern.test(text));
}

function detectHumanGreeting(text: string): boolean {
  const humanPatterns = [
    /^(hello|hi|hey|good\s+(morning|afternoon|evening))\b/i,
    /\b(this is|you'?re speaking with)\b/i,
    /\bhow (can|may) I (help|assist)\b/i,
  ];

  const hasMenuConstructs = /press\s+\d|say\s+\w+|for\s+\w+\s+press/i.test(
    text,
  );

  return (
    !hasMenuConstructs && humanPatterns.some((pattern) => pattern.test(text))
  );
}

export function reduce(
  state: IvrState,
  event: IvrEvent,
  goal?: Goal,
  now: number = Date.now(),
): { state: IvrState; effects: IvrEffect[] } {
  const effects: IvrEffect[] = [];

  switch (state.type) {
    case 'Idle':
      if (event.kind === 'asr.final' && detectIvrCues(event.text)) {
        effects.push({ do: 'setMode', mode: 'on' });
        effects.push({ do: 'capturePrompt', text: event.text });
        return {
          state: {
            type: 'ListeningPrompt',
            acc: event.text,
            startedAt: now,
            lastHeardAt: now,
          },
          effects,
        };
      }
      return { state, effects };

    case 'ListeningPrompt':
      if (event.kind === 'human.detected') {
        effects.push({ do: 'setMode', mode: 'off' });
        effects.push({
          do: 'logStep',
          step: { inputType: 'system', inputValue: 'human_detected' },
        });
        return {
          state: { type: 'Done', reason: 'human_detected' },
          effects,
        };
      }

      if (event.kind === 'asr.partial') {
        const newAcc = state.acc + ' ' + event.text;
        if (newAcc.length > MAX_PROMPT_LENGTH) {
          return {
            state: { type: 'Deciding', promptText: state.acc },
            effects,
          };
        }
        return {
          state: { ...state, acc: newAcc.trim(), lastHeardAt: now },
          effects,
        };
      }

      if (event.kind === 'asr.final') {
        const newAcc = state.acc + ' ' + event.text;

        if (detectHumanGreeting(newAcc)) {
          effects.push({ do: 'setMode', mode: 'off' });
          effects.push({
            do: 'logStep',
            step: { inputType: 'system', inputValue: 'human_detected' },
          });
          return {
            state: { type: 'Done', reason: 'human_detected' },
            effects,
          };
        }

        return {
          state: { ...state, acc: newAcc.trim(), lastHeardAt: now },
          effects,
        };
      }

      if (
        event.kind === 'timeout' &&
        now - state.lastHeardAt >= PROMPT_SILENCE_TIMEOUT_MS
      ) {
        if (state.acc.trim()) {
          return {
            state: { type: 'Deciding', promptText: state.acc },
            effects,
          };
        }
        return { state, effects };
      }

      return { state, effects };

    case 'Deciding':
      const { matchPrompt } = require('./ivr-matcher');
      const match = matchPrompt(state.promptText, goal);

      if (match.action === 'DTMF' && match.value) {
        effects.push({
          do: 'logStep',
          step: {
            inputType: 'dtmf',
            inputValue: match.value,
            promptText: state.promptText,
            matchedRule: match.ruleKey,
            decisionScore: match.score,
          },
        });
        effects.push({ do: 'sendDTMF', digits: match.value });
        return {
          state: { type: 'SendingDTMF', digits: match.value },
          effects,
        };
      }

      if (match.action === 'SPEAK' && match.value) {
        effects.push({
          do: 'logStep',
          step: {
            inputType: 'speech',
            inputValue: match.value,
            promptText: state.promptText,
            matchedRule: match.ruleKey,
            decisionScore: match.score,
          },
        });
        effects.push({ do: 'speak', text: match.value });
        return {
          state: { type: 'Speaking', text: match.value, until: now + 2000 },
          effects,
        };
      }

      return {
        state: {
          type: 'ListeningPrompt',
          acc: '',
          startedAt: now,
          lastHeardAt: now,
        },
        effects,
      };

    case 'SendingDTMF':
      if (event.kind === 'stream.restarted') {
        return {
          state: { type: 'WaitingPrompt', until: now + WAIT_AFTER_DTMF_MS },
          effects,
        };
      }
      return { state, effects };

    case 'WaitingPrompt':
      if (event.kind === 'timeout' && now >= state.until) {
        return {
          state: {
            type: 'ListeningPrompt',
            acc: '',
            startedAt: now,
            lastHeardAt: now,
          },
          effects,
        };
      }
      return { state, effects };

    case 'Speaking':
      if (event.kind === 'timeout' && now >= state.until) {
        effects.push({ do: 'wait', ms: WAIT_AFTER_SPEAK_MS });
        return {
          state: { type: 'WaitingPrompt', until: now + WAIT_AFTER_SPEAK_MS },
          effects,
        };
      }
      return { state, effects };

    case 'Done':
      return { state, effects };

    default:
      return { state, effects };
  }
}

export function getInitialState(): IvrState {
  return { type: 'Idle' };
}

export function shouldEnterIvrMode(text: string): boolean {
  return detectIvrCues(text);
}

export function isHumanDetected(text: string): boolean {
  return detectHumanGreeting(text);
}
