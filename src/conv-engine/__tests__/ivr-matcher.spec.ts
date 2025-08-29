import { matchPrompt, buildDigits } from '../ivr-matcher';
import { Goal } from '../ivr';

describe('IVR Matcher', () => {
  describe('matchPrompt', () => {
    describe('DTMF matching', () => {
      it('should match basic press digit patterns', () => {
        const result = matchPrompt('Press 1 for sales');
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w1');
        expect(result.ruleKey).toBe('press_digit_generic');
      });

      it('should match department-specific patterns', () => {
        const result = matchPrompt('For billing press 3');
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w3');
        expect(result.ruleKey).toBe('billing_press');
      });

      it('should match operator patterns', () => {
        const result = matchPrompt('To reach the operator press 0');
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w0');
        expect(result.ruleKey).toBe('operator_press');
      });

      it('should match appointments pattern', () => {
        const result = matchPrompt('For appointments press 1');
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w1');
        expect(result.ruleKey).toBe('appointments_press');
      });

      it('should match pharmacy pattern', () => {
        const result = matchPrompt('For pharmacy press 4');
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w4');
        expect(result.ruleKey).toBe('pharmacy_press');
      });

      it('should match pound and star keys', () => {
        let result = matchPrompt('Press pound to continue');
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w#');
        
        result = matchPrompt('Press star to go back');
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w*');
      });
    });

    describe('Speech matching', () => {
      it('should match say operator pattern', () => {
        const result = matchPrompt('Say operator to speak with someone');
        expect(result.action).toBe('SPEAK');
        expect(result.value).toBe('operator');
        expect(result.ruleKey).toBe('say_operator');
      });

      it('should match say representative', () => {
        const result = matchPrompt('Say representative for assistance');
        expect(result.action).toBe('SPEAK');
        expect(result.value).toBe('representative');
      });

      it('should match yes/no patterns', () => {
        const result = matchPrompt('Say yes to continue');
        expect(result.action).toBe('SPEAK');
        expect(result.value).toBe('yes');
        expect(result.ruleKey).toBe('say_yes_no');
      });
    });

    describe('Goal-aware scoring', () => {
      it('should prefer matches aligned with goal', () => {
        const prompt = 'Press 1 for sales, press 2 for billing, press 3 for support';
        const goal: Goal = { target: 'billing', synonyms: ['accounts', 'payment'] };
        
        const result = matchPrompt(prompt, goal);
        
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w2');
        expect(result.score).toBeGreaterThan(0.5);
      });

      it('should score exact goal matches highest', () => {
        const prompt = 'For billing press 2';
        const goal: Goal = { target: 'billing', synonyms: [] };
        
        const result = matchPrompt(prompt, goal);
        
        expect(result.score).toBeGreaterThanOrEqual(0.9);
      });

      it('should score synonym matches well', () => {
        const prompt = 'For accounts payable press 2';
        const goal: Goal = { target: 'billing', synonyms: ['accounts payable', 'payments'] };
        
        const result = matchPrompt(prompt, goal);
        
        expect(result.score).toBeGreaterThanOrEqual(0.7);
      });

      it('should score unrelated matches low', () => {
        const prompt = 'For technical support press 4';
        const goal: Goal = { target: 'billing', synonyms: ['payment'] };
        
        const result = matchPrompt(prompt, goal);
        
        expect(result.score).toBeLessThan(0.5);
      });

      it('should not match when score too low with goal', () => {
        const prompt = 'Press 1 for emergency';
        const goal: Goal = { target: 'billing', synonyms: [] };
        
        const result = matchPrompt(prompt, goal);
        
        // Should match but with low score due to goal mismatch
        if (result.action) {
          expect(result.score).toBeLessThan(0.5);
        }
      });
    });

    describe('Complex prompt handling', () => {
      it('should handle multi-sentence prompts', () => {
        const prompt = 'Welcome to our system. Press 1 for sales. Press 2 for support.';
        
        const result = matchPrompt(prompt);
        
        expect(result.action).toBe('DTMF');
        expect(['w1', 'w2']).toContain(result.value);
      });

      it('should handle prompts with both DTMF and speech options', () => {
        const prompt = 'Press 1 or say sales for the sales department';
        
        const result = matchPrompt(prompt);
        
        // Should prefer DTMF
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w1');
      });

      it('should normalize whitespace in prompts', () => {
        const prompt = '  Press    1    for     sales  ';
        
        const result = matchPrompt(prompt);
        
        expect(result.action).toBe('DTMF');
        expect(result.value).toBe('w1');
      });
    });

    describe('No match scenarios', () => {
      it('should return null action for non-IVR text', () => {
        const result = matchPrompt('Hello, how can I help you today?');
        
        expect(result.action).toBeNull();
        expect(result.score).toBe(0);
      });

      it('should return null for greeting text', () => {
        const result = matchPrompt('Thank you for calling ACME Corporation');
        
        expect(result.action).toBeNull();
      });
    });
  });

  describe('buildDigits', () => {
    it('should add default wait prefix', () => {
      const result = buildDigits({ digits: '1' });
      expect(result).toBe('w1');
    });

    it('should add multiple waits for longer delays', () => {
      const result = buildDigits({ waitMs: 1000, digits: '2' });
      expect(result).toBe('ww2');
    });

    it('should add suffix when provided', () => {
      const result = buildDigits({ digits: '3', suffix: '#' });
      expect(result).toBe('w3#');
    });

    it('should handle all options together', () => {
      const result = buildDigits({ waitMs: 1500, digits: '456', suffix: '#' });
      expect(result).toBe('www456#');
    });

    it('should handle zero wait time', () => {
      const result = buildDigits({ waitMs: 0, digits: '1' });
      expect(result).toBe('1');
    });
  });
});