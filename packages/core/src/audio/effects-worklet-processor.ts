export const EFFECTS_WORKLET_NAME = "openreel-effects-processor";

export interface EffectWorkletParams {
  bypass: boolean;
  gain: number;
  compressorEnabled: boolean;
  compressorThreshold: number;
  compressorRatio: number;
  compressorAttack: number;
  compressorRelease: number;
  eqEnabled: boolean;
  eqLowGain: number;
  eqMidGain: number;
  eqHighGain: number;
}

export const DEFAULT_EFFECT_WORKLET_PARAMS: EffectWorkletParams = {
  bypass: false,
  gain: 1.0,
  compressorEnabled: false,
  compressorThreshold: -24,
  compressorRatio: 4,
  compressorAttack: 0.003,
  compressorRelease: 0.25,
  eqEnabled: false,
  eqLowGain: 0,
  eqMidGain: 0,
  eqHighGain: 0,
};

export const effectsWorkletCode = `
class OpenreelEffectsProcessor extends AudioWorkletProcessor {
 constructor(options) {
 super();

 this.bypass = false;
 this.gain = 1.0;

 this.compressorEnabled = false;
 this.compressorThreshold = -24;
 this.compressorRatio = 4;
 this.compressorAttack = 0.003;
 this.compressorRelease = 0.25;
 this.compressorEnvelope = 0;

 this.eqEnabled = false;
 this.eqLowGain = 0;
 this.eqMidGain = 0;
 this.eqHighGain = 0;

 this.lowpassState = [0, 0];
 this.highpassState = [0, 0];
 this.bandpassState = [0, 0];

 this.port.onmessage = (event) => {
 const { type, params } = event.data;
 if (type === 'updateParams') {
 this.updateParams(params);
 }
 };
 }

 updateParams(params) {
 if (params.bypass !== undefined) this.bypass = params.bypass;
 if (params.gain !== undefined) this.gain = params.gain;
 if (params.compressorEnabled !== undefined) this.compressorEnabled = params.compressorEnabled;
 if (params.compressorThreshold !== undefined) this.compressorThreshold = params.compressorThreshold;
 if (params.compressorRatio !== undefined) this.compressorRatio = params.compressorRatio;
 if (params.compressorAttack !== undefined) this.compressorAttack = params.compressorAttack;
 if (params.compressorRelease !== undefined) this.compressorRelease = params.compressorRelease;
 if (params.eqEnabled !== undefined) this.eqEnabled = params.eqEnabled;
 if (params.eqLowGain !== undefined) this.eqLowGain = params.eqLowGain;
 if (params.eqMidGain !== undefined) this.eqMidGain = params.eqMidGain;
 if (params.eqHighGain !== undefined) this.eqHighGain = params.eqHighGain;
 }

 dbToLinear(db) {
 return Math.pow(10, db / 20);
 }

 linearToDb(linear) {
 return 20 * Math.log10(Math.max(0.0001, linear));
 }

 processCompressor(sample) {
 const inputDb = this.linearToDb(Math.abs(sample));

 let gainReduction = 0;
 if (inputDb > this.compressorThreshold) {
 const overshoot = inputDb - this.compressorThreshold;
 gainReduction = overshoot * (1 - 1 / this.compressorRatio);
 }

 const attackCoeff = Math.exp(-1 / (sampleRate * this.compressorAttack));
 const releaseCoeff = Math.exp(-1 / (sampleRate * this.compressorRelease));

 if (gainReduction > this.compressorEnvelope) {
 this.compressorEnvelope = attackCoeff * this.compressorEnvelope + (1 - attackCoeff) * gainReduction;
 } else {
 this.compressorEnvelope = releaseCoeff * this.compressorEnvelope + (1 - releaseCoeff) * gainReduction;
 }

 const gainMultiplier = this.dbToLinear(-this.compressorEnvelope);
 return sample * gainMultiplier;
 }

 processEQ(sample, channel) {
 const lowCutoff = 200 / sampleRate;
 const highCutoff = 4000 / sampleRate;

 const lowAlpha = 1 - Math.exp(-2 * Math.PI * lowCutoff);
 this.lowpassState[channel] = this.lowpassState[channel] + lowAlpha * (sample - this.lowpassState[channel]);
 const lowFreq = this.lowpassState[channel];

 const highAlpha = 1 - Math.exp(-2 * Math.PI * (0.5 - highCutoff));
 this.highpassState[channel] = highAlpha * (this.highpassState[channel] + sample - this.bandpassState[channel]);
 this.bandpassState[channel] = sample;
 const highFreq = this.highpassState[channel];

 const midFreq = sample - lowFreq - highFreq;

 const lowGainLinear = this.dbToLinear(this.eqLowGain);
 const midGainLinear = this.dbToLinear(this.eqMidGain);
 const highGainLinear = this.dbToLinear(this.eqHighGain);

 return lowFreq * lowGainLinear + midFreq * midGainLinear + highFreq * highGainLinear;
 }

 process(inputs, outputs, parameters) {
 const input = inputs[0];
 const output = outputs[0];

 if (!input || !input.length) {
 return true;
 }

 for (let channel = 0; channel < output.length; channel++) {
 const inputChannel = input[channel] || input[0];
 const outputChannel = output[channel];

 for (let i = 0; i < outputChannel.length; i++) {
 let sample = inputChannel[i];

 if (this.bypass) {
 outputChannel[i] = sample;
 continue;
 }

 if (this.compressorEnabled) {
 sample = this.processCompressor(sample);
 }

 if (this.eqEnabled) {
 sample = this.processEQ(sample, channel);
 }

 sample *= this.gain;

 outputChannel[i] = Math.max(-1, Math.min(1, sample));
 }
 }

 return true;
 }
}

registerProcessor('${EFFECTS_WORKLET_NAME}', OpenreelEffectsProcessor);
`;

