import { Logger } from '@nestjs/common';

const logger = new Logger('AudioConverter');

/**
 * Audio conversion utilities for Twilio PCMU ↔ OpenAI PCM16
 * Handles format conversion and sample rate conversion between 8kHz and 24kHz
 */

// μ-law decompression table (8-bit μ-law to 16-bit linear PCM)
const MULAW_TO_LINEAR = new Int16Array(256);
const LINEAR_TO_MULAW = new Uint8Array(65536);

// Initialize μ-law conversion tables with correct algorithm
function initializeMulawTables() {
  // μ-law decompression: convert 8-bit μ-law to 16-bit linear
  // Using the standard ITU-T G.711 μ-law algorithm
  for (let i = 0; i < 256; i++) {
    const mulaw = ~i;
    const sign = mulaw & 0x80;
    const exponent = (mulaw >> 4) & 0x07;
    const mantissa = mulaw & 0x0F;
    
    let sample = ((mantissa << 3) + 0x84) << exponent;
    sample = sample - 0x84;
    
    MULAW_TO_LINEAR[i] = sign ? -sample : sample;
  }

  // μ-law compression: convert 16-bit linear to 8-bit μ-law
  for (let i = 0; i < 65536; i++) {
    const sample = i - 32768; // Convert to signed
    const sign = sample < 0 ? 0x80 : 0x00;
    const magnitude = Math.abs(sample);
    
    let compressed = sign;
    if (magnitude >= 0x8000) compressed |= 0x7F;
    else {
      let exp = 7;
      for (let mask = 0x4000; mask && !(magnitude & mask); mask >>= 1, exp--);
      compressed |= (exp << 4) | ((magnitude >> (exp + 3)) & 0x0F);
    }
    
    LINEAR_TO_MULAW[i] = ~compressed;
  }
}

// Initialize tables on module load
initializeMulawTables();

/**
 * Convert PCMU (μ-law) 8kHz to PCM16 24kHz
 * Twilio sends 160 bytes (20ms) of PCMU data
 * Output should be 960 samples (1920 bytes) of PCM16 at 24kHz
 */
export function pcmuToPcm16_24k(pcmuData: Buffer): Buffer {
  try {
    // Validate input size (should be 160 bytes for 20ms at 8kHz)
    if (pcmuData.length !== 160) {
      logger.warn(`Unexpected PCMU buffer size: ${pcmuData.length} (expected 160)`);
    }
    
    // Step 1: Convert PCMU to linear PCM16 at 8kHz (160 samples)
    const linearSamples = new Int16Array(pcmuData.length);
    for (let i = 0; i < pcmuData.length; i++) {
      linearSamples[i] = MULAW_TO_LINEAR[pcmuData[i]];
    }

    // Step 2: Upsample from 8kHz to 24kHz (3x interpolation)
    // Use cubic interpolation for better audio quality
    const upsampledSamples = new Int16Array(linearSamples.length * 3);
    
    for (let i = 0; i < linearSamples.length - 1; i++) {
      const current = linearSamples[i];
      const next = linearSamples[i + 1];
      
      // Direct copy of original sample
      upsampledSamples[i * 3] = current;
      
      // Better interpolation with smoothing
      const diff = next - current;
      upsampledSamples[i * 3 + 1] = Math.round(current + diff * 0.33);
      upsampledSamples[i * 3 + 2] = Math.round(current + diff * 0.67);
    }
    
    // Handle last sample properly
    const lastSample = linearSamples[linearSamples.length - 1];
    const lastIndex = (linearSamples.length - 1) * 3;
    upsampledSamples[lastIndex] = lastSample;
    upsampledSamples[lastIndex + 1] = lastSample;
    upsampledSamples[lastIndex + 2] = lastSample;

    // Step 3: Convert to Buffer with explicit little-endian format for OpenAI
    const result = Buffer.alloc(upsampledSamples.length * 2);
    for (let i = 0; i < upsampledSamples.length; i++) {
      result.writeInt16LE(upsampledSamples[i], i * 2);
    }
    AudioQualityMonitor.logConversionSuccess(pcmuData.length, result.length);
    AudioQualityMonitor.logStatsIfNeeded();
    return result;
  } catch (error) {
    logger.error(`PCMU to PCM16 conversion failed: ${error}`);
    AudioQualityMonitor.logConversionError();
    // Return silence on error
    return Buffer.alloc(960 * 2, 0); // 960 samples * 2 bytes per sample
  }
}

/**
 * Convert PCM16 24kHz to PCMU (μ-law) 8kHz  
 * OpenAI sends PCM16 data at 24kHz
 * Output should be PCMU data at 8kHz for Twilio
 */
