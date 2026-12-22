import './deepfilternet3-shim.js';
import {
  initSync,
  df_create,
  df_get_frame_length,
  df_process_frame,
  df_set_atten_lim
} from './deepfilternet3-df.js';

const EXPECTED_SAMPLE_RATE = 48000;
const RING_SIZE = 4096;
const RING_MASK = RING_SIZE - 1;
const TELEMETRY_INTERVAL = 5; // frames (~50 ms)
const WATCHDOG_WINDOW = 100; // frames (~1 s)
const WATCHDOG_FRAME_BUDGET_MS = 8;
const WATCHDOG_OVER_RATIO = 0.15;
const WATCHDOG_CONSECUTIVE = 3;

const wallNow = typeof performance !== 'undefined' && typeof performance.now === 'function'
  ? () => performance.now()
  : () => Date.now();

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

class DeepFilterNet3Processor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.destroyed = false;
    this.bypass = false;
    this.telemetryEnabled = Boolean(options?.processorOptions?.telemetryEnabled);
    this.wasm = null;
    this.state = 0;
    this.frameLength = 480;
    this.inBuffer = new Float32Array(480);
    this.inPos = 0;
    this.outRing = new RingBuffer(RING_SIZE);

    this.frameCount = 0;
    this.rmsInSum = 0;
    this.rmsOutSum = 0;

    this.wdCount = 0;
    this.wdSlow = 0;
    this.wdStreak = 0;
    this.overloadSent = false;

    this.port.onmessage = event => {
      const data = event.data;
      if (!data) return;
      if (data.type === 'destroy') this.destroy();
      else if (data.type === 'bypass') this.bypass = Boolean(data.value);
      else if (data.type === 'telemetry') {
        this.telemetryEnabled = Boolean(data.enabled);
        if (!this.telemetryEnabled) {
          this.frameCount = 0;
          this.rmsInSum = 0;
          this.rmsOutSum = 0;
        }
      } else if (data.type === 'attenLim' && this.state && typeof data.value === 'number') {
        const clamped = Math.max(0, Math.min(100, data.value));
        df_set_atten_lim(this.state, clamped);
      }
    };

    try {
      if (sampleRate !== EXPECTED_SAMPLE_RATE) {
        throw new Error(`DeepFilterNet3 requer ${EXPECTED_SAMPLE_RATE} Hz, recebeu ${sampleRate} Hz.`);
      }
      const opts = options?.processorOptions || {};
      this.wasm = initSync({ module: opts.wasmModule });
      const modelBytes = new Uint8Array(opts.modelBytes);
      const attenLim = typeof opts.attenLimDb === 'number' ? opts.attenLimDb : 50;
      this.state = df_create(modelBytes, attenLim);
      this.frameLength = df_get_frame_length(this.state);
      this.inBuffer = new Float32Array(this.frameLength);
      // Pré-preenche 448 amostras (480 - gcd(480, 128)) para eliminar os 2 clicks iniciais de underflow.
      const prime = Math.max(0, this.frameLength - 32);
      this.outRing.prime(prime);
      this.port.postMessage({ type: 'ready', frameLength: this.frameLength });
    } catch (error) {
      this.destroy();
      this.port.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    try {
      if (this.state && this.wasm?.__wbg_dfstate_free) {
        this.wasm.__wbg_dfstate_free(this.state, 1);
      }
    } catch { /* worklet encerrando */ }
    this.state = 0;
  }

  recordWatchdog(elapsedMs) {
    if (this.overloadSent) return;
    this.wdCount++;
    if (elapsedMs > WATCHDOG_FRAME_BUDGET_MS) this.wdSlow++;
    if (this.wdCount >= WATCHDOG_WINDOW) {
      const ratio = this.wdSlow / this.wdCount;
      this.wdCount = 0;
      this.wdSlow = 0;
      if (ratio > WATCHDOG_OVER_RATIO) {
        this.wdStreak++;
        if (this.wdStreak >= WATCHDOG_CONSECUTIVE) {
          this.overloadSent = true;
          this.port.postMessage({ type: 'overload', ratio });
        }
      } else {
        this.wdStreak = 0;
      }
    }
  }

  processFrame() {
    const telemetry = this.telemetryEnabled;
    let rmsIn = 0;
    if (telemetry) {
      let sumIn = 0;
      for (let i = 0; i < this.frameLength; i++) {
        const s = this.inBuffer[i];
        sumIn += s * s;
      }
      rmsIn = Math.sqrt(sumIn / this.frameLength);
    }

    let outFrame;
    if (this.bypass) {
      outFrame = this.inBuffer;
    } else {
      const start = wallNow();
      outFrame = df_process_frame(this.state, this.inBuffer);
      this.recordWatchdog(wallNow() - start);
    }

    const len = outFrame.length;
    this.outRing.pushBlock(outFrame, len);

    if (telemetry) {
      let sumOut = 0;
      for (let i = 0; i < len; i++) {
        const s = outFrame[i];
        sumOut += s * s;
      }
      const rmsOut = len > 0 ? Math.sqrt(sumOut / len) : 0;
      this.rmsInSum += rmsIn;
      this.rmsOutSum += rmsOut;
      this.frameCount++;
      if (this.frameCount >= TELEMETRY_INTERVAL) {
        this.port.postMessage({
          type: 'telemetry',
          rmsIn: this.rmsInSum / this.frameCount,
          rmsOut: this.rmsOutSum / this.frameCount
        });
        this.frameCount = 0;
        this.rmsInSum = 0;
        this.rmsOutSum = 0;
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
      const copyCount = Math.min(inLen - readPos, this.frameLength - this.inPos);
      this.inBuffer.set(inChannel.subarray(readPos, readPos + copyCount), this.inPos);
      this.inPos += copyCount;
      readPos += copyCount;
      if (this.inPos === this.frameLength) {
        this.processFrame();
        this.inPos = 0;
      }
    }

    this.outRing.pullBlock(outChannel);
    for (let ch = 1; ch < output.length; ch++) output[ch].set(outChannel);
    return true;
  }
}

registerProcessor('deepfilternet3-processor', DeepFilterNet3Processor);
