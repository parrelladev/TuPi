export class Media {
  static AUDIO_PROFILES = ['on', 'off'];

  constructor(ui, { noiseCanceller = null } = {}) {
    this.ui = ui;
    this.noiseCanceller = noiseCanceller;
    this.micStream = null;
    this.processedMic = null;
    this.cameraStream = null;
    this.screenStream = null;
    this.audioSender = null;
    this.cameraSender = null;
    this.screenSender = null;
    this.screenAudioSender = null;
    this.remoteCameraStream = new MediaStream();
    this.remoteScreenStream = new MediaStream();
    this.micBusy = false;
    this.cameraBusy = false;
    this.screenBusy = false;
    this.micMuted = false;
    this.inCall = false;
    this.userDisabledMicInLobby = false;
    this.micEpoch = 0;
    this.audioSenderQueue = Promise.resolve();
    this.noiseCancellationFallback = false;
    this.noiseCancellationLoading = false;
    this.noiseCancellationEngine = 'none';
    this.df3DisabledForSession = false;
    this.audioProfile = this.loadAudioProfile();
    this.quality = null;
    ui.$('micBtn').addEventListener('click', () => this.toggleMic());
    ui.$('cameraBtn').addEventListener('click', () => this.toggleCamera());
    ui.$('screenBtn').addEventListener('click', event => {
      if (this.screenStream) {
        event.preventDefault();
        void this.toggleScreen();
      }
    });
    ui.$('shareConfiguredBtn').addEventListener('click', async () => {
      if (await this.toggleScreen()) ui.closeShareSettings();
    });
    ui.$('microphoneSelect').addEventListener('change', event => { void this.changeDevice('audioinput', event.target.value); });
    ui.$('cameraSelect').addEventListener('change', event => { void this.changeDevice('videoinput', event.target.value); });
    ui.$('audioProfile')?.addEventListener('change', event => { void this.setAudioProfile(event.target.value); });
    this.emitNoiseUI();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => this.syncNoiseCancellerIdle());
    }
    navigator.mediaDevices?.addEventListener?.('devicechange', () => { void this.refreshDevices(); });
    void this.refreshDevices();
  }

  loadAudioProfile() {
    try {
      const saved = localStorage.getItem('tupi-audio-profile');
      if (saved === 'off' || saved === 'natural') return 'off';
    } catch { /* sem localStorage */ }
    return 'on';
  }

  saveAudioProfile() {
    try { localStorage.setItem('tupi-audio-profile', this.audioProfile); } catch { /* só nesta sessão */ }
  }

  useDf3() {
    return Boolean(this.noiseCanceller) &&
      !this.df3DisabledForSession &&
      this.noiseCanceller.constructor?.isLowResourceDevice?.() !== true;
  }

  emitNoiseUI() {
    this.ui.setNoiseCancellationUI?.(this.audioProfile, {
      fallback: this.noiseCancellationFallback,
      loading: this.noiseCancellationLoading,
      engine: this.noiseCancellationEngine
    });
  }

  syncNoiseCancellerIdle() {
    const hiddenInLobby = !this.inCall && typeof document !== 'undefined' && document.hidden === true;
    this.noiseCanceller?.setSuspended?.(hiddenInLobby || !this.processedMic);
  }

  // Alternar entre 'on' e 'off' faz hot-swap sem reabrir o microfone nem resetar o AEC3.
  async setAudioProfile(profile) {
    if (!Media.AUDIO_PROFILES.includes(profile)) return;
    if (profile === this.audioProfile && !this.noiseCancellationFallback) return;
    this.audioProfile = profile;
    this.noiseCancellationFallback = false;
    this.noiseCancellationLoading = false;
    this.saveAudioProfile();
    this.emitNoiseUI();
    if (!this.micStream) return;
    const epoch = ++this.micEpoch;
    const rawStream = this.micStream;
    const oldProcessed = this.processedMic;
    if (profile === 'off') {
      this.processedMic = null;
      this.noiseCancellationEngine = 'none';
      try { await rawStream.getAudioTracks()[0]?.applyConstraints?.({ noiseSuppression: false, autoGainControl: true }); } catch { /* segue */ }
      if (epoch !== this.micEpoch || this.micStream !== rawStream) return;
      this.noiseCanceller?.setTelemetryEnabled?.(false);
      await this.syncAudioSender();
      oldProcessed?.dispose?.({ suspend: true });
      this.emitNoiseUI();
      return;
    }
    try { await rawStream.getAudioTracks()[0]?.applyConstraints?.({ noiseSuppression: false, autoGainControl: false }); } catch { /* segue */ }
    if (epoch !== this.micEpoch || this.micStream !== rawStream) return;
    const result = await this.applyNoiseCancellation(rawStream, epoch);
    if (epoch !== this.micEpoch || this.micStream !== rawStream || result?.stale) {
      result?.pipeline?.dispose?.({ suspend: false });
      return;
    }
    this.processedMic = result.pipeline;
    this.noiseCanceller?.setTelemetryEnabled?.(this.inCall && this.micMuted);
    this.syncNoiseCancellerIdle();
    await this.syncAudioSender();
    if (oldProcessed && oldProcessed !== result.pipeline) oldProcessed.dispose?.({ suspend: !result.pipeline });
    if (result.needsDf3Upgrade) void this.upgradeToDf3(rawStream, epoch);
  }

  isMicCapturing() { return Boolean(this.micStream); }
  isMicActive() { return Boolean(this.micStream) && !this.micMuted; }
  isMicMuted() { return Boolean(this.micStream) && this.micMuted; }
  getOutboundAudioTrack() { return this.isMicActive() ? (this.processedMic?.track || this.micStream?.getAudioTracks()[0] || null) : null; }
  getMonitoredMicStream() {
    if (this.isMicActive() && this.processedMic?.stream && this.noiseCanceller?.isRunning?.() !== false) {
      return this.processedMic.stream;
    }
    return this.micStream;
  }
  getCaptureSettings() { return this.micStream?.getAudioTracks()[0]?.getSettings?.() || {}; }
  getNoiseCancellationState() {
    return {
      profile: this.audioProfile,
      engine: this.noiseCancellationEngine,
      active: Boolean(this.processedMic),
      loading: this.noiseCancellationLoading,
      fallback: this.noiseCancellationFallback
    };
  }
  getSpeechTelemetry(now) {
    return this.noiseCanceller?.getSpeechTelemetry?.(now) || { engine: null, vad: 0, rms: 0, rmsOut: 0, vadFresh: false, rmsOutFresh: false };
  }

  syncAudioSender() {
    this.audioSenderQueue = (this.audioSenderQueue || Promise.resolve())
      .then(() => this.audioSender?.replaceTrack(this.getOutboundAudioTrack()))
      .catch(() => {});
    return this.audioSenderQueue;
  }

  setInCall(active) {
    const next = Boolean(active);
    this.inCall = next;
    if (!next && this.isMicMuted()) void this.stopSource('mic');
    this.syncNoiseCancellerIdle();
    this.noiseCanceller?.setTelemetryEnabled?.(next && this.isMicMuted());
  }

  // AEC (echoCancellation) fica sempre ativo para evitar retorno.
  // Com o cancelamento de ruído por IA ligado, desligamos o AGC pré-IA para não amplificar ruído/eco nas pausas.
  audioConstraints(deviceId) {
    return {
      deviceId: deviceId ? { exact: deviceId } : undefined,
      channelCount: { ideal: 1 },
      echoCancellation: true,
      noiseSuppression: false,
      autoGainControl: this.audioProfile !== 'on'
    };
  }

  async applyNoiseCancellation(rawStream, epoch) {
    if (this.audioProfile === 'off') {
      try { await rawStream.getAudioTracks()[0]?.applyConstraints?.({ noiseSuppression: false, autoGainControl: true }); } catch { /* segue */ }
      this.noiseCancellationFallback = false;
      this.noiseCancellationLoading = false;
      this.noiseCancellationEngine = 'none';
      this.emitNoiseUI();
      return { pipeline: null, needsDf3Upgrade: false };
    }
    const wantDf3 = this.useDf3();
    if (wantDf3 && this.noiseCanceller.hasDf3Assets()) {
      const df3 = await this.noiseCanceller.process(rawStream, {
        engine: 'df3',
        onOverload: () => { void this.handleDf3Overload(epoch); }
      });
      if (epoch !== this.micEpoch) {
        df3?.dispose?.();
        return { stale: true };
      }
      if (df3) {
        this.noiseCancellationFallback = false;
        this.noiseCancellationLoading = false;
        this.noiseCancellationEngine = 'df3';
        this.emitNoiseUI();
        return { pipeline: df3, needsDf3Upgrade: false };
      }
    }
    // Abertura instantânea com RNNoise (e motor definitivo em mobile/CPU fraca ou quando DF3 baixa em background).
    const rnnoise = this.noiseCanceller ? await this.noiseCanceller.process(rawStream, { engine: 'rnnoise' }) : null;
    if (epoch !== this.micEpoch) {
      rnnoise?.dispose?.();
      return { stale: true };
    }
    if (rnnoise) {
      this.noiseCancellationFallback = false;
      this.noiseCancellationLoading = wantDf3;
      this.noiseCancellationEngine = 'rnnoise';
      this.emitNoiseUI();
      return { pipeline: rnnoise, needsDf3Upgrade: wantDf3 };
    }
    // Fallback final para supressão de ruído nativa do navegador.
    try { await rawStream.getAudioTracks()[0]?.applyConstraints?.({ noiseSuppression: true, autoGainControl: true }); } catch { /* segue com constraints atuais */ }
    this.noiseCancellationFallback = true;
    this.noiseCancellationLoading = false;
    this.noiseCancellationEngine = 'native';
    this.emitNoiseUI();
    return { pipeline: null, needsDf3Upgrade: false };
  }

  async upgradeToDf3(rawStream, epoch) {
    if (!this.useDf3() || this.audioProfile !== 'on' || epoch !== this.micEpoch || this.micStream !== rawStream) return;
    this.noiseCancellationLoading = true;
    this.emitNoiseUI();
    const df3 = await this.noiseCanceller.process(rawStream, {
      engine: 'df3',
      replaceActive: false,
      onOverload: () => { void this.handleDf3Overload(epoch); }
    });
    if (epoch !== this.micEpoch || this.audioProfile !== 'on' || this.micStream !== rawStream) {
      df3?.dispose?.();
      if (epoch === this.micEpoch) {
        this.noiseCancellationLoading = false;
        this.emitNoiseUI();
      }
      return;
    }
    if (!df3) {
      this.noiseCancellationLoading = false;
      this.noiseCancellationFallback = true;
      this.emitNoiseUI();
      return;
    }
    const oldPipeline = this.processedMic;
    df3.activate?.();
    this.processedMic = df3;
    this.noiseCancellationEngine = 'df3';
    this.noiseCancellationLoading = false;
    this.noiseCancellationFallback = false;
    this.noiseCanceller?.setTelemetryEnabled?.(this.inCall && this.micMuted);
    this.syncNoiseCancellerIdle();
    await this.syncAudioSender();
    oldPipeline?.dispose?.({ suspend: false });
    this.emitNoiseUI();
  }

  async handleDf3Overload(epoch) {
    if (epoch !== this.micEpoch || this.audioProfile !== 'on' || !this.micStream) return;
    const rawStream = this.micStream;
    this.df3DisabledForSession = true;
    this.noiseCancellationLoading = false;
    this.noiseCancellationFallback = false;
    this.emitNoiseUI();
    this.ui.notify?.('Cancelamento de ruído ajustado para modo leve para manter o áudio fluido.');
    const rnnoise = this.noiseCanceller ? await this.noiseCanceller.process(rawStream, { engine: 'rnnoise', replaceActive: false }) : null;
    if (epoch !== this.micEpoch || this.micStream !== rawStream || this.audioProfile !== 'on') {
      rnnoise?.dispose?.();
      return;
    }
    const oldPipeline = this.processedMic;
    rnnoise?.activate?.();
    this.processedMic = rnnoise;
    this.noiseCancellationEngine = rnnoise ? 'rnnoise' : 'native';
    if (!rnnoise) {
      this.noiseCancellationFallback = true;
      try { await rawStream.getAudioTracks()[0]?.applyConstraints?.({ noiseSuppression: true, autoGainControl: true }); } catch { /* segue */ }
    }
    this.noiseCanceller?.setTelemetryEnabled?.(this.inCall && this.micMuted);
    this.syncNoiseCancellerIdle();
    await this.syncAudioSender();
    oldPipeline?.dispose?.({ suspend: !rnnoise });
    this.emitNoiseUI();
  }

  async attachSenders(audioSender, cameraSender, screenSender, screenAudioSender = null) {
    this.audioSender = audioSender;
    this.cameraSender = cameraSender;
    this.screenSender = screenSender;
    this.screenAudioSender = screenAudioSender;
    await Promise.all([
      this.syncAudioSender(),
      cameraSender.replaceTrack(this.cameraStream?.getVideoTracks()[0] || null),
      screenSender.replaceTrack(this.screenStream?.getVideoTracks()[0] || null),
      screenAudioSender?.replaceTrack(this.screenStream?.getAudioTracks()[0] || null)
    ]);
    await Promise.allSettled([this.quality?.applySource()]);
  }

  detachSenders() { this.audioSender = this.cameraSender = this.screenSender = this.screenAudioSender = null; }

  mediaApiError(feature) {
    if (!window.isSecureContext) return `${feature} requer uma conexão segura. Abra o TuPi em https:// ou, neste computador, em http://localhost.`;
    if (!navigator.mediaDevices) return 'Este navegador não disponibiliza acesso a dispositivos de mídia. Atualize ou use uma versão recente de Chrome, Edge ou Firefox.';
    return null;
  }

  async startNoiseCancellationForStream(stream, epoch) {
    const result = await this.applyNoiseCancellation(stream, epoch);
    if (epoch !== this.micEpoch || this.micStream !== stream || result?.stale) {
      result?.pipeline?.dispose?.({ suspend: false });
      return;
    }
    const oldProcessed = this.processedMic;
    this.processedMic = result.pipeline;
    this.noiseCanceller?.setTelemetryEnabled?.(this.inCall && this.micMuted);
    this.syncNoiseCancellerIdle();
    await this.syncAudioSender();
    if (oldProcessed && oldProcessed !== result.pipeline) oldProcessed.dispose?.({ suspend: !result.pipeline });
    if (result.needsDf3Upgrade) void this.upgradeToDf3(stream, epoch);
  }

  async _acquireMic({ silent = false } = {}) {
    const apiError = this.mediaApiError('O microfone');
    if (apiError) {
      if (!silent) throw new Error(apiError);
      return false;
    }
    const epoch = ++this.micEpoch;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: this.audioConstraints(this.ui.$('microphoneSelect').value), video: false });
    if (epoch !== this.micEpoch) {
      stream.getTracks().forEach(track => { track.onended = null; track.stop(); });
      return false;
    }
    this.micStream = stream;
    this.processedMic = null;
    this.micMuted = false;
    this.noiseCanceller?.setTelemetryEnabled?.(false);
    this.syncNoiseCancellerIdle();
    const track = stream.getAudioTracks()[0];
    track.onended = () => { if (this.micStream === stream) void this.stopSource('mic'); };
    // Libera o botão imediatamente sem bloquear em WASM/DeepFilterNet3.
    this.ui.setMicState('on');
    await this.syncAudioSender();
    await this.refreshDevices();
    if (epoch === this.micEpoch && this.micStream === stream && this.audioProfile === 'on') {
      void this.startNoiseCancellationForStream(stream, epoch);
    } else if (this.audioProfile === 'off') {
      this.noiseCancellationEngine = 'none';
      this.emitNoiseUI();
    }
    return true;
  }

  async enableMic({ silent = false } = {}) {
    if (this.isMicActive()) return true;
    if (this.isMicMuted()) {
      this.micMuted = false;
      this.noiseCanceller?.setTelemetryEnabled?.(false);
      this.syncNoiseCancellerIdle();
      this.ui.setMicState('on');
      await this.syncAudioSender();
      return true;
    }
    if (this.micBusy) return false;
    this.micBusy = true;
    try {
      return await this._acquireMic({ silent });
    } catch (error) {
      if (!silent) this.reportCaptureError(error, 'microfone');
      return false;
    } finally {
      this.micBusy = false;
    }
  }

  async autoEnableMicForLobby() {
    if (this.userDisabledMicInLobby || this.isMicActive()) return false;
    return this.enableMic({ silent: true });
  }

  ensureMicForCall() {
    return this.autoEnableMicForLobby();
  }

  async toggleMic() {
    // Em chamada (soft-mute <-> ativo), resposta instantânea em 1 clique sem travar em micBusy.
    if (this.isMicActive() && this.inCall) {
      this.micMuted = true;
      this.noiseCanceller?.setTelemetryEnabled?.(true);
      this.ui.setMicState('muted');
      await this.syncAudioSender();
      return;
    }
    if (this.isMicMuted()) {
      this.micMuted = false;
      this.noiseCanceller?.setTelemetryEnabled?.(false);
      this.syncNoiseCancellerIdle();
      this.ui.setMicState('on');
      await this.syncAudioSender();
      return;
    }
    if (this.micBusy) return;
    this.micBusy = true;
    try {
      if (this.isMicActive()) {
        this.userDisabledMicInLobby = true;
        await this.stopSource('mic');
        return;
      }
      this.userDisabledMicInLobby = false;
      await this._acquireMic({ silent: false });
    } catch (error) { this.reportCaptureError(error, 'microfone'); }
    finally { this.micBusy = false; }
  }

  async toggleCamera() {
    if (this.cameraBusy) return;
    this.cameraBusy = true;
    try {
      if (this.cameraStream) { await this.stopSource('camera'); return; }
      const apiError = this.mediaApiError('A câmera'); if (apiError) throw new Error(apiError);
      const deviceId = this.ui.$('cameraSelect').value;
      const video = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } };
      if (deviceId) video.deviceId = { exact: deviceId };
      const stream = await navigator.mediaDevices.getUserMedia({ audio: false, video });
      this.cameraStream = stream;
      const track = stream.getVideoTracks()[0];
      track.onended = () => { if (this.cameraStream === stream) void this.stopSource('camera'); };
      await this.cameraSender?.replaceTrack(track);
      this.ui.renderCamera(stream, this.remoteCameraStream);
      await this.refreshDevices();
    } catch (error) { this.reportCaptureError(error, 'câmera'); }
    finally { this.cameraBusy = false; }
  }

  async toggleScreen() {
    if (this.screenBusy) return;
    this.screenBusy = true;
    try {
      if (this.screenStream) { await this.stopSource('screen'); return; }
      const apiError = this.mediaApiError('O compartilhamento de tela'); if (apiError) throw new Error(apiError);
      if (typeof navigator.mediaDevices.getDisplayMedia !== 'function') throw new Error('Este navegador ou dispositivo não oferece compartilhamento de tela. Use um navegador de desktop recente.');
      const wantAudio = Boolean(this.ui.$('shareAudioCheck')?.checked);
      // Áudio da tela sem processamento de voz (eco, ruído, ganho), que estragaria música e vídeos.
      const audio = wantAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false;
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: this.quality?.captureConstraints() || { frameRate: 20 }, audio, systemAudio: 'include' });
      this.screenStream = stream;
      const track = stream.getVideoTracks()[0];
      track.onended = () => { if (this.screenStream === stream) void this.stopSource('screen'); };
      await this.screenSender?.replaceTrack(track);
      const audioTrack = stream.getAudioTracks()[0] || null;
      await this.screenAudioSender?.replaceTrack(audioTrack);
      const note = audioTrack ? '' : this.noAudioReason(track, wantAudio);
      if (wantAudio && !audioTrack) this.ui.notify(`O navegador não enviou o áudio: ${note}`);
      this.ui.renderScreen(stream, this.remoteScreenStream);
      if (this.screenStream === stream && track.readyState === 'live') this.onScreenStarted?.();
      await this.quality?.applySource();
      return true;
    } catch (error) { this.reportCaptureError(error, 'tela'); return false; }
    finally { this.screenBusy = false; }
  }

  // Explica por que a captura veio sem áudio, conforme o que foi escolhido na janela do navegador.
  noAudioReason(track, wantAudio) {
    if (!wantAudio) return 'a opção "Compartilhar áudio da tela" está desmarcada';
    if (/Firefox\//i.test(navigator.userAgent)) return "o Firefox não oferece captura do som da tela. Para enviar esse áudio, compartilhe pelo Chrome ou Edge com a opção de áudio marcada; quem recebe pode continuar no Firefox";
    const surface = track.getSettings?.().displaySurface;
    const mac = /Mac/i.test(navigator.userAgent);
    if (surface === 'window') return 'janelas não têm áudio; compartilhe uma aba ou a tela inteira';
    if (surface === 'browser') return 'marque "Compartilhar áudio da guia" na janela de seleção antes de confirmar';
    if (surface === 'monitor') return mac ? 'no macOS o navegador só captura áudio de abas; compartilhe uma aba' : 'marque "Compartilhar áudio do sistema" na janela de seleção antes de confirmar';
    return 'marque a opção de compartilhar áudio na janela de seleção (Chrome ou Edge)';
  }

  reportCaptureError(error, feature) {
    const denied = ['NotAllowedError', 'PermissionDeniedError'].includes(error.name);
    this.ui.setSourceState(feature, denied ? 'denied' : 'error');
    this.ui.notify(denied ? `Permissão de ${feature} negada ou captura cancelada. Verifique as permissões do navegador e tente novamente.` : `Não foi possível acessar ${feature}: ${error.message}`);
  }

  async stopSource(source) {
    const props = { mic: ['micStream', 'audioSender'], camera: ['cameraStream', 'cameraSender'], screen: ['screenStream', 'screenSender'] }[source];
    const [streamKey, senderKey] = props;
    const stream = this[streamKey];
    if (source === 'mic') {
      this.micEpoch++;
      this.micMuted = false;
      this.noiseCancellationLoading = false;
      this.noiseCancellationEngine = 'none';
      this.noiseCanceller?.setTelemetryEnabled?.(false);
      this.processedMic?.dispose?.({ suspend: true });
      this.processedMic = null;
      this.emitNoiseUI();
    }
    if (!stream) {
      if (source === 'mic') {
        await this.syncAudioSender();
        this.ui.setMicState('off');
      }
      return;
    }
    this[streamKey] = null;
    stream.getTracks().forEach(track => { track.onended = null; track.stop(); });
    if (source === 'mic') await this.syncAudioSender();
    else await this[senderKey]?.replaceTrack(null);
    if (source === 'screen') await this.screenAudioSender?.replaceTrack(null);
    if (source === 'mic') this.ui.setMicState('off');
    if (source === 'camera') this.ui.renderCamera(null, this.remoteCameraStream);
    if (source === 'screen') this.ui.renderScreen(null, this.remoteScreenStream);
  }

  async changeDevice(kind, deviceId) {
    const source = kind === 'audioinput' ? 'mic' : 'camera';
    const streamKey = source === 'mic' ? 'micStream' : 'cameraStream';
    if (!this[streamKey]) return;
    const epoch = source === 'mic' ? ++this.micEpoch : 0;
    try {
      const constraints = source === 'mic'
        ? { audio: this.audioConstraints(deviceId), video: false }
        : { audio: false, video: { deviceId: deviceId ? { exact: deviceId } : undefined, width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30, max: 30 } } };
      const nextStream = await navigator.mediaDevices.getUserMedia(constraints);
      if (source === 'mic' && epoch !== this.micEpoch) {
        nextStream.getTracks().forEach(old => { old.onended = null; old.stop(); });
        return;
      }
      const oldStream = this[streamKey];
      const track = source === 'mic' ? nextStream.getAudioTracks()[0] : nextStream.getVideoTracks()[0];
      track.onended = () => { if (this[streamKey] === nextStream) void this.stopSource(source); };
      if (source === 'mic') {
        const oldProcessed = this.processedMic;
        this.processedMic = null;
        oldProcessed?.dispose?.({ suspend: false });
        const result = await this.applyNoiseCancellation(nextStream, epoch);
        if (epoch !== this.micEpoch || result?.stale) {
          nextStream.getTracks().forEach(old => { old.onended = null; old.stop(); });
          return;
        }
        this.micStream = nextStream;
        this.processedMic = result.pipeline;
        this.noiseCanceller?.setTelemetryEnabled?.(this.inCall && this.micMuted);
        this.syncNoiseCancellerIdle();
        await this.syncAudioSender();
        if (result.needsDf3Upgrade) void this.upgradeToDf3(nextStream, epoch);
      } else {
        await this.cameraSender?.replaceTrack(track);
        this[streamKey] = nextStream;
      }
      oldStream?.getTracks().forEach(old => { old.onended = null; old.stop(); });
      if (source === 'camera') this.ui.renderCamera(nextStream, this.remoteCameraStream);
      await this.refreshDevices();
    } catch (error) { this.reportCaptureError(error, source === 'mic' ? 'microfone' : 'câmera'); }
  }

  async refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      this.ui.setDevices(devices);
    } catch { /* Device enumeration is optional and browser-controlled. */ }
  }

  // Liga ou desliga o envio do áudio da tela sem parar a captura.
  setScreenAudioEnabled(enabled) { this.screenStream?.getAudioTracks().forEach(track => { track.enabled = enabled; }); }
  hasScreenAudio() { return Boolean(this.screenStream?.getAudioTracks().some(track => track.readyState === 'live')); }

  setRemoteCameraStream(stream) { this.remoteCameraStream = stream; this.ui.renderCamera(this.cameraStream, stream); }
  setRemoteScreenStream(stream) { this.remoteScreenStream = stream; this.ui.renderScreen(this.screenStream, stream); }

  async stop() {
    this.micEpoch++;
    this.micMuted = false;
    this.noiseCancellationLoading = false;
    this.noiseCancellationEngine = 'none';
    this.processedMic?.dispose?.();
    this.processedMic = null;
    this.noiseCanceller?.dispose?.();
    this.emitNoiseUI();
    const senders = [this.audioSender, this.cameraSender, this.screenSender];
    this.detachSenders();
    await Promise.allSettled(senders.map(sender => sender?.replaceTrack(null)));
    for (const stream of [this.micStream, this.cameraStream, this.screenStream]) stream?.getTracks().forEach(track => { track.onended = null; track.stop(); });
    this.micStream = this.cameraStream = this.screenStream = null;
    this.ui.setMicState('off');
    this.ui.renderCamera(null, this.remoteCameraStream);
    this.ui.renderScreen(null, this.remoteScreenStream);
  }
}
