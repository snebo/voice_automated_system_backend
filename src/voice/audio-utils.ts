import { Logger } from '@nestjs/common';

const logger = new Logger('AudioUtils');

const ULAW_BIAS = 0x84;
const ULAW_CLIP = 32635;

const uLawDecodeTable = new Int16Array([
  -32124, -31100, -30076, -29052, -28028, -27004, -25980, -24956, -23932,
  -22908, -21884, -20860, -19836, -18812, -17788, -16764, -15996, -15484,
  -14972, -14460, -13948, -13436, -12924, -12412, -11900, -11388, -10876,
  -10364, -9852, -9340, -8828, -8316, -7932, -7676, -7420, -7164, -6908, -6652,
  -6396, -6140, -5884, -5628, -5372, -5116, -4860, -4604, -4348, -4092, -3900,
  -3772, -3644, -3516, -3388, -3260, -3132, -3004, -2876, -2748, -2620, -2492,
  -2364, -2236, -2108, -1980, -1884, -1820, -1756, -1692, -1628, -1564, -1500,
  -1436, -1372, -1308, -1244, -1180, -1116, -1052, -988, -924, -876, -844, -812,
  -780, -748, -716, -684, -652, -620, -588, -556, -524, -492, -460, -428, -396,
  -372, -356, -340, -324, -308, -292, -276, -260, -244, -228, -212, -196, -180,
  -164, -148, -132, -120, -112, -104, -96, -88, -80, -72, -64, -56, -48, -40,
  -32, -24, -16, -8, -1, 32124, 31100, 30076, 29052, 28028, 27004, 25980, 24956,
  23932, 22908, 21884, 20860, 19836, 18812, 17788, 16764, 15996, 15484, 14972,
  14460, 13948, 13436, 12924, 12412, 11900, 11388, 10876, 10364, 9852, 9340,
  8828, 8316, 7932, 7676, 7420, 7164, 6908, 6652, 6396, 6140, 5884, 5628, 5372,
  5116, 4860, 4604, 4348, 4092, 3900, 3772, 3644, 3516, 3388, 3260, 3132, 3004,
  2876, 2748, 2620, 2492, 2364, 2236, 2108, 1980, 1884, 1820, 1756, 1692, 1628,
  1564, 1500, 1436, 1372, 1308, 1244, 1180, 1116, 1052, 988, 924, 876, 844, 812,
  780, 748, 716, 684, 652, 620, 588, 556, 524, 492, 460, 428, 396, 372, 356,
  340, 324, 308, 292, 276, 260, 244, 228, 212, 196, 180, 164, 148, 132, 120,
  112, 104, 96, 88, 80, 72, 64, 56, 48, 40, 32, 24, 16, 8, 0,
]);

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
 * Convert μ-law encoded audio to PCM16
 * @param muLawBuffer Buffer containing μ-law encoded audio
 * @returns Int16Array containing PCM16 samples
 */
export function muLawToPCM16(muLawBuffer: Buffer): Int16Array {
  const pcmSamples = new Int16Array(muLawBuffer.length);

  for (let i = 0; i < muLawBuffer.length; i++) {
    pcmSamples[i] = uLawDecodeTable[muLawBuffer[i]];
  }

  return pcmSamples;
}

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
 * Simple linear interpolation resampling from 8kHz to 16kHz
 * @param pcm8k Int16Array at 8kHz sample rate
 * @returns Int16Array at 16kHz sample rate
 */
export function resample8kTo16k(pcm8k: Int16Array): Int16Array {
  const pcm16k = new Int16Array(pcm8k.length * 2);

  for (let i = 0; i < pcm8k.length - 1; i++) {
    pcm16k[i * 2] = pcm8k[i];
    // Linear interpolation between samples
    pcm16k[i * 2 + 1] = Math.round((pcm8k[i] + pcm8k[i + 1]) / 2);
  }

  // Handle last sample
  pcm16k[pcm16k.length - 2] = pcm8k[pcm8k.length - 1];
  pcm16k[pcm16k.length - 1] = pcm8k[pcm8k.length - 1];

  return pcm16k;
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

/**
 * Convert base64 encoded μ-law to PCM16
 * @param base64 Base64 encoded μ-law audio
 * @returns PCM16 samples
 */
export function base64MuLawToPCM16(base64: string): Int16Array {
  const muLawBuffer = Buffer.from(base64, 'base64');
  return muLawToPCM16(muLawBuffer);
}

/**
 * Convert PCM16 to base64 encoded μ-law
 * @param pcm16 PCM16 samples
 * @returns Base64 encoded μ-law audio
 */
export function pcm16ToBase64MuLaw(pcm16: Int16Array): string {
  const muLawBuffer = pcm16ToMuLaw(pcm16);
  return muLawBuffer.toString('base64');
}

/**
 * Generate silence PCM16 samples
 * @param durationMs Duration in milliseconds
 * @param sampleRate Sample rate (default 8000)
 * @returns PCM16 silence samples
 */
export function generateSilencePCM16(
  durationMs: number,
  sampleRate: number = 8000,
): Int16Array {
  const numSamples = Math.floor((sampleRate * durationMs) / 1000);
  return new Int16Array(numSamples);
}