export function createEffectsWorkletBlob(): Blob {
  return new Blob([effectsWorkletCode], { type: "application/javascript" });
}

export function createEffectsWorkletUrl(): string {
  const blob = createEffectsWorkletBlob();
  return URL.createObjectURL(blob);
}

export async function loadEffectsWorklet(
  audioContext: AudioContext,
): Promise<void> {
  const workletUrl = createEffectsWorkletUrl();
  try {
    await audioContext.audioWorklet.addModule(workletUrl);
  } finally {
    URL.revokeObjectURL(workletUrl);
  }
}

export function createEffectsWorkletNode(
  audioContext: AudioContext,
  params?: Partial<EffectWorkletParams>,
): AudioWorkletNode {
  const node = new AudioWorkletNode(audioContext, EFFECTS_WORKLET_NAME);

  if (params) {
    node.port.postMessage({ type: "updateParams", params });
  }

  return node;
}

export function updateEffectsWorkletParams(
  node: AudioWorkletNode,
  params: Partial<EffectWorkletParams>,
): void {
  node.port.postMessage({ type: "updateParams", params });
}

// ---------------------------------------------------------------------------
// W6: AudioWorklet DSP analysis (WASM FFT + lock-free ring buffer)
// ---------------------------------------------------------------------------

export const DSP_WORKLET_NAME = "openreel-dsp-analysis-processor";
export const DSP_RING_HEADER_WORDS = 4;
export const DSP_RING_HEADER_BYTES = 16;
export const DEFAULT_DSP_RING_CAPACITY = 32768;
export const DEFAULT_DSP_FFT_SIZE = 2048;
export const DEFAULT_DSP_HOP_SIZE = 512;
/** Bundled WASM FFT module; passed to the worklet as bytes from the main thread. */
export const DEFAULT_DSP_WASM_URL = new URL("../wasm/fft/build/fft.wasm", import.meta.url).href;

export interface DspRingBufferStats {
  capacity: number;
  availableFloats: number;
  writtenFloats: number;
  readFloats: number;
  droppedFrames: number;
}

/**
 * Single-producer / single-consumer float ring buffer used by the DSP worklet
 * to hand analysis frames to the main thread. Uses Atomics when backed by a
 * SharedArrayBuffer so the audio render thread never blocks on the UI thread.
 * Header layout (Int32Array): [writtenFloats, readFloats, droppedFrames, reserved].
 */
export class DspRingBuffer {
  readonly capacity: number;
  readonly buffer: ArrayBufferLike;
  readonly header: Int32Array;
  readonly data: Float32Array;
  private readonly shared: boolean;

