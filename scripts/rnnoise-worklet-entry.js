const FRAME_SIZE = 480; // 10 ms @ 48 kHz
const QUANTUM_SIZE = 128;
const PRIME_SAMPLES = FRAME_SIZE - 32; // gcd(480, 128) = 32 -> 448 evita os 2 underflows iniciais sem latência extra
const PCM_SCALE = 32768;
const INV_PCM_SCALE = 1 / PCM_SCALE;
const RING_SIZE = 4096;
const RING_MASK = RING_SIZE - 1;
const TELEMETRY_INTERVAL = 5; // frames (~50 ms)

// Instância WASM compartilhada na thread de áudio: evita realocar 16 MiB de memória ao trocar microfone/perfil.
let sharedRuntime = null;

function getRuntime(wasmModule) {
  if (sharedRuntime && sharedRuntime.module === wasmModule) return sharedRuntime;
  let memory = null;
  let heapU8 = null;
  let heapF32 = null;

  const refreshViews = () => {
    if (!memory) return;
    if (!heapU8 || heapU8.buffer !== memory.buffer) {
      heapU8 = new Uint8Array(memory.buffer);
      heapF32 = new Float32Array(memory.buffer);
    }
  };

  const imports = {
    a: {
      a: requestedSize => {
        if (!memory) return false;
        const size = requestedSize >>> 0;
        const maxHeapSize = 2147483648;
        if (size > maxHeapSize) return false;
        const current = memory.buffer.byteLength;
        if (size <= current) return true;
        try {
          memory.grow((size - current + 65535) >>> 16);
          refreshViews();
          return true;
        } catch {
          return false;
        }
      },
      b: (dest, src, num) => {
        refreshViews();
        heapU8.copyWithin(dest, src, src + num);
      }
    }
  };

  const instance = new WebAssembly.Instance(wasmModule, imports);
  const exports = instance.exports;
  // Exports do RNNoise 0.2 (@jitsi/rnnoise-wasm): c=memory, d=ctors, e=malloc, f=free, g=init, h=create, i=destroy, j=process_frame
  memory = exports.c;
  refreshViews();
  exports.d();

  sharedRuntime = {
    module: wasmModule,
    malloc: exports.e,
    free: exports.f,
    create: exports.h,
    destroy: exports.i,
    processFrame: exports.j,
    getHeapF32() {
      refreshViews();
      return heapF32;
    }
  };
  return sharedRuntime;
}

class RingBuffer {
  constructor(size) {
    this.data = new Float32Array(size);
    this.read = 0;
    this.write = 0;
    this.count = 0;
  }

  prime(samples) {
    this.data.fill(0, 0, samples);
    this.read = 0;
    this.write = samples & RING_MASK;
    this.count = samples;
  }

  pushBlock(src, len = src.length) {
    if (len <= 0) return;
    const overflow = this.count + len - RING_SIZE;
    if (overflow > 0) {
      this.read = (this.read + overflow) & RING_MASK;
      this.count -= overflow;
    }
    const first = Math.min(len, RING_SIZE - this.write);
    this.data.set(src.subarray(0, first), this.write);
    const second = len - first;
    if (second > 0) this.data.set(src.subarray(first, len), 0);
    this.write = (this.write + len) & RING_MASK;
    this.count += len;
  }

  pullBlock(dst) {
    const len = dst.length;
    const avail = Math.min(len, this.count);
    if (avail > 0) {
      const first = Math.min(avail, RING_SIZE - this.read);
      dst.set(this.data.subarray(this.read, this.read + first), 0);
      const second = avail - first;
      if (second > 0) dst.set(this.data.subarray(0, second), first);
      this.read = (this.read + avail) & RING_MASK;
      this.count -= avail;
    }
    if (avail < len) dst.fill(0, avail);
  }
}

class RnnoiseProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.destroyed = false;
    this.bypass = false;
    this.telemetryEnabled = Boolean(options?.processorOptions?.telemetryEnabled);
    this.runtime = null;
    this.state = 0;
    this.pcmPtr = 0;
    this.pcmOffset = 0;

    this.inBuffer = new Float32Array(FRAME_SIZE);
    this.inPos = 0;
    this.outScratch = new Float32Array(FRAME_SIZE);
    this.outRing = new RingBuffer(RING_SIZE);
    this.outRing.prime(PRIME_SAMPLES);

    this.frameCount = 0;
    this.vadMax = 0;
    this.rmsSum = 0;

    this.port.onmessage = event => {
      const data = event.data;
      if (!data) return;
      if (data.type === 'destroy') this.destroy();
      else if (data.type === 'bypass') this.bypass = Boolean(data.value);
      else if (data.type === 'telemetry') {
        this.telemetryEnabled = Boolean(data.enabled);
        if (!this.telemetryEnabled) {
          this.frameCount = 0;
          this.vadMax = 0;
          this.rmsSum = 0;
        }
      }
    };

    try {
      const wasmModule = options?.processorOptions?.wasmModule;
      if (!(wasmModule instanceof WebAssembly.Module)) {
        throw new Error('Módulo WASM do RNNoise ausente.');
      }
      this.runtime = getRuntime(wasmModule);
      this.state = this.runtime.create(0);
      this.pcmPtr = this.runtime.malloc(FRAME_SIZE * 4);
      this.pcmOffset = this.pcmPtr >> 2;
      this.port.postMessage({ type: 'ready', frameLength: FRAME_SIZE });
    } catch (error) {
      this.destroy();
      this.port.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    try {
      if (this.state && this.runtime) this.runtime.destroy(this.state);
      if (this.pcmPtr && this.runtime) this.runtime.free(this.pcmPtr);
    } catch { /* worklet encerrando */ }
    this.state = 0;
    this.pcmPtr = 0;
  }

  processFrame() {
    const telemetry = this.telemetryEnabled;
    const heap = this.runtime.getHeapF32();
    const offset = this.pcmOffset;
    const input = this.inBuffer;
    let sumSq = 0;

    if (telemetry) {
      for (let i = 0; i < FRAME_SIZE; i++) {
        const sample = input[i];
        sumSq += sample * sample;
        heap[offset + i] = sample * PCM_SCALE;
      }
    } else {
      for (let i = 0; i < FRAME_SIZE; i++) {
        heap[offset + i] = input[i] * PCM_SCALE;
      }
    }

    const vad = this.runtime.processFrame(this.state, this.pcmPtr, this.pcmPtr);

    if (this.bypass) {
      this.outRing.pushBlock(input, FRAME_SIZE);
    } else {
      const outHeap = this.runtime.getHeapF32();
      const scratch = this.outScratch;
      for (let i = 0; i < FRAME_SIZE; i++) scratch[i] = outHeap[offset + i] * INV_PCM_SCALE;
      this.outRing.pushBlock(scratch, FRAME_SIZE);
    }

    if (telemetry) {
      if (vad > this.vadMax) this.vadMax = vad;
      this.rmsSum += Math.sqrt(sumSq / FRAME_SIZE);
      this.frameCount++;
      if (this.frameCount >= TELEMETRY_INTERVAL) {
        this.port.postMessage({ type: 'telemetry', vad: this.vadMax, rms: this.rmsSum / this.frameCount });
        this.frameCount = 0;
        this.vadMax = 0;
        this.rmsSum = 0;
      }
    }
  }

  process(inputs, outputs) {
    if (this.destroyed) return false;
    const input = inputs[0];
    const output = outputs[0];
    if (!output || !output.length) return true;
    const outChannel = output[0];

    if (!this.state || !input || !input.length || !input[0].length) {
      outChannel.fill(0);
      for (let ch = 1; ch < output.length; ch++) output[ch].fill(0);
      return true;
    }

    const inChannel = input[0];
    let readPos = 0;
    const inLen = inChannel.length;
    while (readPos < inLen) {
      const copyCount = Math.min(inLen - readPos, FRAME_SIZE - this.inPos);
      this.inBuffer.set(inChannel.subarray(readPos, readPos + copyCount), this.inPos);
      this.inPos += copyCount;
      readPos += copyCount;
      if (this.inPos === FRAME_SIZE) {
        this.processFrame();
        this.inPos = 0;
      }
    }

    if (outChannel.length === QUANTUM_SIZE || outChannel.length > 0) {
      this.outRing.pullBlock(outChannel);
    }
    for (let ch = 1; ch < output.length; ch++) output[ch].set(outChannel);
    return true;
  }
}

registerProcessor('rnnoise-processor', RnnoiseProcessor);
