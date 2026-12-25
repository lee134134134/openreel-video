import { FFT } from "./fft";
import { WasmFFT, getWasmFFT, initWasmFFT } from "../wasm/fft";

export interface NoiseProfile {
  readonly frequencyBins: Float32Array;
  readonly magnitudes: Float32Array;
  readonly standardDeviations: Float32Array;
  readonly sampleRate: number;
  readonly fftSize: number;
}

export interface NoiseReductionConfig {
  threshold: number;
  reduction: number;
  attack: number;
  release: number;
  smoothing: number;
}

export const DEFAULT_NOISE_REDUCTION_CONFIG: NoiseReductionConfig = {
  threshold: -40,
  reduction: 0.5,
  attack: 10,
  release: 100,
  smoothing: 0.5,
};

export class SpectralNoiseReducer {
  private config: NoiseReductionConfig;
  private noiseProfile: NoiseProfile | null = null;
  private fftSize: number;
  private hopSize: number;
  private fft: FFT | WasmFFT;
  private wasmInitialized: boolean = false;
  /** Reused across frames; computeMagnitudeSpectrum returns the magnitude view. */
  private spectrumBuffers: { real: Float32Array; imag: Float32Array; magnitude: Float32Array } | null = null;
  /** Cached Hann analysis/synthesis window and squared window for overlap-add. */
  private windowValues: Float32Array | null = null;
  private windowSquares: Float32Array | null = null;

  constructor(config: Partial<NoiseReductionConfig> = {}) {
    this.config = { ...DEFAULT_NOISE_REDUCTION_CONFIG, ...config };
    this.fftSize = 2048;
    this.hopSize = this.fftSize / 4;
    this.fft = getWasmFFT(this.fftSize);
    this.initWasm();
  }

  private async initWasm(): Promise<void> {
    if (this.wasmInitialized) return;
    try {
      await initWasmFFT();
      if (this.fft instanceof WasmFFT) {
        await this.fft.ensureWasm();
      }
      this.wasmInitialized = true;
    } catch {
      this.wasmInitialized = false;
    }
  }

  learnNoiseProfile(noiseBuffer: AudioBuffer): NoiseProfile {
    const channelData = noiseBuffer.getChannelData(0);
    const sampleRate = noiseBuffer.sampleRate;
    const numFrames =
      Math.floor((channelData.length - this.fftSize) / this.hopSize) + 1;

    if (numFrames < 1) {
      throw new Error("Noise sample too short for analysis");
    }

    const halfFFT = this.fftSize / 2;
    const magnitudeSum = new Float32Array(halfFFT);
    const magnitudeSumSq = new Float32Array(halfFFT);

    // Analyze each frame
    for (let frame = 0; frame < numFrames; frame++) {
      const start = frame * this.hopSize;
      const frameData = this.extractFrame(channelData, start);
      const magnitudes = this.computeMagnitudeSpectrum(frameData);

      for (let i = 0; i < halfFFT; i++) {
        magnitudeSum[i] += magnitudes[i];
        magnitudeSumSq[i] += magnitudes[i] * magnitudes[i];
      }
    }
    const meanMagnitudes = new Float32Array(halfFFT);
    const stdMagnitudes = new Float32Array(halfFFT);

    for (let i = 0; i < halfFFT; i++) {
      meanMagnitudes[i] = magnitudeSum[i] / numFrames;
      const variance =
        magnitudeSumSq[i] / numFrames - meanMagnitudes[i] * meanMagnitudes[i];
      stdMagnitudes[i] = Math.sqrt(Math.max(0, variance));
    }
    const frequencyBins = new Float32Array(halfFFT);
    const binWidth = sampleRate / this.fftSize;
    for (let i = 0; i < halfFFT; i++) {
      frequencyBins[i] = i * binWidth;
    }

    this.noiseProfile = {
      frequencyBins,
      magnitudes: meanMagnitudes,
      standardDeviations: stdMagnitudes,
      sampleRate,
      fftSize: this.fftSize,
    };

    return this.noiseProfile;
  }

  getNoiseProfile(): NoiseProfile | null {
    return this.noiseProfile;
  }