export function pcm16_24kToPcmu(pcm16Data: Buffer): Buffer {
  try {
    // Step 1: Convert buffer to Int16Array with proper little-endian reading
    const samples = new Int16Array(pcm16Data.length / 2);
    for (let i = 0; i < samples.length; i++) {
      samples[i] = pcm16Data.readInt16LE(i * 2);
    }
    
    // Step 2: Downsample from 24kHz to 8kHz (1:3 decimation)
    // Use anti-aliasing filter to reduce artifacts
    const downsampledSamples = new Int16Array(Math.floor(samples.length / 3));
    for (let i = 0; i < downsampledSamples.length; i++) {
      const baseIndex = i * 3;
      // Average 3 samples to reduce aliasing
      const avg = (samples[baseIndex] + 
                   (samples[baseIndex + 1] || 0) + 
                   (samples[baseIndex + 2] || 0)) / 3;
      downsampledSamples[i] = Math.round(avg);
    }

    // Step 3: Convert linear PCM16 to PCMU
    const pcmuData = Buffer.alloc(downsampledSamples.length);
    for (let i = 0; i < downsampledSamples.length; i++) {
      const sample = downsampledSamples[i] + 32768; // Convert to unsigned
      pcmuData[i] = LINEAR_TO_MULAW[sample];
    }

    AudioQualityMonitor.logConversionSuccess(pcm16Data.length, pcmuData.length);
    AudioQualityMonitor.logStatsIfNeeded();
    return pcmuData;
  } catch (error) {
    logger.error(`PCM16 to PCMU conversion failed: ${error}`);
    AudioQualityMonitor.logConversionError();
    // Return silence on error  
    const frameSize = Math.floor(pcm16Data.length / 6); // Approximate downsampled size
    return Buffer.alloc(frameSize || 160, 0xFF); // μ-law silence
  }
}

/**
 * Generate silence frames for different formats
 */
export const SILENCE_FRAMES = {
  // PCMU silence: 160 bytes of μ-law silence (0xFF)
  PCMU_8K: Buffer.alloc(160, 0xFF).toString('base64'),
  
  // PCM16 silence at 8kHz: 160 samples (320 bytes) of 16-bit silence
  PCM16_8K: Buffer.alloc(160 * 2, 0).toString('base64'),
  
  // PCM16 silence at 24kHz: 960 samples (1920 bytes) of 16-bit silence
  PCM16_24K: Buffer.alloc(960 * 2, 0).toString('base64'),
};

/**
 * Validate audio buffer sizes
 */
export function validateAudioBuffer(buffer: Buffer, expectedFormat: 'pcmu_8k' | 'pcm16_24k'): boolean {
  const expectedSizes = {
    pcmu_8k: 160,        // 160 bytes for 20ms at 8kHz
    pcm16_24k: 1920,     // 960 samples * 2 bytes for 20ms at 24kHz
  };
  
  const expectedSize = expectedSizes[expectedFormat];
  const isValid = buffer.length === expectedSize;
  
  if (!isValid) {
    logger.warn(`Audio buffer size mismatch: expected ${expectedSize}, got ${buffer.length} for ${expectedFormat}`);
  }
  
  return isValid;
}

/**
 * Audio quality metrics and testing utilities
 */
export class AudioQualityMonitor {
  private static conversionStats = {
    totalFramesProcessed: 0,
    conversionErrors: 0,
    averageInputSize: 0,
    averageOutputSize: 0,
  };

  static logConversionSuccess(inputSize: number, outputSize: number) {
    this.conversionStats.totalFramesProcessed++;
    this.conversionStats.averageInputSize = 
      (this.conversionStats.averageInputSize * (this.conversionStats.totalFramesProcessed - 1) + inputSize) / 
      this.conversionStats.totalFramesProcessed;
    this.conversionStats.averageOutputSize = 
      (this.conversionStats.averageOutputSize * (this.conversionStats.totalFramesProcessed - 1) + outputSize) / 
      this.conversionStats.totalFramesProcessed;
  }

  static logConversionError() {
    this.conversionStats.conversionErrors++;
  }

  static getStats() {
    return {
      ...this.conversionStats,
      errorRate: this.conversionStats.totalFramesProcessed > 0 ? 
        this.conversionStats.conversionErrors / this.conversionStats.totalFramesProcessed : 0,
    };
  }

  static logStatsIfNeeded() {
    // Log stats every 1000 frames
    if (this.conversionStats.totalFramesProcessed % 1000 === 0 && this.conversionStats.totalFramesProcessed > 0) {
      const stats = this.getStats();
      logger.log(
        `📊 [AUDIO] Quality Stats: ${stats.totalFramesProcessed} frames processed, ` +
        `${(stats.errorRate * 100).toFixed(2)}% error rate, ` +
        `avg sizes: ${stats.averageInputSize.toFixed(0)}→${stats.averageOutputSize.toFixed(0)} bytes`
      );
    }
  }
}