import { AVATARS, avatarById, avatarMarkup, unknownAvatarMarkup, loadAvatarId, saveAvatarId, sanitizeName, defaultNameFor, loadCustomName, saveCustomName } from './avatars.js';
import { pop } from '../fx.js';

const VOICE_KEY = 'tupi-voice';
const VOLUME_MAX = 200;
const SPEAK_ON = 0.14;
const SPEAK_OFF = 0.08;
const HOLD_MS = 320;

class Meter {
  constructor(getStream) {
    this.getStream = getStream;
    this.key = '';
    this.source = null;
    this.analyser = null;
    this.data = null;
    this.freqData = null;
    this.rms = 0;
    this.voiceBandRatio = 0;
    this.level = 0;
    this.speaking = false;
    this.lastLoud = 0;
  }

  read(context, now, { needVoiceBand = false } = {}) {
    const stream = this.getStream();
    const tracks = stream ? stream.getAudioTracks().filter(track => track.readyState === 'live') : [];
    const key = tracks.map(track => track.id).join(',');
    if (key !== this.key) {
      this.dispose();
      this.key = key;
      if (tracks.length) {
        try {
          this.source = context.createMediaStreamSource(new MediaStream(tracks));
          this.analyser = context.createAnalyser();
          this.analyser.fftSize = 512;
          this.analyser.smoothingTimeConstant = 0.4;
          this.source.connect(this.analyser);
          this.data = new Uint8Array(this.analyser.fftSize);
        } catch { this.dispose(); }
      }
    }
    let raw = 0;
    let rms = 0;
    let voiceBandRatio = 0;
    if (this.analyser) {
      this.analyser.getByteTimeDomainData(this.data);
      let sum = 0;
      for (const value of this.data) { const x = (value - 128) / 128; sum += x * x; }
      rms = Math.sqrt(sum / this.data.length);
      raw = Math.min(1, rms * 6);
      if (needVoiceBand) {
        if (!this.freqData) this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
        this.analyser.getByteFrequencyData(this.freqData);
        const binHz = context.sampleRate / this.analyser.fftSize;
        const lo = Math.max(1, Math.floor(300 / binHz));
        const hi = Math.min(this.freqData.length - 1, Math.ceil(3400 / binHz));
        let total = 0;
        let voice = 0;
        for (let i = 1; i < this.freqData.length; i++) {
          const energy = this.freqData[i] * this.freqData[i];
          total += energy;
          if (i >= lo && i <= hi) voice += energy;
        }
        voiceBandRatio = total > 0 ? voice / total : 0;
      }
    }
    this.rms = rms;
    this.voiceBandRatio = voiceBandRatio;
    this.level = Math.max(raw, this.level * 0.82);
    if (this.level > SPEAK_ON) { this.speaking = true; this.lastLoud = now; }
    else if (this.speaking && this.level < SPEAK_OFF && now - this.lastLoud > HOLD_MS) this.speaking = false;
    return this;
  }

  dispose() {
    try { this.source?.disconnect(); } catch { /* já desconectado */ }
    this.source = this.analyser = this.data = this.freqData = null;
    this.rms = 0;
    this.voiceBandRatio = 0;
    this.level = 0;
    this.speaking = false;
  }
}

export class Voice {
  constructor(ui, media, { mutedSpeechDetector = null, onMutedSpeechAlert = null } = {}) {
    this.ui = ui;
    this.media = media;
    this.mutedSpeechDetector = mutedSpeechDetector;
    this.onMutedSpeechAlert = onMutedSpeechAlert;
    this.$ = ui.$;
    this.avatarId = loadAvatarId();
    this.customName = loadCustomName();
    this.remote = null;
    this.profileListeners = [];
    this.context = null;
    this.frame = 0;
    this.lastTick = 0;
    this.settings = this.loadSettings();
    this.output = { key: '', nodes: null, makeup: 1, active: false, blocked: false, unilateral: false };
    this.stereoProbe = { key: '', source: null, up: null, splitter: null, left: null, right: null, dataL: null, dataR: null, leftLevel: 0, rightLevel: 0, unilateralSince: 0 };
    this.lastLevels = new Map();
    this.meters = {
      local: new Meter(() => this.media.micStream),
      remote: new Meter(() => this.$('remoteAudio').srcObject)
    };
    this.renderPickers();
    this.renderAvatars();
    this.renderNames();
    this.bindControls();
    this.bindNameEditing();
    this.applyVolume();
    this.renderStates();
    ui.onLocalMedia(() => this.renderStates());
    const resume = () => {
      if (this.context?.state === 'suspended') void this.context.resume();
      this.media.noiseCanceller?.resumeIfNeeded?.();
      if (this.output.blocked) this.$('voiceOut').play().then(() => { this.output.blocked = false; }).catch(() => {});
    };
    document.addEventListener('pointerdown', resume);
    document.addEventListener('keydown', resume);
    this.frame = requestAnimationFrame(now => this.tick(now));
  }