  constructor(capacity: number = DEFAULT_DSP_RING_CAPACITY, sharedBuffer?: ArrayBufferLike) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error("DSP ring buffer capacity must be a positive integer");
    }
    this.capacity = capacity;
    this.buffer = sharedBuffer ?? new ArrayBuffer(DspRingBuffer.byteLength(capacity));
    if (this.buffer.byteLength < DspRingBuffer.byteLength(capacity)) {
      throw new Error(
        `DSP ring buffer too small: need ${DspRingBuffer.byteLength(capacity)}, got ${this.buffer.byteLength}`,
      );
    }
    this.shared =
      typeof SharedArrayBuffer !== "undefined" && this.buffer instanceof SharedArrayBuffer;
    this.header = new Int32Array(this.buffer, 0, DSP_RING_HEADER_WORDS);
    this.data = new Float32Array(this.buffer, DSP_RING_HEADER_BYTES, capacity);
  }

  static byteLength(capacity: number): number {
    return DSP_RING_HEADER_BYTES + capacity * 4;
  }

  static fromSharedBuffer(sharedBuffer: ArrayBufferLike, capacity: number): DspRingBuffer {
    return new DspRingBuffer(capacity, sharedBuffer);
  }

  private loadHeader(index: number): number {
    return this.shared ? Atomics.load(this.header, index) : this.header[index];
  }

  private storeHeader(index: number, value: number): void {
    if (this.shared) Atomics.store(this.header, index, value);
    else this.header[index] = value;
  }

  availableFloats(): number {
    return Math.max(0, this.loadHeader(0) - this.loadHeader(1));
  }

  droppedFrames(): number {
    return this.loadHeader(2);
  }

  /** Enqueue one fixed-size analysis record. Returns false and counts a drop on overrun. */
  pushFrame(frame: Float32Array | number[]): boolean {
    const length = frame.length;
    if (length === 0 || length > this.capacity) return false;
    const write = this.loadHeader(0);
    const read = this.loadHeader(1);
    if (write - read + length > this.capacity) {
      this.storeHeader(2, this.loadHeader(2) + 1);
      return false;
    }
    let pos = write % this.capacity;
    if (pos < 0) pos += this.capacity;
    const first = Math.min(length, this.capacity - pos);
    if (frame instanceof Float32Array) {
      this.data.set(frame.subarray(0, first), pos);
      if (first < length) this.data.set(frame.subarray(first), 0);
    } else {
      for (let i = 0; i < first; i++) this.data[pos + i] = frame[i];
      for (let i = first; i < length; i++) this.data[i - first] = frame[i];
    }
    this.storeHeader(0, write + length);
    return true;
  }

  /** Dequeue one record of `length` floats, or null when no complete record is ready. */
  popFrame(length: number): Float32Array | null {
    if (length <= 0 || length > this.capacity) return null;
    const write = this.loadHeader(0);
    const read = this.loadHeader(1);
    if (write - read < length) return null;
    const out = new Float32Array(length);
    let pos = read % this.capacity;
    if (pos < 0) pos += this.capacity;
    const first = Math.min(length, this.capacity - pos);
    out.set(this.data.subarray(pos, pos + first), 0);
    if (first < length) out.set(this.data.subarray(0, length - first), first);
    this.storeHeader(1, read + length);
    return out;
  }

  stats(): DspRingBufferStats {
    const written = this.loadHeader(0);
    const read = this.loadHeader(1);
    return {
      capacity: this.capacity,
      availableFloats: Math.max(0, written - read),
      writtenFloats: written,
      readFloats: read,
      droppedFrames: this.loadHeader(2),
    };
  }

  reset(): void {
    this.storeHeader(0, 0);
    this.storeHeader(1, 0);
    this.storeHeader(2, 0);
    this.storeHeader(3, 0);
  }
}

export interface DspAnalysisFrame {
  energy: number;
  magnitudes: Float32Array;
}

export interface DspAnalysisTapStats {
  framesDrained: number;
  droppedFrames: number;
  partialFrames: number;
  wasmLoaded: boolean;
  fallbackMode: "ring-buffer" | "post-message";
}

export interface DspAnalysisTap {
  node: AudioWorkletNode;
  ringBuffer: DspRingBuffer | null;
  drain(): DspAnalysisFrame[];
  stats(): DspAnalysisTapStats;
  requestWorkletStats(): Promise<{ analysisFrames: number; droppedFrames: number; usedWasm: boolean }>;
  dispose(): void;
}