  setNoiseProfile(profile: NoiseProfile): void {
    this.noiseProfile = profile;
    if (this.fftSize !== profile.fftSize) {
      this.fftSize = profile.fftSize;
      this.hopSize = this.fftSize / 4;
      this.fft = getWasmFFT(this.fftSize);
      this.initWasm();
    }
  }

  async processBuffer(
    inputBuffer: AudioBuffer,
    context: BaseAudioContext,
  ): Promise<AudioBuffer> {
    if (!this.noiseProfile) {
      throw new Error("No noise profile set. Call learnNoiseProfile() first.");
    }

    const numChannels = inputBuffer.numberOfChannels;
    const outputBuffer = context.createBuffer(
      numChannels,
      inputBuffer.length,
      inputBuffer.sampleRate,
    );

    for (let channel = 0; channel < numChannels; channel++) {
      const inputData = inputBuffer.getChannelData(channel);
      const outputData = outputBuffer.getChannelData(channel);
      this.processChannel(inputData, outputData);
    }

    return outputBuffer;
  }

  private processChannel(input: Float32Array, output: Float32Array): void {
    const numFrames = Math.max(
      1,
      Math.ceil(Math.max(0, input.length - this.fftSize) / this.hopSize) + 1,
    );
    output.fill(0);
    this.ensureWindows();
    const window = this.windowValues!;
    const windowSq = this.windowSquares!;
    const fftSize = this.fftSize;
    const half = fftSize >> 1;
    const profile = this.noiseProfile;
    const hasProfile = Boolean(profile);
    const thresholdLinear = Math.pow(10, this.config.threshold / 20);
    const overSubtraction = 1 + this.config.reduction;
    const floorScale = (1 - this.config.reduction) * thresholdLinear;
    const smoothing = this.config.smoothing;
    const invSmoothing = 1 - smoothing;
    const noiseMagnitudes = profile?.magnitudes;
    const noiseStds = profile?.standardDeviations;

    // Overlap-add buffers and reusable FFT scratch (allocated once per channel
    // instead of once per frame / per FFT stage).
    const overlapBuffer = new Float32Array(input.length);
    const normalizationBuffer = new Float32Array(input.length);
    const frameData = new Float32Array(fftSize);
    const real = new Float32Array(fftSize);
    const imag = new Float32Array(fftSize);
    const reconstructed = new Float32Array(fftSize);

    for (let frame = 0; frame < numFrames; frame++) {
      const start = frame * this.hopSize;
      for (let i = 0; i < fftSize; i++) {
        const idx = start + i;
        frameData[i] = (idx < input.length ? input[idx] : 0) * window[i];
      }

      this.fft.forwardInto(frameData, real, imag);

      // Apply the spectral-subtraction gain directly to the complex bins.
      // This is mathematically identical to magnitude → phase → magnitude/phase
      // reconstruction, but avoids atan2/cos/sin per bin (the dominant cost).
      if (hasProfile) {
        for (let i = 0; i < half; i++) {
          const r = real[i];
          const im = imag[i];
          const mag = Math.sqrt(r * r + im * im);
          const noiseMag = noiseMagnitudes![i] || 0;
          const noiseStd = noiseStds![i] || 0;
          const subtracted = mag - overSubtraction * (noiseMag + noiseStd);
          const floor = noiseMag * floorScale;
          const smoothed = subtracted > floor ? subtracted : floor;
          const processed = smoothed * invSmoothing + mag * smoothing;
          const gain = mag > 1e-12 ? processed / mag : 0;
          real[i] = r * gain;
          imag[i] = im * gain;
        }
        // Hermitian mirror for the inverse transform; Nyquist bin stays zero
        // to match the previous magnitude/phase reconstruction.
        for (let i = 1; i < half; i++) {
          real[fftSize - i] = real[i];
          imag[fftSize - i] = -imag[i];
        }
        real[half] = 0;
        imag[half] = 0;
      }

      this.fft.inverseInto(real, imag, reconstructed);
      for (let i = 0; i < fftSize; i++) {
        reconstructed[i] *= window[i];
      }

      // Overlap-add
      const copyLength = Math.min(fftSize, overlapBuffer.length - start);
      for (let i = 0; i < copyLength; i++) {
        const outputIndex = start + i;
        overlapBuffer[outputIndex] += reconstructed[i];
        normalizationBuffer[outputIndex] += windowSq[i];
      }
    }

    for (let i = 0; i < output.length; i++) {
      const normalization = normalizationBuffer[i];
      output[i] =
        normalization > 1e-6 ? overlapBuffer[i] / normalization : input[i];
    }
  }

