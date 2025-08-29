import {
  base64MuLawToPCM16,
  calculateRMS,
  generateSilencePCM16,
  muLawToPCM16,
  pcm16ToBase64MuLaw,
  pcm16ToMuLaw,
  resample16kTo8k,
  resample8kTo16k,
} from './audio-utils';

describe('AudioUtils', () => {
  describe('μ-law conversion', () => {
    it('should convert μ-law to PCM16 and back with acceptable fidelity', () => {
      // Generate test signal: 1kHz sine wave at 8kHz sample rate
      const sampleRate = 8000;
      const frequency = 1000;
      const duration = 0.1; // 100ms
      const numSamples = Math.floor(sampleRate * duration);

      const originalPcm = new Int16Array(numSamples);
      for (let i = 0; i < numSamples; i++) {
        const t = i / sampleRate;
        const amplitude = 16000; // About half of max int16
        originalPcm[i] = Math.round(
          amplitude * Math.sin(2 * Math.PI * frequency * t),
        );
      }

      // Convert PCM16 -> μ-law -> PCM16
      const muLaw = pcm16ToMuLaw(originalPcm);
      const decodedPcm = muLawToPCM16(muLaw);

      // Calculate SNR (Signal-to-Noise Ratio)
      let signalPower = 0;
      let noisePower = 0;

      for (let i = 0; i < originalPcm.length; i++) {
        const signal = originalPcm[i];
        const noise = originalPcm[i] - decodedPcm[i];
        signalPower += signal * signal;
        noisePower += noise * noise;
      }

      const snrDb = 10 * Math.log10(signalPower / noisePower);

      // μ-law should provide ~30-38 dB SNR for typical signals
      expect(snrDb).toBeGreaterThan(30);

      // Check that arrays are same length
      expect(decodedPcm.length).toBe(originalPcm.length);
    });

    it('should handle silence correctly', () => {
      const silencePcm = new Int16Array(160); // 20ms at 8kHz
      const muLaw = pcm16ToMuLaw(silencePcm);
      const decodedPcm = muLawToPCM16(muLaw);

      // All samples should be very close to zero (within quantization error)
      for (let i = 0; i < decodedPcm.length; i++) {
        expect(Math.abs(decodedPcm[i])).toBeLessThan(10);
      }
    });

    it('should handle maximum values without overflow', () => {
      const maxPcm = new Int16Array([32767, -32768, 16000, -16000]);
      const muLaw = pcm16ToMuLaw(maxPcm);
      const decodedPcm = muLawToPCM16(muLaw);

      // Check that values are within reasonable range after conversion
      for (let i = 0; i < decodedPcm.length; i++) {
        expect(decodedPcm[i]).toBeGreaterThan(-32768);
        expect(decodedPcm[i]).toBeLessThan(32768);
      }
    });
  });

  describe('resampling', () => {
    it('should resample from 8kHz to 16kHz correctly', () => {
      const pcm8k = new Int16Array([100, 200, 300, 400]);
      const pcm16k = resample8kTo16k(pcm8k);

      // Output should have double the samples
      expect(pcm16k.length).toBe(pcm8k.length * 2);

      // Check interpolation
      expect(pcm16k[0]).toBe(100); // First sample unchanged
      expect(pcm16k[1]).toBe(150); // Interpolated between 100 and 200
      expect(pcm16k[2]).toBe(200); // Second original sample
      expect(pcm16k[3]).toBe(250); // Interpolated between 200 and 300
    });

    it('should resample from 16kHz to 8kHz correctly', () => {
      const pcm16k = new Int16Array([100, 150, 200, 250, 300, 350, 400, 450]);
      const pcm8k = resample16kTo8k(pcm16k);

      // Output should have half the samples
      expect(pcm8k.length).toBe(Math.floor(pcm16k.length / 2));

      // Check decimation (takes every other sample)
      expect(pcm8k[0]).toBe(100);
      expect(pcm8k[1]).toBe(200);
      expect(pcm8k[2]).toBe(300);
      expect(pcm8k[3]).toBe(400);
    });

    it('should maintain signal integrity through resample round-trip', () => {
      const original8k = new Int16Array([1000, 2000, 3000, 4000, 5000]);
      const upsampled = resample8kTo16k(original8k);
      const downsampled = resample16kTo8k(upsampled);

      // After round-trip, should have same length
      expect(downsampled.length).toBe(original8k.length);

      // Values should be identical (decimation takes original samples)
      for (let i = 0; i < original8k.length; i++) {
        expect(downsampled[i]).toBe(original8k[i]);
      }
    });
  });

  describe('RMS calculation', () => {
    it('should calculate RMS correctly for known signals', () => {
      // DC signal at half scale
      const dcSignal = new Int16Array(100);
      dcSignal.fill(16384); // Half of max positive
      const rmsdc = calculateRMS(dcSignal);
      expect(rmsdc).toBeCloseTo(0.5, 2);

      // Full scale sine wave has RMS = amplitude / sqrt(2)
      const sineSignal = new Int16Array(800);
      for (let i = 0; i < sineSignal.length; i++) {
        sineSignal[i] = Math.round(32767 * Math.sin((2 * Math.PI * i) / 8));
      }
      const rmsSine = calculateRMS(sineSignal);
      expect(rmsSine).toBeCloseTo(1.0 / Math.sqrt(2), 1);
    });

    it('should return 0 for silence', () => {
      const silence = new Int16Array(160);
      const rms = calculateRMS(silence);
      expect(rms).toBe(0);
    });
  });

  describe('base64 helpers', () => {
    it('should convert between base64 μ-law and PCM16', () => {
      // Create test PCM data
      const originalPcm = new Int16Array([1000, -1000, 2000, -2000]);

      // Convert to base64 μ-law
      const base64MuLaw = pcm16ToBase64MuLaw(originalPcm);

      // Convert back to PCM16
      const decodedPcm = base64MuLawToPCM16(base64MuLaw);

      // Check lengths match
      expect(decodedPcm.length).toBe(originalPcm.length);

      // Values should be close (within μ-law quantization error)
      for (let i = 0; i < originalPcm.length; i++) {
        const error = Math.abs(originalPcm[i] - decodedPcm[i]);
        const relativeError = error / Math.abs(originalPcm[i]);
        expect(relativeError).toBeLessThan(0.1); // Less than 10% error
      }
    });
  });

  describe('silence generation', () => {
    it('should generate correct length silence at 8kHz', () => {
      const silence20ms = generateSilencePCM16(20, 8000);
      expect(silence20ms.length).toBe(160); // 8000 * 0.02

      const silence100ms = generateSilencePCM16(100, 8000);
      expect(silence100ms.length).toBe(800); // 8000 * 0.1
    });

    it('should generate correct length silence at 16kHz', () => {
      const silence20ms = generateSilencePCM16(20, 16000);
      expect(silence20ms.length).toBe(320); // 16000 * 0.02
    });

    it('should generate actual silence (all zeros)', () => {
      const silence = generateSilencePCM16(50, 8000);
      for (let i = 0; i < silence.length; i++) {
        expect(silence[i]).toBe(0);
      }
    });
  });

  describe('frame assembly', () => {
    it('should assemble multiple 20ms frames correctly', () => {
      const frameSize = 160; // 20ms at 8kHz
      const numFrames = 50;
      const frames: Int16Array[] = [];

      // Create 50 frames with incrementing values
      for (let i = 0; i < numFrames; i++) {
        const frame = new Int16Array(frameSize);
        frame.fill(i);
        frames[i] = frame;
      }

      // Concatenate frames
      const totalLength = numFrames * frameSize;
      const assembled = new Int16Array(totalLength);
      for (let i = 0; i < numFrames; i++) {
        assembled.set(frames[i], i * frameSize);
      }

      // Verify total length
      expect(assembled.length).toBe(50 * 160); // 8000 samples = 1 second

      // Verify values
      for (let i = 0; i < numFrames; i++) {
        const frameStart = i * frameSize;
        expect(assembled[frameStart]).toBe(i);
      }
    });
  });
});