export const dspWorkletCode = `
class OpenreelDspAnalysisProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.fftSize = opts.fftSize || ${DEFAULT_DSP_FFT_SIZE};
    this.hopSize = opts.hopSize || ${DEFAULT_DSP_HOP_SIZE};
    this.halfSize = this.fftSize >> 1;
    this.recordLength = this.halfSize + 1;
    this.ringCapacity = opts.ringCapacity || ${DEFAULT_DSP_RING_CAPACITY};
    this.header = opts.ringBuffer ? new Int32Array(opts.ringBuffer, 0, ${DSP_RING_HEADER_WORDS}) : null;
    this.data = opts.ringBuffer ? new Float32Array(opts.ringBuffer, ${DSP_RING_HEADER_BYTES}, this.ringCapacity) : null;
    this.shared = typeof SharedArrayBuffer !== 'undefined' && opts.ringBuffer instanceof SharedArrayBuffer;

    this.frame = new Float32Array(this.fftSize);
    this.fill = 0;
    this.analysisFrames = 0;
    this.droppedFrames = 0;
    this.usedWasm = false;
    this.wasm = null;
    this.wasmInputPtr = 0;
    this.wasmRealPtr = 0;
    this.wasmImagPtr = 0;
    this.wasmMagPtr = 0;

    this.real = new Float32Array(this.fftSize);
    this.imag = new Float32Array(this.fftSize);
    this.magnitudes = new Float32Array(this.halfSize);
    this.cosTable = new Float32Array(this.halfSize);
    this.sinTable = new Float32Array(this.halfSize);
    this.reverseTable = new Uint32Array(this.fftSize);
    this.hann = new Float32Array(this.fftSize);
    for (let i = 0; i < this.halfSize; i++) {
      const angle = (-2 * Math.PI * i) / this.fftSize;
      this.cosTable[i] = Math.cos(angle);
      this.sinTable[i] = Math.sin(angle);
    }
    const bits = Math.log2(this.fftSize);
    for (let i = 0; i < this.fftSize; i++) {
      let reversed = 0;
      for (let j = 0; j < bits; j++) reversed = (reversed << 1) | ((i >> j) & 1);
      this.reverseTable[i] = reversed;
      this.hann[i] = this.fftSize > 1 ? 0.5 * (1 - Math.cos((2 * Math.PI * i) / (this.fftSize - 1))) : 1;
    }

    if (opts.wasmBytes) {
      WebAssembly.instantiate(opts.wasmBytes, {
        env: { abort: function () { throw new Error('WASM abort'); } },
      }).then((result) => {
        const exports = result.instance.exports;
        exports.init(this.fftSize);
        this.wasm = exports;
        this.wasmInputPtr = exports.dataStartF32(exports.allocateF32(this.fftSize));
        this.wasmRealPtr = exports.dataStartF32(exports.allocateF32(this.fftSize));
        this.wasmImagPtr = exports.dataStartF32(exports.allocateF32(this.fftSize));
        this.wasmMagPtr = exports.dataStartF32(exports.allocateF32(this.fftSize));
        this.usedWasm = true;
        this.port.postMessage({ type: 'wasm-ready' });
      }).catch(() => {
        this.usedWasm = false;
        this.port.postMessage({ type: 'wasm-fallback' });
      });
    }

    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (data.type === 'stats') {
        this.port.postMessage({
          type: 'stats',
          analysisFrames: this.analysisFrames,
          droppedFrames: this.droppedFrames,
          usedWasm: this.usedWasm,
        });
      } else if (data.type === 'reset') {
        this.analysisFrames = 0;
        this.droppedFrames = 0;
        this.fill = 0;
      }
    };
  }

  loadWasmView(ptr, length) {
    return new Float32Array(this.wasm.memory.buffer, ptr, length);
  }

  analyzeJs() {
    const n = this.fftSize;
    const real = this.real;
    const imag = this.imag;
    imag.fill(0);
    for (let i = 0; i < n; i++) real[this.reverseTable[i]] = this.frame[i] * this.hann[i];
    for (let len = 2; len <= n; len <<= 1) {
      const halfLen = len >> 1;
      const step = n / len;
      for (let i = 0; i < n; i += len) {
        for (let j = 0; j < halfLen; j++) {
          const tIdx = j * step;
          const cos = this.cosTable[tIdx];
          const sin = this.sinTable[tIdx];
          const even = i + j;
          const odd = even + halfLen;
          const tReal = real[odd] * cos - imag[odd] * sin;
          const tImag = real[odd] * sin + imag[odd] * cos;
          const eReal = real[even];
          const eImag = imag[even];
          real[odd] = eReal - tReal;
          imag[odd] = eImag - tImag;
          real[even] = eReal + tReal;
          imag[even] = eImag + tImag;
        }
      }
    }
    for (let i = 0; i < this.halfSize; i++) {
      this.magnitudes[i] = Math.sqrt(real[i] * real[i] + imag[i] * imag[i]);
    }
  }

  analyzeWasm() {
    const input = this.loadWasmView(this.wasmInputPtr, this.fftSize);
    for (let i = 0; i < this.fftSize; i++) input[i] = this.frame[i] * this.hann[i];
    this.wasm.forward(this.wasmInputPtr, this.wasmRealPtr, this.wasmImagPtr);
    this.wasm.getMagnitude(this.wasmRealPtr, this.wasmImagPtr, this.wasmMagPtr);
    const mag = this.loadWasmView(this.wasmMagPtr, this.halfSize);
    this.magnitudes.set(mag);
  }

  pushRecord(energy) {
    if (this.header && this.data) {
      const length = this.recordLength;
      const write = this.shared ? Atomics.load(this.header, 0) : this.header[0];
      const read = this.shared ? Atomics.load(this.header, 1) : this.header[1];
      if (write - read + length > this.ringCapacity) {
        this.droppedFrames += 1;
        if (this.shared) Atomics.store(this.header, 2, this.droppedFrames);
        else this.header[2] = this.droppedFrames;
        return;
      }
      let pos = write % this.ringCapacity;
      if (pos < 0) pos += this.ringCapacity;
      const copyValue = (idx, value) => {
        this.data[(pos + idx) % this.ringCapacity] = value;
      };
      copyValue(0, energy);
      for (let i = 0; i < this.halfSize; i++) copyValue(i + 1, this.magnitudes[i]);
      const next = write + length;
      if (this.shared) Atomics.store(this.header, 0, next);
      else this.header[0] = next;
      return;
    }
    this.port.postMessage({ type: 'analysis', energy, magnitudes: this.magnitudes.slice() });
  }

  analyzeFrame() {
    let sum = 0;
    for (let i = 0; i < this.fftSize; i++) sum += this.frame[i] * this.frame[i];
    const energy = Math.sqrt(sum / this.fftSize);
    if (this.usedWasm && this.wasm) this.analyzeWasm();
    else this.analyzeJs();
    this.analysisFrames += 1;
    this.pushRecord(energy);
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (input && input.length && output && output.length) {
      for (let channel = 0; channel < output.length; channel++) {
        const inputChannel = input[channel] || input[0];
        const outputChannel = output[channel];
        if (!inputChannel) {
          outputChannel.fill(0);
          continue;
        }
        outputChannel.set(inputChannel);
      }
      const left = input[0];
      const right = input.length > 1 ? input[1] : null;
      const blockLength = left.length;
      for (let i = 0; i < blockLength; i++) {
        const sample = right ? (left[i] + right[i]) * 0.5 : left[i];
        this.frame[this.fill++] = sample;
        if (this.fill >= this.fftSize) {
          this.analyzeFrame();
          const keep = this.fftSize - this.hopSize;
          this.frame.copyWithin(0, this.hopSize);
          this.fill = keep;
        }
      }
    }
    return true;
  }
}

registerProcessor('${DSP_WORKLET_NAME}', OpenreelDspAnalysisProcessor);
`;

