import './deepfilternet3-shim.js';
import {
  initSync,
  df_create,
  df_get_frame_length,
  df_process_frame,
  df_set_atten_lim,
  df_set_post_filter_beta
} from './deepfilternet3-df.js';

const MODEL_SAMPLE_RATE = 48000;
const RING_SIZE = 4096;
const RING_MASK = RING_SIZE - 1;
const TELEMETRY_INTERVAL = 5; // frames (~50 ms)
const WATCHDOG_WINDOW = 100; // frames (~1 s)
const WATCHDOG_FRAME_BUDGET_MS = 8;
const WATCHDOG_OVER_RATIO = 0.15;
const WATCHDOG_CONSECUTIVE = 3;

// PauseGate pós-DF3: suprime cliques curtos de teclado/mouse nas pausas sem cortar fala.
const GATE_OPEN_RMS = 0.012;
const GATE_CLOSE_RMS = 0.007;
const GATE_SUSTAIN_FRAMES = 5; // 50 ms contínuos para abrir (rejeita cliques mesmo com cauda STFT de 20 ms)
const GATE_HOLD_FRAMES = 35; // 350 ms de hold após a voz cair
const GATE_CLOSED_GAIN = 0.01; // -40 dB

let cachedDf3Module = null;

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
    const n = Math.min(samples, RING_SIZE);
    this.data.fill(0, 0, n);
    this.read = 0;
    this.write = n & RING_MASK;
    this.count = n;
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

  pullBlock(dst, len = dst.length) {
    const avail = Math.min(len, this.count);
    if (avail > 0) {
      const first = Math.min(avail, RING_SIZE - this.read);
      dst.set(this.data.subarray(this.read, this.read + first), 0);
      const second = avail - first;
      if (second > 0) dst.set(this.data.subarray(0, second), first);
      this.read = (this.read + avail) & RING_MASK;
      this.count -= avail;
    }
    if (avail < len) dst.fill(0, avail, len);
  }
}