  private ensureWindows(): void {
    if (this.windowValues && this.windowValues.length === this.fftSize) return;
    const window = new Float32Array(this.fftSize);
    const squares = new Float32Array(this.fftSize);
    const denominator = this.fftSize - 1;
    for (let i = 0; i < this.fftSize; i++) {
      const value = 0.5 * (1 - Math.cos((2 * Math.PI * i) / denominator));
      window[i] = value;
      squares[i] = value * value;
    }
    this.windowValues = window;
    this.windowSquares = squares;
  }

  private extractFrame(input: Float32Array, start: number): Float32Array {
    this.ensureWindows();
    const window = this.windowValues!;
    const frame = new Float32Array(this.fftSize);

    for (let i = 0; i < this.fftSize; i++) {
      const idx = start + i;
      const sample = idx < input.length ? input[idx] : 0;
      frame[i] = sample * window[i];
    }

    return frame;
  }

  private getSpectrumBuffers(): { real: Float32Array; imag: Float32Array; magnitude: Float32Array } {
    const half = this.fftSize / 2;
    if (
      !this.spectrumBuffers ||
      this.spectrumBuffers.real.length !== this.fftSize ||
      this.spectrumBuffers.magnitude.length !== half
    ) {
      this.spectrumBuffers = {
        real: new Float32Array(this.fftSize),
        imag: new Float32Array(this.fftSize),
        magnitude: new Float32Array(half),
      };
    }
    return this.spectrumBuffers;
  }

  /**
   * Returns a buffer owned by this instance, valid until the next call.
   * Callers must consume it immediately (all current call sites do).
   */
  private computeMagnitudeSpectrum(frame: Float32Array): Float32Array {
    const buffers = this.getSpectrumBuffers();
    this.fft.forwardInto(frame, buffers.real, buffers.imag);
    this.fft.getMagnitudeInto(buffers.real, buffers.imag, buffers.magnitude);
    return buffers.magnitude;
  }



  setConfig(config: Partial<NoiseReductionConfig>): void {
    this.config = { ...this.config, ...config };
  }

  getConfig(): NoiseReductionConfig {
    return { ...this.config };
  }
}

export function detectNoiseSegments(
  buffer: AudioBuffer,
  threshold: number = -50,
  minDuration: number = 0.5,
): Array<{ start: number; end: number }> {
  const channelData = buffer.getChannelData(0);
  const sampleRate = buffer.sampleRate;
  const thresholdLinear = Math.pow(10, threshold / 20);
  const windowSize = Math.floor(sampleRate * 0.05); // 50ms windows

  const segments: Array<{ start: number; end: number }> = [];
  let segmentStart: number | null = null;

  for (let i = 0; i < channelData.length; i += windowSize) {
    const end = Math.min(i + windowSize, channelData.length);
    let sumSquares = 0;
    for (let j = i; j < end; j++) {
      sumSquares += channelData[j] * channelData[j];
    }
    const rms = Math.sqrt(sumSquares / (end - i));

    const isQuiet = rms < thresholdLinear;
    const currentTime = i / sampleRate;

    if (isQuiet && segmentStart === null) {
      segmentStart = currentTime;
    } else if (!isQuiet && segmentStart !== null) {
      const duration = currentTime - segmentStart;
      if (duration >= minDuration) {
        segments.push({ start: segmentStart, end: currentTime });
      }
      segmentStart = null;
    }
  }
  if (segmentStart !== null) {
    const duration = buffer.duration - segmentStart;
    if (duration >= minDuration) {
      segments.push({ start: segmentStart, end: buffer.duration });
    }
  }

  return segments;
}

