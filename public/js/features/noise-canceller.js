const RNNOISE_WORKLET_URL = '/vendor/rnnoise-worklet.js';
const RNNOISE_WASM_URL = '/vendor/rnnoise/rnnoise.wasm';
const DF3_WORKLET_URL = '/vendor/deepfilternet3-worklet.js';
const DF3_WASM_URL = '/vendor/deepfilternet3/pkg/df_bg.wasm';
const DF3_MODEL_URL = '/vendor/deepfilternet3/models/deepfilternet3.model';
const TELEMETRY_FRESH_MS = 300;
const DF3_READY_TIMEOUT_MS = 10000;
const RNNOISE_READY_TIMEOUT_MS = 5000;

// Módulo WASM mínimo contendo uma instrução v128.const para testar suporte a SIMD128.
const SIMD_PROBE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7b,
  0x03, 0x02, 0x01, 0x00,
  0x0a, 0x16, 0x01, 0x14, 0x00, 0xfd, 0x0c,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x0b
]);

async function fetchArrayBuffer(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Falha ao carregar ${url} (HTTP ${response.status}).`);
  return response.arrayBuffer();
}

// Pipeline de cancelamento de ruído no cliente (DeepFilterNet3 e RNNoise via AudioWorklet/WASM).
// Todos os assets são locais (self-hosted, sem CDN externo, sem blob:, sem COOP/COEP).
export class NoiseCanceller {
  constructor() {
    this.context = null;
    this.modules = new Map();
    this.rnnoiseWasmBytes = null;
    this.rnnoiseModulePromise = null;
    this.df3Assets = null;
    this.df3AssetsPromise = null;
    this.activePipeline = null;
    this.suspendedForIdle = false;
    this.starting = false;
    this.telemetryEnabled = false;
    this.lastEngine = null;
    this.lastVad = 0;
    this.lastRms = 0;
    this.lastRmsOut = 0;
    this.lastTelemetryAt = 0;
    this.lastError = null;
  }

  static isSupported() {
    return typeof window !== 'undefined' &&
      Boolean(window.AudioContext || window.webkitAudioContext) &&
      typeof window.AudioWorkletNode === 'function' &&
      typeof window.WebAssembly === 'object';
  }

  static supportsSimd128() {
    if (typeof WebAssembly === 'undefined' || typeof WebAssembly.validate !== 'function') return false;
    try { return WebAssembly.validate(SIMD_PROBE); } catch { return false; }
  }

  static isLowResourceDevice() {
    if (!NoiseCanceller.supportsSimd128()) return true;
    if (typeof navigator === 'undefined') return false;
    if (navigator.connection?.saveData === true) return true;
    if (typeof navigator.hardwareConcurrency === 'number' && navigator.hardwareConcurrency <= 2) return true;
    if (/Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '')) return true;
    return false;
  }

  hasDf3Assets() {
    return this.df3Assets !== null;
  }

  async loadRnnoiseModule() {
    if (this.rnnoiseWasmBytes) return this.rnnoiseWasmBytes;
    if (!NoiseCanceller.isSupported()) return null;
    if (!this.rnnoiseModulePromise) {
      this.rnnoiseModulePromise = fetchArrayBuffer(RNNOISE_WASM_URL).then(bytes => {
        this.rnnoiseWasmBytes = bytes;
        return bytes;
      }).catch(error => {
        this.rnnoiseModulePromise = null;
        throw error;
      });
    }
    try {
      return await this.rnnoiseModulePromise;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      console.warn('[TuPi] NoiseCanceller: falha ao carregar RNNoise:', error);
      return null;
    }
  }

  async loadDf3Assets() {
    if (this.df3Assets) return this.df3Assets;
    if (!NoiseCanceller.isSupported() || !NoiseCanceller.supportsSimd128()) return null;
    if (!this.df3AssetsPromise) {
      this.df3AssetsPromise = (async () => {
        const [wasmBytes, modelBytes] = await Promise.all([
          fetchArrayBuffer(DF3_WASM_URL),
          fetchArrayBuffer(DF3_MODEL_URL)
        ]);
        this.df3Assets = { wasmBytes, modelBytes };
        return this.df3Assets;
      })().catch(error => {
        this.df3AssetsPromise = null;
        throw error;
      });
    }
    try {
      return await this.df3AssetsPromise;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      console.warn('[TuPi] NoiseCanceller: falha ao carregar DeepFilterNet3:', error);
      return null;
    }
  }

  async ensureContext(workletUrl) {
    if (!NoiseCanceller.isSupported()) return null;
    if (!this.context || this.context.state === 'closed') {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      // Usa o sampleRate nativo do dispositivo (evita NotSupportedError no Firefox em 96 kHz / 44.1 kHz).
      this.context = new AudioCtx({ latencyHint: 'interactive' });
      this.modules.clear();
      this.context.addEventListener('statechange', () => {
        if (!this.context || this.suspendedForIdle || (!this.activePipeline && !this.starting)) return;
        if (this.context.state === 'suspended' || this.context.state === 'interrupted') {
          this.context.resume().catch(() => {});
        }
      });
    }
    if (!this.suspendedForIdle && this.context.state !== 'running') {
      this.context.resume().catch(() => {});
    }
    if (!this.modules.has(workletUrl)) {
      const promise = this.context.audioWorklet.addModule(workletUrl).catch(error => {
        this.modules.delete(workletUrl);
        throw error;
      });
      this.modules.set(workletUrl, promise);
    }
    await this.modules.get(workletUrl);
    return this.context;
  }

  async process(rawStream, { engine = 'rnnoise', onOverload, replaceActive = true } = {}) {
    if (replaceActive) this.disposeActive({ suspend: false });
    if (!rawStream) return null;
    let source = null;
    let highpass = null;
    let worklet = null;
    let destination = null;
    const isDf3 = engine === 'df3';
    this.starting = true;
    try {
      const assets = isDf3 ? await this.loadDf3Assets() : await this.loadRnnoiseModule();
      if (!assets) {
        const msg = `Assets de ${isDf3 ? 'DeepFilterNet3' : 'RNNoise'} indisponíveis.`;
        this.lastError = msg;
        console.warn('[TuPi] NoiseCanceller:', msg);
        return null;
      }

      const context = await this.ensureContext(isDf3 ? DF3_WORKLET_URL : RNNOISE_WORKLET_URL);
      if (!context) {
        const msg = 'AudioContext não suportado ou indisponível.';
        this.lastError = msg;
        console.warn('[TuPi] NoiseCanceller:', msg);
        return null;
      }
      const tracks = rawStream.getAudioTracks().filter(track => track.readyState === 'live');
      if (!tracks.length) {
        const msg = 'Nenhuma faixa de áudio ativa para processar.';
        this.lastError = msg;
        console.warn('[TuPi] NoiseCanceller:', msg);
        return null;
      }

      source = context.createMediaStreamSource(new MediaStream(tracks));
      highpass = context.createBiquadFilter();
      highpass.type = 'highpass';
      highpass.frequency.value = 80;
      highpass.Q.value = 0.707;

      const nodeOptions = isDf3
        ? {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            processorOptions: {
              wasmBytes: assets.wasmBytes,
              modelBytes: assets.modelBytes,
              attenLimDb: 100,
              postFilterBeta: 0.02,
              telemetryEnabled: this.telemetryEnabled
            }
          }
        : {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [1],
            processorOptions: {
              wasmBytes: assets,
              telemetryEnabled: this.telemetryEnabled
            }
          };

      worklet = new AudioWorkletNode(context, isDf3 ? 'deepfilternet3-processor' : 'rnnoise-processor', nodeOptions);

      let resolveReady;
      let rejectReady;
      const timeoutMs = isDf3 ? DF3_READY_TIMEOUT_MS : RNNOISE_READY_TIMEOUT_MS;
      const readyPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timeout inicializando ${isDf3 ? 'DeepFilterNet3' : 'RNNoise'}.`)), timeoutMs);
        resolveReady = () => { clearTimeout(timer); resolve(); };
        rejectReady = err => { clearTimeout(timer); reject(err); };
      });

      let pipeline = null;
      worklet.port.onmessage = event => {
        const data = event.data;
        if (!data) return;
        if (data.type === 'ready') { resolveReady?.(); return; }
        if (data.type === 'error') { rejectReady?.(new Error(data.message || `Erro no ${isDf3 ? 'DeepFilterNet3' : 'RNNoise'}.`)); return; }
        if (data.type === 'overload' && isDf3) { onOverload?.(data); return; }
        if (data.type === 'telemetry' && pipeline && this.activePipeline === pipeline) {
          if (isDf3) {
            this.lastEngine = 'df3';
            this.lastRms = typeof data.rmsIn === 'number' ? data.rmsIn : 0;
            this.lastRmsOut = typeof data.rmsOut === 'number' ? data.rmsOut : 0;
            this.lastVad = 0;
            this.lastTelemetryAt = performance.now();
          } else if (typeof data.vad === 'number') {
            this.lastEngine = 'rnnoise';
            this.lastVad = data.vad;
            this.lastRms = typeof data.rms === 'number' ? data.rms : 0;
            this.lastRmsOut = 0;
            this.lastTelemetryAt = performance.now();
          }
        }
      };

      await readyPromise;

      destination = context.createMediaStreamDestination();
      source.connect(highpass);
      highpass.connect(worklet);
      worklet.connect(destination);

      const track = destination.stream.getAudioTracks()[0];
      if (!track) throw new Error('AudioWorklet não gerou faixa de áudio.');

      const engineName = isDf3 ? 'df3' : 'rnnoise';
      const activate = () => {
        this.activePipeline = pipeline;
        this.lastEngine = engineName;
        this.lastTelemetryAt = 0;
        this.lastError = null;
        try { worklet.port.postMessage({ type: 'telemetry', enabled: this.telemetryEnabled }); } catch { /* já encerrado */ }
        if (!this.suspendedForIdle && this.context && this.context.state !== 'running' && this.context.state !== 'closed') {
          this.context.resume().catch(() => {});
        }
      };

      pipeline = {
        stream: destination.stream,
        track,
        engine: engineName,
        active: true,
        activate,
        setTelemetryEnabled: enabled => {
          try { worklet.port.postMessage({ type: 'telemetry', enabled: Boolean(enabled) }); } catch { /* já encerrado */ }
        },
        dispose: ({ suspend = true } = {}) => {
          const wasActive = this.activePipeline === pipeline;
          if (wasActive) this.activePipeline = null;
          try { worklet.port.postMessage({ type: 'destroy' }); } catch { /* já encerrado */ }
          try { worklet.port.onmessage = null; } catch { /* ignorar */ }
          for (const node of [source, highpass, worklet, destination]) {
            try { node.disconnect(); } catch { /* já desconectado */ }
          }
          try { track.stop(); } catch { /* já parada */ }
          if (wasActive) {
            this.lastEngine = null;
            this.lastVad = 0;
            this.lastRms = 0;
            this.lastRmsOut = 0;
            this.lastTelemetryAt = 0;
            if (suspend && this.context && this.context.state === 'running') {
              this.context.suspend().catch(() => {});
            }
          }
        }
      };

      if (replaceActive) activate();
      return pipeline;
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      console.warn(`[TuPi] NoiseCanceller: falha ao iniciar ${isDf3 ? 'DeepFilterNet3' : 'RNNoise'}:`, error);
      try { worklet?.port.postMessage({ type: 'destroy' }); } catch { /* ignorar */ }
      try { if (worklet) worklet.port.onmessage = null; } catch { /* ignorar */ }
      for (const node of [source, highpass, worklet, destination]) {
        try { node?.disconnect(); } catch { /* já desconectado */ }
      }
      if (replaceActive && !this.activePipeline && this.context?.state === 'running') {
        this.context.suspend().catch(() => {});
      }
      return null;
    } finally {
      this.starting = false;
    }
  }

  setTelemetryEnabled(enabled) {
    const next = Boolean(enabled);
    if (this.telemetryEnabled === next) return;
    this.telemetryEnabled = next;
    if (!next) {
      this.lastVad = 0;
      this.lastRms = 0;
      this.lastRmsOut = 0;
      this.lastTelemetryAt = 0;
    }
    this.activePipeline?.setTelemetryEnabled?.(next);
  }

  setSuspended(paused) {
    const next = Boolean(paused);
    this.suspendedForIdle = next;
    if (!this.context || this.context.state === 'closed') return;
    if (next) {
      if (this.context.state === 'running') this.context.suspend().catch(() => {});
    } else if (this.activePipeline && this.context.state !== 'running') {
      this.context.resume().catch(() => {});
    }
  }

  getSpeechTelemetry(now = performance.now()) {
    const fresh = this.activePipeline !== null && this.lastTelemetryAt > 0 && now - this.lastTelemetryAt < TELEMETRY_FRESH_MS;
    if (!fresh) return { engine: this.activePipeline?.engine || null, vad: 0, rms: 0, rmsOut: 0, vadFresh: false, rmsOutFresh: false };
    return {
      engine: this.lastEngine,
      vad: this.lastEngine === 'rnnoise' ? this.lastVad : 0,
      rms: this.lastRms,
      rmsOut: this.lastEngine === 'df3' ? this.lastRmsOut : 0,
      vadFresh: this.lastEngine === 'rnnoise',
      rmsOutFresh: this.lastEngine === 'df3'
    };
  }

  isRunning() {
    return Boolean(this.activePipeline && this.context?.state === 'running');
  }

  getDiagnostics() {
    return {
      contextState: this.context?.state || 'none',
      sampleRate: this.context?.sampleRate || null,
      engine: this.activePipeline?.engine || null,
      suspendedForIdle: this.suspendedForIdle,
      lastError: this.lastError
    };
  }

  resumeIfNeeded() {
    if (this.suspendedForIdle || (!this.activePipeline && !this.starting)) return;
    if (this.context && (this.context.state === 'suspended' || this.context.state === 'interrupted')) {
      this.context.resume().catch(() => {});
    }
  }

  disposeActive({ suspend = true } = {}) {
    if (this.activePipeline) this.activePipeline.dispose({ suspend });
  }

  dispose() {
    this.disposeActive({ suspend: false });
    const context = this.context;
    this.context = null;
    this.modules.clear();
    if (context && context.state !== 'closed') {
      context.close().catch(() => {});
    }
  }
}
