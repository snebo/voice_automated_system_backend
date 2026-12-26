import {
  reduce,
  getInitialState,
  shouldEnterIvrMode,
  isHumanDetected,
  IvrState,
  IvrEvent,
  Goal,
} from '../ivr';

describe('IVR State Machine', () => {
  describe('shouldEnterIvrMode', () => {
    it('should detect IVR cues', () => {
      expect(shouldEnterIvrMode('Press 1 for sales')).toBe(true);
      expect(shouldEnterIvrMode('For billing press 2')).toBe(true);
      expect(shouldEnterIvrMode('Say operator to speak with someone')).toBe(
        true,
      );
      expect(
        shouldEnterIvrMode('Please select from the following options'),
      ).toBe(true);
      expect(shouldEnterIvrMode('Main menu')).toBe(true);
    });

    it('should not detect IVR in normal conversation', () => {
      expect(shouldEnterIvrMode('Hello, how can I help you?')).toBe(false);
      expect(shouldEnterIvrMode('Thank you for calling')).toBe(false);
      expect(shouldEnterIvrMode('My name is John')).toBe(false);
    });
  });

  describe('isHumanDetected', () => {
    it('should detect human greetings', () => {
      expect(isHumanDetected('Hello, this is Sarah speaking')).toBe(true);
      expect(isHumanDetected('Good morning, how can I help you today?')).toBe(
        true,
      );
      expect(
        isHumanDetected("Hi, you're speaking with the billing department"),
      ).toBe(true);
    });

    it('should not detect human in IVR prompts', () => {
      expect(isHumanDetected('Press 1 for sales, press 2 for support')).toBe(
        false,
      );
      expect(isHumanDetected('Say yes to continue')).toBe(false);
      expect(isHumanDetected('For billing press 3')).toBe(false);
    });
  });

  describe('State Transitions', () => {
    it('should transition from Idle to ListeningPrompt on IVR detection', () => {
      const state: IvrState = { type: 'Idle' };
      const event: IvrEvent = {
        kind: 'asr.final',
        text: 'Press 1 for sales, press 2 for support',
      };

      const result = reduce(state, event);

      expect(result.state.type).toBe('ListeningPrompt');
      expect(result.effects).toContainEqual({ do: 'setMode', mode: 'on' });
      expect(result.effects).toContainEqual({
        do: 'capturePrompt',
        text: 'Press 1 for sales, press 2 for support',
      });
    });

    it('should accumulate partial text in ListeningPrompt', () => {
      const state: IvrState = {
        type: 'ListeningPrompt',
        acc: 'Press 1 for sales',
        startedAt: Date.now(),
        lastHeardAt: Date.now(),
      };
      const event: IvrEvent = {
        kind: 'asr.partial',
        text: 'press 2 for support',
      };

      const result = reduce(state, event);

      expect(result.state.type).toBe('ListeningPrompt');
      expect((result.state as any).acc).toBe(
        'Press 1 for sales press 2 for support',
      );
    });

    it('should transition to Deciding on timeout after silence', () => {
      const state: IvrState = {
        type: 'ListeningPrompt',
        acc: 'Press 1 for sales',
        startedAt: Date.now() - 1000, // 1 second ago
        lastHeardAt: Date.now() - 1000,
      };
      const event: IvrEvent = { kind: 'timeout' };

      const result = reduce(state, event);

      expect(result.state.type).toBe('Deciding');
      expect((result.state as any).promptText).toBe('Press 1 for sales');
    });

    it('should transition to SendingDTMF when matching DTMF rule', () => {
      const state: IvrState = {
        type: 'Deciding',
        promptText: 'For billing press 3',
      };
      const goal: Goal = {
        target: 'billing',
        synonyms: ['accounts', 'payment'],
      };

      const result = reduce(state, { kind: 'timeout' }, goal);

      expect(result.state.type).toBe('SendingDTMF');
      expect((result.state as any).digits).toMatch(/w3/);
      expect(result.effects).toContainEqual(
        expect.objectContaining({
          do: 'sendDTMF',
          digits: expect.stringMatching(/w3/),
        }),
      );
    });

    it('should transition to WaitingPrompt after stream restart', () => {
      const state: IvrState = { type: 'SendingDTMF', digits: 'w3' };
      const event: IvrEvent = {
        kind: 'stream.restarted',
        streamSid: 'new-sid',
      };

      const result = reduce(state, event);

      expect(result.state.type).toBe('WaitingPrompt');
      expect((result.state as any).until).toBeGreaterThan(Date.now());
    });

    it('should return to ListeningPrompt after waiting', () => {
      const state: IvrState = {
        type: 'WaitingPrompt',
        until: Date.now() - 100, // past the wait time
      };
      const event: IvrEvent = { kind: 'timeout' };

      const result = reduce(state, event);

      expect(result.state.type).toBe('ListeningPrompt');
    });

    it('should transition to Speaking when matching speech rule', () => {
      const state: IvrState = {
        type: 'Deciding',
        promptText: 'Say operator to speak with someone',
      };
      const goal: Goal = {
        target: 'operator',
        synonyms: ['agent', 'representative'],
      };

      const result = reduce(state, { kind: 'timeout' }, goal);

      expect(result.state.type).toBe('Speaking');
      expect((result.state as any).text).toBe('operator');
      expect(result.effects).toContainEqual({ do: 'speak', text: 'operator' });
    });

    it('should transition to Done on human detection', () => {
      const state: IvrState = {
        type: 'ListeningPrompt',
        acc: '',
        startedAt: Date.now(),
        lastHeardAt: Date.now(),
      };
      const event: IvrEvent = { kind: 'human.detected' };

      const result = reduce(state, event);

      expect(result.state.type).toBe('Done');
      expect((result.state as any).reason).toBe('human_detected');
      expect(result.effects).toContainEqual({ do: 'setMode', mode: 'off' });
    });

    it('should detect human in final ASR and transition to Done', () => {
      const state: IvrState = {
        type: 'ListeningPrompt',
        acc: '',
        startedAt: Date.now(),
        lastHeardAt: Date.now(),
      };
      const event: IvrEvent = {
        kind: 'asr.final',
        text: 'Hello, this is Sarah from billing, how can I help you?',
      };

      const result = reduce(state, event);

      expect(result.state.type).toBe('Done');
      expect((result.state as any).reason).toBe('human_detected');
    });

    it('should handle long prompts by truncating', () => {
      const longText = 'a'.repeat(500);
      const state: IvrState = {
        type: 'ListeningPrompt',
        acc: 'b'.repeat(600),
        startedAt: Date.now(),
        lastHeardAt: Date.now(),
      };
      const event: IvrEvent = { kind: 'asr.partial', text: longText };

      const result = reduce(state, event);

      expect(result.state.type).toBe('Deciding');
    });

    it('should remain in Done state', () => {
      const state: IvrState = { type: 'Done' };
      const event: IvrEvent = { kind: 'asr.final', text: 'anything' };

      const result = reduce(state, event);

      expect(result.state.type).toBe('Done');
      expect(result.effects).toHaveLength(0);
    });
  });

  describe('Effect Generation', () => {
    it('should generate logStep effect with correct data', () => {
      const state: IvrState = {
        type: 'Deciding',
        promptText: 'For billing press 3',
      };
      const goal: Goal = { target: 'billing', synonyms: [] };

      const result = reduce(state, { kind: 'timeout' }, goal);

      const logEffect = result.effects.find((e) => e.do === 'logStep');
      expect(logEffect).toBeDefined();
      expect(logEffect?.step).toMatchObject({
        inputType: 'dtmf',
        inputValue: expect.stringMatching(/w3/),
        promptText: 'For billing press 3',
        matchedRule: expect.any(String),
        decisionScore: expect.any(Number),
      });
    });

    it('should not generate effects when no match found', () => {
      const state: IvrState = {
        type: 'Deciding',
        promptText: 'Welcome to our company',
      };

      const result = reduce(state, { kind: 'timeout' });

      expect(result.state.type).toBe('ListeningPrompt');
      expect(result.effects).toHaveLength(0);
    });
  });

  describe('getInitialState', () => {
    it('should return Idle state', () => {
      const state = getInitialState();
      expect(state.type).toBe('Idle');
    });
  });
});
