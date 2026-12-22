const SUSTAIN_MS = 650;
const GAP_TOLERANCE_MS = 180;
const AUTO_HIDE_MS = 4500;
const AUTO_COOLDOWN_MS = 12000;
const DISMISS_COOLDOWN_MS = 35000;

const VAD_THRESHOLD = 0.70;
const VAD_MIN_RMS = 0.008;
const DF3_RMS_OUT_THRESHOLD = 0.015;

const FALLBACK_MIN_RMS = 0.035;
const FALLBACK_SNR_MULT = 3.0;
const FALLBACK_VOICE_BAND_RATIO = 0.45;
const NOISE_FLOOR_MIN = 0.008;
const NOISE_FLOOR_MAX = 0.12;
const MAX_DT_MS = 200;

// Detector de fala com microfone silenciado:
// 1) VAD neural do RNNoise, 2) RMS pós-DeepFilterNet3 (rmsOut),
// ou 3) heurística adaptativa (RMS + banda vocal 300–3400 Hz) nos outros modos.
export class MutedSpeechDetector {
  constructor() {
    this.reset();
  }

  reset() {
    this.visible = false;
    this.speechMs = 0;
    this.lastSpeechAt = 0;
    this.lastTick = null;
    this.cooldownUntil = 0;
    this.noiseFloor = NOISE_FLOOR_MIN;
  }

  dismiss(now) {
    const wasVisible = this.visible;
    this.visible = false;
    this.speechMs = 0;
    this.cooldownUntil = now + DISMISS_COOLDOWN_MS;
    return { visible: false, changed: wasVisible };
  }

  update({
    now,
    mutedInCall,
    rms = 0,
    voiceBandRatio = 0,
    vad = 0,
    vadFresh = false,
    rmsOut = 0,
    rmsOutFresh = false,
    remoteSpeaking = false,
    echoCancellation = true
  }) {
    if (!mutedInCall) {
      const wasVisible = this.visible;
      this.reset();
      return { visible: false, changed: wasVisible };
    }

    const dt = this.lastTick === null ? 0 : Math.min(MAX_DT_MS, Math.max(0, now - this.lastTick));
    this.lastTick = now;

    // Se o navegador não estiver com AEC ativo, o som remoto nas caixas pode vazar no microfone silenciado.
    const echoGuard = echoCancellation === false && remoteSpeaking;
    let isSpeech = false;

    if (!echoGuard) {
      if (vadFresh) {
        isSpeech = vad >= VAD_THRESHOLD && rms >= VAD_MIN_RMS;
      } else if (rmsOutFresh) {
        // Pós-DeepFilterNet3 o ruído de fundo já foi suprimido, oferecendo SNR muito alto.
        isSpeech = rmsOut >= DF3_RMS_OUT_THRESHOLD;
      } else {
        const threshold = Math.max(FALLBACK_MIN_RMS, this.noiseFloor * FALLBACK_SNR_MULT);
        isSpeech = rms > threshold && voiceBandRatio >= FALLBACK_VOICE_BAND_RATIO;
        if (!isSpeech) {
          const nextFloor = this.noiseFloor * 0.96 + rms * 0.04;
          this.noiseFloor = Math.min(NOISE_FLOOR_MAX, Math.max(NOISE_FLOOR_MIN, nextFloor));
        }
      }
    }

    const wasVisible = this.visible;
    if (isSpeech) {
      this.lastSpeechAt = now;
      if (!this.visible && now >= this.cooldownUntil) {
        this.speechMs += dt;
        if (this.speechMs >= SUSTAIN_MS) {
          this.visible = true;
          this.speechMs = 0;
        }
      }
    } else if (this.visible) {
      if (now - this.lastSpeechAt >= AUTO_HIDE_MS) {
        this.visible = false;
        this.speechMs = 0;
        this.cooldownUntil = now + AUTO_COOLDOWN_MS;
      }
    } else if (this.speechMs > 0 && now - this.lastSpeechAt > GAP_TOLERANCE_MS) {
      this.speechMs = 0;
    }

    return { visible: this.visible, changed: this.visible !== wasVisible };
  }
}