export function extractAudioSegment(
  buffer: AudioBuffer,
  start: number,
  end: number,
  context: BaseAudioContext,
): AudioBuffer {
  const startSample = Math.floor(start * buffer.sampleRate);
  const endSample = Math.floor(end * buffer.sampleRate);
  const length = endSample - startSample;

  const extracted = context.createBuffer(
    buffer.numberOfChannels,
    length,
    buffer.sampleRate,
  );

  for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
    const sourceData = buffer.getChannelData(channel);
    const destData = extracted.getChannelData(channel);

    for (let i = 0; i < length; i++) {
      destData[i] = sourceData[startSample + i] || 0;
    }
  }

  return extracted;
}

export async function autoLearnNoiseProfile(
  buffer: AudioBuffer,
  context: BaseAudioContext,
): Promise<NoiseProfile | null> {
  const segments = detectNoiseSegments(buffer, -50, 0.5);

  let noiseSegmentBuffer: AudioBuffer | null = null;

  if (segments.length > 0) {
    const longestSegment = segments.reduce((longest, current) => {
      const currentDuration = current.end - current.start;
      const longestDuration = longest.end - longest.start;
      return currentDuration > longestDuration ? current : longest;
    });
    noiseSegmentBuffer = extractAudioSegment(
      buffer,
      longestSegment.start,
      longestSegment.end,
      context,
    );
  } else {
    const quietest = findQuietestContiguousWindow(buffer, 0.5);
    if (!quietest) {
      return null;
    }
    if (!isLikelyNoiseOnly(buffer, quietest)) {
      return null;
    }
    noiseSegmentBuffer = extractAudioSegment(
      buffer,
      quietest.start,
      quietest.end,
      context,
    );
  }

  const reducer = new SpectralNoiseReducer();
  return reducer.learnNoiseProfile(noiseSegmentBuffer);
}

function findQuietestContiguousWindow(
  buffer: AudioBuffer,
  minDuration: number,
): { start: number; end: number } | null {
  const channelData = buffer.getChannelData(0);
  const sampleRate = buffer.sampleRate;
  const windowSize = Math.floor(sampleRate * 0.05);
  const minWindows = Math.max(1, Math.ceil(minDuration / 0.05));
  const totalWindows = Math.floor(channelData.length / windowSize);

  if (totalWindows < minWindows) {
    return null;
  }

  const rmsValues: number[] = new Array(totalWindows);
  for (let w = 0; w < totalWindows; w++) {
    const start = w * windowSize;
    const end = start + windowSize;
    let sumSquares = 0;
    for (let i = start; i < end; i++) {
      sumSquares += channelData[i] * channelData[i];
    }
    rmsValues[w] = Math.sqrt(sumSquares / windowSize);
  }

  let bestStart = 0;
  let bestSum = Infinity;
  let runningSum = 0;
  for (let i = 0; i < minWindows; i++) {
    runningSum += rmsValues[i];
  }
  bestSum = runningSum;
  for (let i = minWindows; i < totalWindows; i++) {
    runningSum += rmsValues[i] - rmsValues[i - minWindows];
    if (runningSum < bestSum) {
      bestSum = runningSum;
      bestStart = i - minWindows + 1;
    }
  }

  return {
    start: (bestStart * windowSize) / sampleRate,
    end: ((bestStart + minWindows) * windowSize) / sampleRate,
  };
}

function isLikelyNoiseOnly(
  buffer: AudioBuffer,
  range: { start: number; end: number },
): boolean {
  const channelData = buffer.getChannelData(0);
  const sampleRate = buffer.sampleRate;
  const startSample = Math.floor(range.start * sampleRate);
  const endSample = Math.floor(range.end * sampleRate);
  const totalSamples = channelData.length;

  let segmentSumSquares = 0;
  for (let i = startSample; i < endSample; i++) {
    segmentSumSquares += channelData[i] * channelData[i];
  }
  const segmentRms = Math.sqrt(segmentSumSquares / (endSample - startSample));

  let totalSumSquares = 0;
  for (let i = 0; i < totalSamples; i++) {
    totalSumSquares += channelData[i] * channelData[i];
  }
  const totalRms = Math.sqrt(totalSumSquares / totalSamples);

  if (totalRms <= 0) {
    return false;
  }

  return segmentRms <= totalRms * 0.4;
}