export async function loadDspWorklet(audioContext: AudioContext): Promise<void> {
  const url = URL.createObjectURL(new Blob([dspWorkletCode], { type: "application/javascript" }));
  try {
    await audioContext.audioWorklet.addModule(url);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface CreateDspAnalysisNodeOptions {
  fftSize?: number;
  hopSize?: number;
  ringCapacity?: number;
  /** Set to null to skip WASM loading (debug/JS fallback). */
  wasmUrl?: string | null;
  useSharedBuffer?: boolean;
}

export async function createDspAnalysisNode(
  audioContext: AudioContext,
  options: CreateDspAnalysisNodeOptions = {},
): Promise<DspAnalysisTap> {
  if (typeof AudioWorkletNode === "undefined") {
    throw new Error("AudioWorkletNode is not available in this environment");
  }
  const fftSize = options.fftSize ?? DEFAULT_DSP_FFT_SIZE;
  const hopSize = options.hopSize ?? DEFAULT_DSP_HOP_SIZE;
  const ringCapacity = options.ringCapacity ?? DEFAULT_DSP_RING_CAPACITY;
  const recordLength = 1 + fftSize / 2;
  let wasmBytes: ArrayBuffer | null = null;
  if (options.wasmUrl !== null) {
    try {
      const response = await fetch(options.wasmUrl ?? DEFAULT_DSP_WASM_URL);
      if (response.ok) wasmBytes = await response.arrayBuffer();
    } catch {
      wasmBytes = null;
    }
  }
  const sharedBuffer =
    options.useSharedBuffer !== false && typeof SharedArrayBuffer !== "undefined"
      ? new SharedArrayBuffer(DspRingBuffer.byteLength(ringCapacity))
      : undefined;
  const ringBuffer = sharedBuffer ? DspRingBuffer.fromSharedBuffer(sharedBuffer, ringCapacity) : null;
  const node = new AudioWorkletNode(audioContext, DSP_WORKLET_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 2,
    channelCountMode: "max",
    processorOptions: {
      fftSize,
      hopSize,
      ringCapacity,
      wasmBytes,
      ringBuffer: sharedBuffer,
    },
  });

  const queued: DspAnalysisFrame[] = [];
  const maxQueuedFrames = Math.max(1, Math.floor(ringCapacity / recordLength));
  let fallbackDropped = 0;
  let wasmLoaded = false;
  let statsResolver: ((value: { analysisFrames: number; droppedFrames: number; usedWasm: boolean }) => void) | null = null;

  node.port.onmessage = (event: MessageEvent) => {
    const data = event.data as
      | { type?: string; energy?: number; magnitudes?: Float32Array; analysisFrames?: number; droppedFrames?: number; usedWasm?: boolean }
      | undefined;
    if (!data) return;
    if (data.type === "analysis" && data.magnitudes) {
      if (queued.length >= maxQueuedFrames) {
        queued.shift();
        fallbackDropped += 1;
      }
      queued.push({ energy: Number(data.energy) || 0, magnitudes: data.magnitudes });
    } else if (data.type === "wasm-ready") {
      wasmLoaded = true;
    } else if (data.type === "stats" && statsResolver) {
      const resolve = statsResolver;
      statsResolver = null;
      resolve({
        analysisFrames: Number(data.analysisFrames) || 0,
        droppedFrames: Number(data.droppedFrames) || 0,
        usedWasm: Boolean(data.usedWasm),
      });
    }
  };

  let framesDrained = 0;
  let partialFrames = 0;
  let disposed = false;

  return {
    node,
    ringBuffer,
    drain(): DspAnalysisFrame[] {
      const frames: DspAnalysisFrame[] = [];
      if (ringBuffer) {
        for (;;) {
          const record = ringBuffer.popFrame(recordLength);
          if (!record) break;
          frames.push({ energy: record[0], magnitudes: record.slice(1) });
        }
        const available = ringBuffer.availableFloats();
        if (available > 0 && available < recordLength) partialFrames += 1;
      } else {
        while (queued.length) frames.push(queued.shift()!);
      }
      framesDrained += frames.length;
      return frames;
    },
    stats(): DspAnalysisTapStats {
      return {
        framesDrained,
        droppedFrames: (ringBuffer?.droppedFrames() ?? 0) + fallbackDropped,
        partialFrames,
        wasmLoaded,
        fallbackMode: ringBuffer ? "ring-buffer" : "post-message",
      };
    },
    requestWorkletStats() {
      return new Promise((resolve) => {
        if (disposed) {
          resolve({ analysisFrames: 0, droppedFrames: 0, usedWasm: false });
          return;
        }
        const timer = setTimeout(() => {
          statsResolver = null;
          resolve({ analysisFrames: 0, droppedFrames: ringBuffer?.droppedFrames() ?? 0, usedWasm: wasmLoaded });
        }, 200);
        statsResolver = (value) => {
          clearTimeout(timer);
          resolve(value);
        };
        node.port.postMessage({ type: "stats" });
      });
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        node.port.onmessage = null;
        node.disconnect();
      } catch {
        // ignore teardown errors
      }
    },
  };
}
