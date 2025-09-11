import { Logger } from '@nestjs/common';

const logger = new Logger('AudioUtils');

const ULAW_BIAS = 0x84;
const ULAW_CLIP = 32635;

const uLawEncodeTable = new Uint8Array([
  0, 0, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 4, 4,
  4, 4, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5,
  5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
  6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6,
  6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
]);

/**
 * Convert PCM16 audio to μ-law encoding
 * @param pcm16 Int16Array containing PCM16 samples
 * @returns Buffer containing μ-law encoded audio
 */
export function pcm16ToMuLaw(pcm16: Int16Array): Buffer {
  const muLawBuffer = Buffer.alloc(pcm16.length);

  for (let i = 0; i < pcm16.length; i++) {
    let sample = pcm16[i];
    const sign = (sample >> 8) & 0x80;

    if (sign !== 0) {
      sample = -sample;
    }

    if (sample > ULAW_CLIP) {
      sample = ULAW_CLIP;
    }

    sample = sample + ULAW_BIAS;
    const exponent = uLawEncodeTable[(sample >> 7) & 0xff];
    const mantissa = (sample >> (exponent + 3)) & 0x0f;
    muLawBuffer[i] = ~(sign | (exponent << 4) | mantissa);
  }

  return muLawBuffer;
}

/**
 * Simple decimation resampling from 16kHz to 8kHz
 * @param pcm16k Int16Array at 16kHz sample rate
 * @returns Int16Array at 8kHz sample rate
 */
export function resample16kTo8k(pcm16k: Int16Array): Int16Array {
  const pcm8k = new Int16Array(Math.floor(pcm16k.length / 2));

  for (let i = 0; i < pcm8k.length; i++) {
    // Take every other sample (simple decimation)
    pcm8k[i] = pcm16k[i * 2];
  }

  return pcm8k;
}

/**
 * Calculate RMS (Root Mean Square) energy of audio samples
 * @param samples PCM16 samples
 * @returns RMS energy value
 */
export function calculateRMS(samples: Int16Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    const normalized = samples[i] / 32768.0; // Normalize to [-1, 1]
    sum += normalized * normalized;
  }
  return Math.sqrt(sum / samples.length);
}