class DeepFilterNet3Processor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.destroyed = false;
    this.ready = false;
    this.bypass = false;
    const opts = options?.processorOptions || {};
    this.telemetryEnabled = Boolean(opts.telemetryEnabled);
    this.wasm = null;
    this.state = 0;
    this.frameLength = 480;
    this.inBuffer = new Float32Array(480);
    this.outScratch = new Float32Array(480);
    this.inPos = 0;
    this.outRing = new RingBuffer(RING_SIZE);

    // Resampler leve entre sampleRate nativo do AudioContext (ex.: 96 kHz no Windows) e 48 kHz do modelo.
    this.ctxRate = sampleRate;
    this.isNative48k = sampleRate === MODEL_SAMPLE_RATE;
    this.is96k = sampleRate === MODEL_SAMPLE_RATE * 2;
    this.inPrev1 = 0;
    this.inPrev2 = 0;
    this.inPhase = 0;
    this.inStep = sampleRate / MODEL_SAMPLE_RATE;
    this.inOdd = false;
    this.outPrev = 0;
    this.outNext = 0;
    this.outPhase = 1;
    this.outStep = MODEL_SAMPLE_RATE / sampleRate;
    this.outHalf = new Float32Array(128);
    this.singleSample = new Float32Array(1);

    // Estado do PauseGate pós-DF3.
    this.gateOpen = false;
    this.gateAboveCount = 0;
    this.gateHoldLeft = 0;
    this.gateGain = GATE_CLOSED_GAIN;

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
        df_set_atten_lim(this.state, Math.max(0, Math.min(100, data.value)));
      } else if (data.type === 'postFilterBeta' && this.state && typeof data.value === 'number') {
        df_set_post_filter_beta(this.state, Math.max(0, Math.min(0.05, data.value)));
      }
    };

    void this.init(opts);
  }

  async init(opts) {
    try {
      let module = opts.wasmModule instanceof WebAssembly.Module ? opts.wasmModule : null;
      if (!module) {
        if (cachedDf3Module) {
          module = cachedDf3Module;
        } else if (opts.wasmBytes instanceof ArrayBuffer) {
          cachedDf3Module = await WebAssembly.compile(opts.wasmBytes);
          module = cachedDf3Module;
        } else {
          throw new Error('Binário WASM do DeepFilterNet3 ausente.');
        }
      }
      if (this.destroyed) return;
      this.wasm = initSync({ module });
      const modelBytes = new Uint8Array(opts.modelBytes);
      const attenLim = typeof opts.attenLimDb === 'number' ? opts.attenLimDb : 100;
      this.state = df_create(modelBytes, attenLim);
      const postFilterBeta = typeof opts.postFilterBeta === 'number' ? opts.postFilterBeta : 0.02;
      df_set_post_filter_beta(this.state, Math.max(0, Math.min(0.05, postFilterBeta)));
      this.frameLength = df_get_frame_length(this.state);
      this.inBuffer = new Float32Array(this.frameLength);
      this.outScratch = new Float32Array(this.frameLength);
      const prime = this.isNative48k ? Math.max(0, this.frameLength - 32) : 512;
      this.outRing.prime(prime);
      this.ready = true;
      this.port.postMessage({ type: 'ready', frameLength: this.frameLength, sampleRate: this.ctxRate });
    } catch (error) {
      this.destroy();
      this.port.postMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.ready = false;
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

  push48kSample(sample) {
    this.inBuffer[this.inPos++] = sample;
    if (this.inPos === this.frameLength) {
      this.processFrame();
      this.inPos = 0;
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
    let sumOut = 0;
    for (let i = 0; i < len; i++) {
      const s = outFrame[i];
      sumOut += s * s;
    }
    const rmsPostDf = len > 0 ? Math.sqrt(sumOut / len) : 0;

    let finalFrame = outFrame;
    let rmsOut = rmsPostDf;
    if (!this.bypass) {
      if (rmsPostDf >= GATE_OPEN_RMS) {
        this.gateAboveCount++;
        if (this.gateAboveCount >= GATE_SUSTAIN_FRAMES) {
          this.gateOpen = true;
          this.gateHoldLeft = GATE_HOLD_FRAMES;
        }
      } else {
        this.gateAboveCount = 0;
        if (this.gateOpen) {
          if (rmsPostDf >= GATE_CLOSE_RMS) {
            this.gateHoldLeft = GATE_HOLD_FRAMES;
          } else {
            this.gateHoldLeft--;
            if (this.gateHoldLeft <= 0) this.gateOpen = false;
          }
        }
      }

      const targetGain = this.gateOpen ? 1 : GATE_CLOSED_GAIN;
      const startGain = this.gateGain;
      const scratch = this.outScratch.length === len ? this.outScratch : outFrame;
      if (startGain === targetGain) {
        if (targetGain === 1) {
          finalFrame = outFrame;
        } else {
          for (let i = 0; i < len; i++) scratch[i] = outFrame[i] * targetGain;
          finalFrame = scratch;
          rmsOut = rmsPostDf * targetGain;
        }
      } else {
        const step = (targetGain - startGain) / len;
        let g = startGain;
        let sumGated = 0;
        for (let i = 0; i < len; i++) {
          g += step;
          const v = outFrame[i] * g;
          scratch[i] = v;
          if (telemetry) sumGated += v * v;
        }
        this.gateGain = targetGain;
        finalFrame = scratch;
        if (telemetry) rmsOut = len > 0 ? Math.sqrt(sumGated / len) : 0;
      }
    }

    this.outRing.pushBlock(finalFrame, len);

    if (telemetry) {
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

    if (!this.ready || !this.state || !input || !input.length || !input[0].length) {
      outChannel.fill(0);
      for (let ch = 1; ch < output.length; ch++) output[ch].fill(0);
      return true;
    }

    const inChannel = input[0];
    const inLen = inChannel.length;
    const outLen = outChannel.length;

    if (this.isNative48k) {
      let readPos = 0;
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
      this.outRing.pullBlock(outChannel, outLen);
    } else if (this.is96k) {
      // Fast-path 96 kHz <-> 48 kHz (2:1): filtro FIR 3-taps [0.25, 0.5, 0.25] + interpolação linear.
      let p1 = this.inPrev1;
      let p2 = this.inPrev2;
      let odd = this.inOdd;
      for (let i = 0; i < inLen; i++) {
        const x = inChannel[i];
        if (odd) {
          this.push48kSample(0.25 * p2 + 0.5 * p1 + 0.25 * x);
          odd = false;
        } else {
          odd = true;
        }
        p2 = p1;
        p1 = x;
      }
      this.inPrev1 = p1;
      this.inPrev2 = p2;
      this.inOdd = odd;

      const need48 = (outLen + 1) >> 1;
      if (need48 > this.outHalf.length) this.outHalf = new Float32Array(need48);
      this.outRing.pullBlock(this.outHalf, need48);
      let prev = this.outPrev;
      let wi = 0;
      for (let i = 0; i < need48 && wi < outLen; i++) {
        const s = this.outHalf[i];
        outChannel[wi++] = 0.5 * (prev + s);
        if (wi < outLen) outChannel[wi++] = s;
        prev = s;
      }
      this.outPrev = prev;
    } else {
      // Caminho genérico para qualquer taxa (ex.: 44.1 kHz, 88.2 kHz, 192 kHz).
      let prevIn = this.inPrev1;
      let phase = this.inPhase;
      const step = this.inStep;
      for (let i = 0; i < inLen; i++) {
        const x = inChannel[i];
        while (phase <= 1) {
          this.push48kSample(prevIn + (x - prevIn) * phase);
          phase += step;
        }
        phase -= 1;
        prevIn = x;
      }
      this.inPrev1 = prevIn;
      this.inPhase = phase;

      let outPrev = this.outPrev;
      let outNext = this.outNext;
      let outPhase = this.outPhase;
      const outStep = this.outStep;
      const single = this.singleSample;
      for (let i = 0; i < outLen; i++) {
        while (outPhase >= 1) {
          outPhase -= 1;
          outPrev = outNext;
          this.outRing.pullBlock(single, 1);
          outNext = single[0];
        }
        outChannel[i] = outPrev + (outNext - outPrev) * outPhase;
        outPhase += outStep;
      }
      this.outPrev = outPrev;
      this.outNext = outNext;
      this.outPhase = outPhase;
    }

    for (let ch = 1; ch < output.length; ch++) output[ch].set(outChannel);
    return true;
  }
}

registerProcessor('deepfilternet3-processor', DeepFilterNet3Processor);