  onProfileChange(listener) { this.profileListeners.push(listener); }

  get name() { return this.customName || defaultNameFor(this.avatarId); }

  get remoteName() {
    if (!this.remote) return 'Convidado';
    return this.remote.name || (this.remote.avatar ? defaultNameFor(this.remote.avatar) : 'Convidado');
  }

  loadSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(VOICE_KEY) || '{}');
      return { volume: Number.isFinite(saved.volume) ? Math.min(VOLUME_MAX, Math.max(0, saved.volume)) : 100, muted: saved.muted === true };
    } catch { return { volume: 100, muted: false }; }
  }

  saveSettings() { try { localStorage.setItem(VOICE_KEY, JSON.stringify(this.settings)); } catch { /* só nesta sessão */ } }

  // Há dois seletores de avatar: o da chamada (barra de voz) e o do lobby.
  renderPickers() {
    for (const id of ['avatarPicker', 'lobbyPicker']) {
      this.$(id).replaceChildren(...AVATARS.map(avatar => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'picker-option';
        button.dataset.avatar = avatar.id;
        button.setAttribute('role', 'option');
        button.setAttribute('aria-label', avatar.name);
        button.title = avatar.name;
        button.innerHTML = `<span class="avatar">${avatarMarkup(avatar.id)}</span><small>${avatar.name}</small>`;
        return button;
      }));
    }
  }

  renderAvatars() {
    for (const id of ['avatarLocal', 'lobbyAvatar']) this.$(id).innerHTML = avatarMarkup(this.avatarId);
    const remoteId = this.remote?.avatar;
    for (const id of ['avatarRemote']) this.$(id).innerHTML = remoteId ? avatarMarkup(remoteId) : unknownAvatarMarkup;
    const name = avatarById(this.avatarId).name;
    for (const id of ['avatarLocalBtn', 'lobbyAvatarBtn']) this.$(id).setAttribute('aria-label', `Trocar meu avatar (atual: ${name})`);
    for (const id of ['avatarPicker', 'lobbyPicker']) this.$(id).querySelectorAll('.picker-option').forEach(option => option.setAttribute('aria-selected', String(option.dataset.avatar === this.avatarId)));
  }

  // Nomes na tela: o seu (card, prévia do lobby, campo do lobby) e o do convidado (todos os [data-remote-name]).
  renderNames() {
    const name = this.name;
    this.$('nameLocal').textContent = name;
    this.$('lobbyPreviewName').textContent = name;
    const lobbyInput = this.$('lobbyName');
    if (document.activeElement !== lobbyInput) lobbyInput.value = this.customName;
    lobbyInput.placeholder = defaultNameFor(this.avatarId);
    this.$('personLocal').setAttribute('aria-label', name);
    const remote = this.remoteName;
    document.querySelectorAll('[data-remote-name]').forEach(element => { element.textContent = remote; });
    this.$('personRemote').setAttribute('aria-label', remote);
    this.ui.setRemoteName(remote);
  }

  bindNameEditing() {
    const lobbyInput = this.$('lobbyName');
    lobbyInput.addEventListener('input', () => this.setLocalName(lobbyInput.value, { fromInput: true }));
    lobbyInput.addEventListener('blur', () => { lobbyInput.value = this.customName; });
    const button = this.$('nameLocalBtn');
    const input = this.$('nameLocalInput');
    const finish = save => {
      if (input.classList.contains('hidden')) return;
      if (save) this.setLocalName(input.value);
      input.classList.add('hidden');
      button.classList.remove('hidden');
      button.focus();
    };
    button.addEventListener('click', () => {
      input.value = this.customName;
      input.placeholder = defaultNameFor(this.avatarId);
      button.classList.add('hidden');
      input.classList.remove('hidden');
      input.focus();
      input.select();
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      else if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    });
    input.addEventListener('blur', () => finish(true));
  }

  bindControls() {
    const pairs = [
      { picker: this.$('avatarPicker'), triggers: [this.$('avatarLocalBtn')], focus: this.$('avatarLocalBtn') },
      { picker: this.$('lobbyPicker'), triggers: [this.$('lobbyAvatarBtn')], focus: this.$('lobbyAvatarBtn') }
    ];
    for (const { picker, triggers, focus } of pairs) {
      const setOpen = open => {
        picker.classList.toggle('hidden', !open);
        triggers.forEach(trigger => trigger.setAttribute('aria-expanded', String(open)));
      };
      triggers.forEach(trigger => trigger.addEventListener('click', event => { event.stopPropagation(); setOpen(picker.classList.contains('hidden')); }));
      picker.addEventListener('click', event => {
        const option = event.target.closest('.picker-option');
        if (!option) return;
        this.setLocalAvatar(option.dataset.avatar);
        setOpen(false);
      });
      document.addEventListener('click', event => { if (!picker.classList.contains('hidden') && !picker.contains(event.target)) setOpen(false); });
      document.addEventListener('keydown', event => { if (event.key === 'Escape' && !picker.classList.contains('hidden')) { setOpen(false); focus.focus(); } });
    }

    this.$('voiceMicBtn').addEventListener('click', () => this.$('micBtn').click());
    this.$('lobbyMicBtn').addEventListener('click', () => this.$('micBtn').click());
    this.$('lobbyCamBtn').addEventListener('click', () => this.$('cameraBtn').click());
    this.$('mutedSpeechUnmuteBtn')?.addEventListener('click', () => { if (this.media.isMicMuted()) this.$('micBtn').click(); });
    this.$('mutedSpeechDismissBtn')?.addEventListener('click', () => {
      this.mutedSpeechDetector?.dismiss(performance.now());
      this.setMutedSpeechVisible(false);
    });
    const volume = this.$('remoteVolume');
    volume.addEventListener('input', () => {
      this.settings.volume = Number(volume.value);
      if (this.settings.volume > 0) this.settings.muted = false;
      this.applyVolume();
      this.saveSettings();
    });
    this.$('remoteMuteBtn').addEventListener('click', () => {
      this.settings.muted = !this.settings.muted;
      if (!this.settings.muted && this.settings.volume === 0) this.settings.volume = 60;
      this.applyVolume();
      this.saveSettings();
    });
  }

  setLocalAvatar(id) {
    if (id === this.avatarId) return;
    this.avatarId = id;
    saveAvatarId(id);
    this.renderAvatars();
    this.renderNames();
    for (const element of ['avatarLocal', 'lobbyAvatar']) pop(this.$(element));
    this.profileListeners.forEach(listener => listener());
  }

  // Nome vazio volta ao nome do avatar. `fromInput` evita reescrever o campo enquanto a pessoa digita.
  setLocalName(value, { fromInput = false } = {}) {
    const name = sanitizeName(value);
    if (name === this.customName) return;
    this.customName = name;
    saveCustomName(name);
    if (fromInput) {
      const input = this.$('lobbyName');
      const keep = input.value;
      this.renderNames();
      input.value = keep;
    } else this.renderNames();
    this.profileListeners.forEach(listener => listener());
  }

  setRemoteState(state) {
    const previous = this.remote?.avatar;
    const previousName = this.remoteName;
    this.remote = state;
    this.renderAvatars();
    this.renderNames();
    if (state?.avatar && state.avatar !== previous) pop(this.$('avatarRemote'));
    if (state && this.remoteName !== previousName) pop(this.$('nameRemote'));
    this.$('personRemote').dataset.present = String(Boolean(state));
    this.renderStates();
  }

  shouldRouteOutput() {
    return Boolean(!this.settings.muted && this.settings.volume > 100) || this.output.unilateral;
  }

  applyVolume() {
    const { volume, muted } = this.settings;
    const audio = this.$('remoteAudio');
    if (!this.shouldRouteOutput() && this.output.nodes) {
      this.disposeOutput();
      this.output.key = '';
      this.output.active = false;
    }
    const routed = this.output.active;
    audio.volume = routed ? 1 : Math.min(1, volume / 100);
    audio.muted = routed ? true : muted;
    this.applyOutputGain();
    const slider = this.$('remoteVolume');
    slider.value = String(volume);
    slider.style.setProperty('--fill', `${muted ? 0 : volume / 2}%`);
    slider.style.setProperty('--fill-base', `${muted ? 0 : Math.min(volume, 100) / 2}%`);
    slider.dataset.over = String(!muted && volume > 100);
    this.$('remoteVolumeText').textContent = muted ? 'Mudo' : `${volume}%`;
    const button = this.$('remoteMuteBtn');
    button.setAttribute('aria-pressed', String(muted));
    button.setAttribute('aria-label', muted ? 'Reativar o som do convidado' : 'Silenciar o convidado');
    button.dataset.level = muted || volume === 0 ? 'off' : volume < 50 ? 'low' : 'high';
    this.renderStates();
  }

  applyOutputGain() {
    const { nodes, makeup } = this.output;
    if (!nodes || !this.context) return;
    const level = this.settings.muted ? 0 : this.settings.volume / 100;
    nodes.gain.gain.setTargetAtTime(level * makeup, this.context.currentTime, 0.05);
  }

  // Monitoramento estéreo passivo (sem destino de saída): detecta se uma fonte estéreo chega
  // apenas em um lado sem precisar desviar o áudio normal do <audio id="remoteAudio"> (preservando AEC3).
  disposeStereoProbe() {
    const probe = this.stereoProbe;
    for (const node of [probe.source, probe.up, probe.splitter, probe.left, probe.right]) {
      try { node?.disconnect(); } catch { /* já desconectado */ }
    }
    probe.source = probe.up = probe.splitter = probe.left = probe.right = probe.dataL = probe.dataR = null;
    probe.leftLevel = probe.rightLevel = 0;
    probe.unilateralSince = 0;
  }

  updateStereoProbe(tracks, key, now) {
    const probe = this.stereoProbe;
    if (key !== probe.key) {
      this.disposeStereoProbe();
      probe.key = key;
      this.output.unilateral = false;
      if (tracks.length) {
        try {
          const context = this.context;
          const source = context.createMediaStreamSource(new MediaStream(tracks));
          const up = context.createGain();
          up.channelCount = 2; up.channelCountMode = 'explicit'; up.channelInterpretation = 'speakers';
          const splitter = context.createChannelSplitter(2);
          const left = context.createAnalyser();
          const right = context.createAnalyser();
          left.fftSize = right.fftSize = 512;
          source.connect(up);
          up.connect(splitter);
          splitter.connect(left, 0);
          splitter.connect(right, 1);
          probe.source = source;
          probe.up = up;
          probe.splitter = splitter;
          probe.left = left;
          probe.right = right;
          probe.dataL = new Uint8Array(512);
          probe.dataR = new Uint8Array(512);
        } catch { this.disposeStereoProbe(); }
      }
    }
    if (!probe.left || !probe.right || this.output.unilateral) return;
    probe.leftLevel = Math.max(this.rms(probe.left, probe.dataL), probe.leftLevel * 0.92);
    probe.rightLevel = Math.max(this.rms(probe.right, probe.dataR), probe.rightLevel * 0.92);
    const loud = Math.max(probe.leftLevel, probe.rightLevel);
    if (loud > 0.015 && Math.min(probe.leftLevel, probe.rightLevel) < loud * 0.12) {
      if (!probe.unilateralSince) probe.unilateralSince = now;
      else if (now - probe.unilateralSince >= 450) this.output.unilateral = true;
    } else {
      probe.unilateralSince = 0;
    }
  }

  // Roteamento Web Audio sob demanda: usado apenas para boost > 100% ou fonte estéreo unilateral.
  // De 0% a 100% em áudio normal, o som sai direto pelo <audio id="remoteAudio"> para manter o AEC3 intacto.
  buildOutput(tracks) {
    const context = this.context;
    const source = context.createMediaStreamSource(new MediaStream(tracks));
    const mono = context.createGain();
    mono.channelCount = 1; mono.channelCountMode = 'explicit'; mono.channelInterpretation = 'speakers';
    const gain = context.createGain();
    const limiter = context.createDynamicsCompressor();
    limiter.threshold.value = -2; limiter.knee.value = 6; limiter.ratio.value = 12; limiter.attack.value = 0.005; limiter.release.value = 0.12;
    const sink = context.createMediaStreamDestination();
    source.connect(mono);
    mono.connect(gain);
    gain.connect(limiter);
    limiter.connect(sink);
    const out = this.$('voiceOut');
    out.srcObject = sink.stream;
    this.output.blocked = false;
    out.play().catch(() => { this.output.blocked = true; });
    this.output.nodes = { source, mono, gain, limiter, sink };
  }

  disposeOutput() {
    const { nodes } = this.output;
    if (nodes) for (const node of [nodes.source, nodes.mono, nodes.gain, nodes.limiter, nodes.sink]) { try { node.disconnect(); } catch { /* já desconectado */ } }
    this.output.nodes = null;
    this.$('voiceOut').srcObject = null;
    this.output.makeup = 1;
  }

  rms(analyser, data) {
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (const value of data) { const x = (value - 128) / 128; sum += x * x; }
    return Math.sqrt(sum / data.length);
  }

  updateOutput(now = performance.now()) {
    const output = this.output;
    const stream = this.$('remoteAudio').srcObject;
    const tracks = stream ? stream.getAudioTracks().filter(track => track.readyState === 'live') : [];
    const key = tracks.map(track => track.id).join(',');
    this.updateStereoProbe(tracks, key, now);
    const needRoute = tracks.length > 0 && this.shouldRouteOutput();
    if (!needRoute) {
      if (output.nodes || output.active) {
        this.disposeOutput();
        output.key = '';
        output.active = false;
        this.applyVolume();
      }
      return;
    }
    if (key !== output.key || !output.nodes) {
      this.disposeOutput();
      output.key = key;
      try { this.buildOutput(tracks); } catch { this.disposeOutput(); }
    }
    const makeup = output.unilateral ? 2 : 1;
    if (makeup !== output.makeup) { output.makeup = makeup; this.applyOutputGain(); }
    const active = Boolean(output.nodes) && this.context.state === 'running' && !output.blocked;
    if (active !== output.active) { output.active = active; this.applyVolume(); }
  }

  setMutedSpeechVisible(visible) {
    const alert = this.$('mutedSpeechAlert');
    if (alert) alert.classList.toggle('hidden', !visible);
  }

  renderStates() {
    const micOn = this.media.isMicActive();
    const micMuted = this.media.isMicMuted();
    const mic = this.$('voiceMicBtn');
    mic.setAttribute('aria-pressed', String(micOn));
    mic.setAttribute('aria-label', micOn ? 'Silenciar microfone' : 'Ativar microfone');
    this.$('personLocal').dataset.mic = micOn ? 'on' : micMuted ? 'muted' : 'off';
    const lobbyMic = this.$('lobbyMicBtn');
    lobbyMic.setAttribute('aria-pressed', String(micOn));
    lobbyMic.setAttribute('aria-label', micOn ? 'Desligar microfone' : 'Ativar microfone');
    this.$('lobbyPreview').dataset.mic = micOn ? 'on' : 'off';
    this.$('personRemote').dataset.mic = this.remote?.mic ? 'on' : 'off';
    this.$('personRemote').dataset.muted = String(this.settings.muted);
    if (!this.media.inCall || !micMuted) {
      this.mutedSpeechDetector?.reset();
      this.setMutedSpeechVisible(false);
    }
    this.paintStates();
  }

  paintStates() {
    const local = this.meters.local;
    const remote = this.meters.remote;
    const micOn = this.media.isMicActive();
    const micMuted = this.media.isMicMuted();
    const stateLocal = this.$('stateLocal');
    if (micMuted) {
      stateLocal.textContent = 'Microfone silenciado';
      stateLocal.title = 'Seu áudio não está sendo enviado. O microfone fica em espera só para avisar se você falar silenciado.';
    } else {
      stateLocal.textContent = !micOn ? 'Microfone desligado' : local.speaking ? 'Falando' : 'Ouvindo';
      stateLocal.removeAttribute('title');
    }
    const present = Boolean(this.remote);
    this.$('stateRemote').textContent = !present ? 'Aguardando outra pessoa' : this.settings.muted ? 'Silenciado por você' : !this.remote.mic ? 'Microfone desligado' : remote.speaking ? 'Falando' : 'Ouvindo';
  }

  setLevelVar(id, value) {
    if (this.lastLevels.get(id) === value) return;
    this.lastLevels.set(id, value);
    this.$(id).style.setProperty('--level', value);
  }

  tick(now) {
    this.frame = requestAnimationFrame(next => this.tick(next));
    if (now - this.lastTick < 33) return;
    this.lastTick = now;
    const hasAudio = this.media.isMicCapturing() || this.$('remoteAudio').srcObject;
    if (!hasAudio && !this.meters.local.level && !this.meters.remote.level) {
      if (!this.output.nodes && this.context?.state === 'running') this.context.suspend().catch(() => {});
      return;
    }
    if (!this.context) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) return;
      try { this.context = new AudioContext({ latencyHint: 'interactive' }); }
      catch { try { this.context = new AudioContext(); } catch { return; } }
    }
    if (this.context.state !== 'running') {
      this.context.resume().catch(() => {});
      if (this.output.active) { this.output.active = false; this.applyVolume(); }
      return;
    }
    this.updateOutput(now);
    const mutedInCall = Boolean(this.media.inCall && this.media.isMicMuted());
    const remoteMeter = this.meters.remote.read(this.context, now);
    const telemetry = mutedInCall
      ? (this.media.getSpeechTelemetry?.(now) || { vad: 0, rms: 0, rmsOut: 0, vadFresh: false, rmsOutFresh: false })
      : null;
    const needVoiceBand = Boolean(
      mutedInCall &&
      !telemetry.vadFresh &&
      !telemetry.rmsOutFresh &&
      !(this.media.audioProfile === 'natural' && remoteMeter.speaking)
    );
    const localMeter = this.meters.local.read(this.context, now, { needVoiceBand });
    const inCall = Boolean(this.media.inCall);
    const sides = [
      ['local', localMeter, inCall ? ['personLocal'] : ['lobbyPreview']],
      ['remote', remoteMeter, inCall ? ['personRemote'] : []]
    ];
    let changed = false;
    for (const [side, meter, ids] of sides) {
      const speaking = meter.speaking && (side === 'local' ? this.media.isMicActive() : Boolean(this.remote?.mic));
      const level = speaking ? meter.level.toFixed(3) : '0.000';
      for (const id of ids) {
        this.setLevelVar(id, level);
        const element = this.$(id);
        if (element.dataset.speaking !== String(speaking)) { element.dataset.speaking = String(speaking); changed = true; }
      }
    }
    const micLevel = (this.media.isMicActive() ? localMeter.level : 0).toFixed(3);
    this.setLevelVar(inCall ? 'micMeter' : 'lobbyMeter', micLevel);
    if (this.mutedSpeechDetector && (mutedInCall || this.mutedSpeechDetector.visible)) {
      const t = telemetry || { vad: 0, rms: 0, rmsOut: 0, vadFresh: false, rmsOutFresh: false };
      const alert = this.mutedSpeechDetector.update({
        now,
        mutedInCall,
        rms: (t.vadFresh || t.rmsOutFresh) ? t.rms : localMeter.rms,
        voiceBandRatio: localMeter.voiceBandRatio,
        vad: t.vad,
        vadFresh: t.vadFresh,
        rmsOut: t.rmsOut,
        rmsOutFresh: t.rmsOutFresh,
        remoteSpeaking: remoteMeter.speaking,
        echoCancellation: this.media.getCaptureSettings?.().echoCancellation
      });
      if (alert.changed) {
        this.setMutedSpeechVisible(alert.visible);
        if (alert.visible) this.onMutedSpeechAlert?.();
      }
    }
    if (changed) this.paintStates();
  }
}
