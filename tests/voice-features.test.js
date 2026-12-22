'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const mutedSpeechSource = fs.readFileSync('public/js/features/muted-speech.js', 'utf8');
const mutedSpeechModule = import('data:text/javascript;base64,' + Buffer.from(mutedSpeechSource).toString('base64'));

function loadMediaClass(globals = {}) {
  const source = fs.readFileSync('public/js/features/media.js', 'utf8').replace('export class Media', 'class Media');
  const context = {
    MediaStream: class FakeMediaStream {
      constructor(tracks = []) { this.tracks = tracks; }
      getTracks() { return this.tracks; }
      getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
      getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
    },
    window: { isSecureContext: true },
    navigator: { mediaDevices: { getUserMedia: async () => fakeStream(), enumerateDevices: async () => [] } },
    localStorage: { getItem: () => null, setItem: () => {} },
    ...globals
  };
  return vm.runInNewContext(source + '\nMedia', context);
}

let trackSeq = 0;
function fakeTrack(kind = 'audio') {
  return {
    id: `${kind}-${++trackSeq}`,
    kind,
    readyState: 'live',
    enabled: true,
    onended: null,
    stopped: false,
    stop() { this.stopped = true; this.readyState = 'ended'; },
    getSettings() { return { sampleRate: 48000, echoCancellation: true, noiseSuppression: false, autoGainControl: true }; },
    applyConstraints: async () => {}
  };
}

function fakeStream(track = fakeTrack('audio')) {
  return {
    tracks: [track],
    getTracks() { return this.tracks; },
    getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); },
    getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  };
}

function fakeUI() {
  const nodes = new Map();
  const states = [];
  const noiseUpdates = [];
  const $ = id => {
    if (!nodes.has(id)) {
      nodes.set(id, {
        value: id === 'audioProfile' ? 'enhanced' : '',
        checked: true,
        addEventListener() {}
      });
    }
    return nodes.get(id);
  };
  return {
    $,
    states,
    noiseUpdates,
    setMicState: state => states.push(state),
    setNoiseCancellationUI: (profile, options) => noiseUpdates.push({ profile, options }),
    setDevices() {},
    renderCamera() {},
    renderScreen() {},
    setSourceState() {},
    notify() {},
    closeShareSettings() {}
  };
}

test('MutedSpeechDetector: dispara após fala sustentada, tolera micro-pausa e ignora ruído curto', async () => {
  const { MutedSpeechDetector } = await mutedSpeechModule;
  const det = new MutedSpeechDetector();
  // Ruído curto (300 ms) não dispara
  let res;
  for (let t = 0; t <= 300; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.08, voiceBandRatio: 0.8 });
  }
  assert.equal(res.visible, false);
  // Silêncio > 180 ms reseta acumulador
  res = det.update({ now: 600, mutedInCall: true, rms: 0.002, voiceBandRatio: 0.1 });
  assert.equal(res.visible, false);
  // Fala contínua com micro-pausa de 100 ms deve disparar ao atingir >= 650 ms
  for (let t = 700; t <= 1050; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.08, voiceBandRatio: 0.8 });
  }
  assert.equal(res.visible, false);
  // Micro-pausa silábica (100 ms)
  res = det.update({ now: 1150, mutedInCall: true, rms: 0.002, voiceBandRatio: 0.1 });
  assert.equal(res.visible, false);
  for (let t = 1200; t <= 1550; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.08, voiceBandRatio: 0.8 });
  }
  assert.equal(res.visible, true);
});

test('MutedSpeechDetector: auto-hide, cooldowns e reset imediato ao desmutar', async () => {
  const { MutedSpeechDetector } = await mutedSpeechModule;
  const det = new MutedSpeechDetector();
  let res;
  for (let t = 0; t <= 750; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.1, voiceBandRatio: 0.85 });
  }
  assert.equal(res.visible, true);
  // Auto-hide após 4500 ms sem fala
  res = det.update({ now: 750 + 4400, mutedInCall: true, rms: 0.001, voiceBandRatio: 0 });
  assert.equal(res.visible, true);
  res = det.update({ now: 750 + 4550, mutedInCall: true, rms: 0.001, voiceBandRatio: 0 });
  assert.equal(res.visible, false);
  assert.equal(res.changed, true);
  // Durante cooldown de 12 s não reaparece
  for (let t = 6000; t <= 7000; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.1, voiceBandRatio: 0.85 });
  }
  assert.equal(res.visible, false);
  // Após cooldown reaparece
  for (let t = 18000; t <= 18800; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.1, voiceBandRatio: 0.85 });
  }
  assert.equal(res.visible, true);
  // Dispensar manualmente aplica cooldown maior (35 s)
  const dismissed = det.dismiss(18800);
  assert.equal(dismissed.visible, false);
  assert.equal(dismissed.changed, true);
  for (let t = 35000; t <= 36000; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.1, voiceBandRatio: 0.85 });
  }
  assert.equal(res.visible, false);
  // Desmutar reseta imediatamente
  res = det.update({ now: 36050, mutedInCall: false, rms: 0.1, voiceBandRatio: 0.85 });
  assert.equal(res.visible, false);
  // Novo ciclo mutado dispara sem esperar cooldown anterior
  for (let t = 36100; t <= 36900; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.1, voiceBandRatio: 0.85 });
  }
  assert.equal(res.visible, true);
});

test('MutedSpeechDetector: prioriza VAD neural e respeita guarda de eco sem AEC', async () => {
  const { MutedSpeechDetector } = await mutedSpeechModule;
  const det = new MutedSpeechDetector();
  // RMS alto + voz alta, mas VAD neural diz que não é voz (ex: teclado) -> não dispara
  let res;
  for (let t = 0; t <= 900; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.12, voiceBandRatio: 0.9, vad: 0.1, vadFresh: true });
  }
  assert.equal(res.visible, false);
  // Sem echoCancellation e com remoto falando, suprime alerta de eco
  for (let t = 1000; t <= 2000; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.12, voiceBandRatio: 0.9, vadFresh: false, remoteSpeaking: true, echoCancellation: false });
  }
  assert.equal(res.visible, false);
  // VAD neural alto com RMS >= 0.008 dispara mesmo com RMS moderado
  for (let t = 2100; t <= 2900; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.02, voiceBandRatio: 0.2, vad: 0.85, vadFresh: true });
  }
  assert.equal(res.visible, true);
});

test('Media: soft-mute na chamada, hard-stop no lobby e zero vazamento em attachSenders/changeDevice', async () => {
  const streams = [];
  const Media = loadMediaClass({
    navigator: {
      mediaDevices: {
        getUserMedia: async () => { const s = fakeStream(); streams.push(s); return s; },
        enumerateDevices: async () => []
      }
    }
  });
  const ui = fakeUI();
  const sentTracks = [];
  const audioSender = { replaceTrack: async track => { sentTracks.push(track); } };
  const noopSender = { replaceTrack: async () => {} };
  const media = new Media(ui);

  // Auto-liga no lobby
  assert.equal(await media.autoEnableMicForLobby(), true);
  assert.equal(media.isMicActive(), true);
  assert.equal(media.isMicMuted(), false);

  // Mutar no lobby faz hard-stop e impede reabertura automática
  await media.toggleMic();
  assert.equal(media.isMicCapturing(), false);
  assert.equal(streams[0].tracks[0].stopped, true);
  assert.equal(media.userDisabledMicInLobby, true);
  assert.equal(await media.ensureMicForCall(), false);
  assert.equal(media.isMicActive(), false);

  // Usuário reativa manualmente e entra em chamada
  await media.toggleMic();
  assert.equal(media.isMicActive(), true);
  media.setInCall(true);
  await media.attachSenders(audioSender, noopSender, noopSender);
  assert.equal(sentTracks.at(-1), streams[1].tracks[0]);

  // Soft-mute durante a chamada mantém captura viva, mas corta envio (null)
  await media.toggleMic();
  assert.equal(media.isMicCapturing(), true);
  assert.equal(media.isMicActive(), false);
  assert.equal(media.isMicMuted(), true);
  assert.equal(streams[1].tracks[0].stopped, false);
  assert.equal(sentTracks.at(-1), null);
  assert.equal(ui.states.at(-1), 'muted');

  // attachSenders e changeDevice enquanto mutado NUNCA vazam áudio
  await media.attachSenders(audioSender, noopSender, noopSender);
  assert.equal(sentTracks.at(-1), null);
  await media.changeDevice('audioinput', 'mic-2');
  assert.equal(sentTracks.at(-1), null);
  assert.equal(media.isMicMuted(), true);

  // Sair da chamada (setInCall(false)) faz hard-stop no mic silenciado
  media.setInCall(false);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(media.isMicCapturing(), false);
  assert.equal(streams[2].tracks[0].stopped, true);
});

test('Presence.localState retorna mic: false durante soft-mute', async () => {
  const source = fs.readFileSync('public/js/features/presence.js', 'utf8')
    .replace("import { isAvatarId, sanitizeName } from './avatars.js';", 'const isAvatarId = () => true; const sanitizeName = x => x;');
  const { Presence } = await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'));
  const ui = { onLocalMedia() {}, setRemoteFlags() {} };
  const voice = { avatarId: 'fox', name: 'Teste', onProfileChange() {}, setRemoteState() {} };
  const media = {
    micStream: { id: 'raw' },
    isMicActive: () => false,
    cameraStream: null,
    screenStream: null,
    hasScreenAudio: () => false
  };
  const presence = new Presence(ui, media, voice);
  const state = presence.localState();
  assert.equal(state.mic, false);
});

test('MutedSpeechDetector: detecta fala via RMS pós-DeepFilterNet3 (rmsOut)', async () => {
  const { MutedSpeechDetector } = await mutedSpeechModule;
  const det = new MutedSpeechDetector();
  // Ruído pós-DF3 muito baixo não dispara mesmo com RMS bruto alto
  let res;
  for (let t = 0; t <= 900; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.15, voiceBandRatio: 0.9, rmsOut: 0.002, rmsOutFresh: true });
  }
  assert.equal(res.visible, false);
  // Fala pós-DF3 (rmsOut >= 0.015) dispara após >= 650 ms
  for (let t = 1000; t <= 1800; t += 50) {
    res = det.update({ now: t, mutedInCall: true, rms: 0.05, voiceBandRatio: 0.3, rmsOut: 0.04, rmsOutFresh: true });
  }
  assert.equal(res.visible, true);
});

test('Media: toggle on/off mantém AEC ativo, migra localStorage legado e faz hot-swap sem reabrir mic', async () => {
  let getUserMediaCalls = 0;
  const rawStream = fakeStream();
  const rnnoiseTrack = fakeTrack('audio');
  const df3Track = fakeTrack('audio');
  let resolveDf3;
  let rnnoiseDisposed = false;
  let df3Disposed = false;
  let df3Activated = false;
  const suspendCalls = [];
  const telemetryCalls = [];
  const fakeNoiseCanceller = {
    hasDf3Assets: () => false,
    isRunning: () => true,
    setSuspended: paused => suspendCalls.push(paused),
    setTelemetryEnabled: enabled => telemetryCalls.push(enabled),
    process: async (_stream, opts) => {
      if (opts.engine === 'rnnoise') {
        return { stream: fakeStream(rnnoiseTrack), track: rnnoiseTrack, engine: 'rnnoise', active: true, activate() {}, dispose() { rnnoiseDisposed = true; } };
      }
      if (opts.engine === 'df3') {
        return new Promise(resolve => {
          resolveDf3 = () => resolve({ stream: fakeStream(df3Track), track: df3Track, engine: 'df3', active: true, activate() { df3Activated = true; }, dispose() { df3Disposed = true; } });
        });
      }
      return null;
    }
  };
  const fakeDoc = { hidden: false, addEventListener() {} };
  const Media = loadMediaClass({
    document: fakeDoc,
    localStorage: { getItem: key => key === 'tupi-audio-profile' ? 'strong' : null, setItem: () => {} },
    navigator: {
      mediaDevices: {
        getUserMedia: async () => { getUserMediaCalls++; return rawStream; },
        enumerateDevices: async () => []
      }
    }
  });
  const ui = fakeUI();
  const sentTracks = [];
  const audioSender = { replaceTrack: async track => { sentTracks.push(track); } };
  const noopSender = { replaceTrack: async () => {} };
  const media = new Media(ui, { noiseCanceller: fakeNoiseCanceller });
  assert.equal(media.audioProfile, 'on');
  assert.equal(media.audioConstraints('').echoCancellation, true);
  assert.equal(media.audioConstraints('').autoGainControl, false);
  assert.equal(media.audioConstraints('').sampleRate, undefined);

  // Abre imediatamente no mic (sem bloquear em WASM/DF3) e inicia RNNoise (ativo no lobby visível) em segundo plano
  assert.equal(await media.autoEnableMicForLobby(), true);
  assert.equal(getUserMediaCalls, 1);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(suspendCalls.at(-1), false);
  assert.equal(media.getMonitoredMicStream(), media.processedMic.stream);

  // Aba em background no lobby suspende para poupar CPU; ao entrar em chamada reativa
  fakeDoc.hidden = true;
  media.syncNoiseCancellerIdle();
  assert.equal(suspendCalls.at(-1), true);
  media.setInCall(true);
  assert.equal(suspendCalls.at(-1), false);
  fakeDoc.hidden = false;
  await media.attachSenders(audioSender, noopSender, noopSender);
  assert.equal(media.getNoiseCancellationState().engine, 'rnnoise');
  assert.equal(media.getNoiseCancellationState().loading, true);
  assert.equal(sentTracks.at(-1), rnnoiseTrack);

  // Usuário muta ENQUANTO DF3 ainda está carregando (ativa telemetria)
  await media.toggleMic();
  assert.equal(media.isMicMuted(), true);
  assert.equal(telemetryCalls.at(-1), true);
  assert.equal(sentTracks.at(-1), null);

  // DF3 termina de carregar: ativa atomicamente, mantém telemetria ligada e sender em null (zero vazamento!)
  resolveDf3();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(df3Activated, true);
  assert.equal(media.getNoiseCancellationState().engine, 'df3');
  assert.equal(media.getNoiseCancellationState().loading, false);
  assert.equal(rnnoiseDisposed, true);
  assert.equal(df3Disposed, false);
  assert.equal(telemetryCalls.at(-1), true);
  assert.equal(sentTracks.at(-1), null);

  // Ao desmutar, desliga telemetria e envia a track do DF3 instantaneamente
  await media.toggleMic();
  assert.equal(telemetryCalls.at(-1), false);
  assert.equal(sentTracks.at(-1), df3Track);

  // Desligar o cancelamento de ruído faz hot-swap para faixa bruta SEM reabrir getUserMedia e mantendo AEC!
  await media.setAudioProfile('off');
  assert.equal(getUserMediaCalls, 1);
  assert.equal(df3Disposed, true);
  assert.equal(media.getNoiseCancellationState().engine, 'none');
  assert.equal(sentTracks.at(-1), rawStream.tracks[0]);
  assert.equal(media.getMonitoredMicStream(), rawStream);
  assert.equal(media.audioConstraints('').echoCancellation, true);
  assert.equal(media.audioConstraints('').noiseSuppression, false);
  assert.equal(media.audioConstraints('').autoGainControl, true);

  // Migração legada 'natural' -> 'off'
  const mediaLegacyOff = new (loadMediaClass({
    localStorage: { getItem: key => key === 'tupi-audio-profile' ? 'natural' : null, setItem: () => {} }
  }))(fakeUI());
  assert.equal(mediaLegacyOff.audioProfile, 'off');
  assert.equal(mediaLegacyOff.audioConstraints('').autoGainControl, true);
});

test('Voice: saída direta (0–100%) preserva AEC3 sem Web Audio e só roteia acima de 100%', async () => {
  const voiceSource = fs.readFileSync('public/js/features/voice.js', 'utf8')
    .replace(/^import .+;$/gm, '')
    .replace('export class Voice', 'class Voice');
  const context = {
    AVATARS: [],
    avatarById: () => ({ id: 'fox', name: 'Raposa' }),
    avatarMarkup: () => '',
    unknownAvatarMarkup: '',
    loadAvatarId: () => 'fox',
    saveAvatarId: () => {},
    sanitizeName: x => x,
    defaultNameFor: () => 'Raposa',
    loadCustomName: () => '',
    saveCustomName: () => {},
    pop: () => {},
    performance: { now: () => 0 },
    MediaStream: class FakeMediaStream { constructor(t) { this.t = t; } }
  };
  const Voice = vm.runInNewContext(voiceSource + '\nVoice', context);
  const remoteAudio = { srcObject: { getAudioTracks: () => [{ id: 't1', readyState: 'live' }] }, volume: 1, muted: false };
  const voiceOut = { srcObject: null, play: async () => {} };
  const nodes = {
    remoteAudio,
    voiceOut,
    remoteVolume: { value: '100', style: { setProperty() {} }, dataset: {} },
    remoteVolumeText: { textContent: '' },
    remoteMuteBtn: { setAttribute() {}, dataset: {} }
  };
  let disposed = 0;
  let built = 0;
  let streamSourcesCreated = 0;
  const ctx = {
    state: 'running',
    currentTime: 0,
    createMediaStreamSource: () => { streamSourcesCreated++; return { connect() {}, disconnect() {} }; },
    createGain: () => ({ connect() {}, disconnect() {}, gain: { setTargetAtTime() {} } }),
    createDynamicsCompressor: () => ({ connect() {}, disconnect() {}, threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} }),
    createMediaStreamDestination: () => ({ stream: { id: 'sink' }, disconnect() {} }),
    createAnalyser: () => ({ fftSize: 512, connect() {}, disconnect() {}, getByteTimeDomainData(a) { a.fill(128); } })
  };
  const fakeVoice = Object.assign(Object.create(Voice.prototype), {
    $: id => nodes[id],
    context: ctx,
    settings: { volume: 100, muted: false },
    output: { key: '', nodes: null, active: false, blocked: false },
    renderStates() {},
    buildOutput: function (tracks) { built++; Voice.prototype.buildOutput.call(this, tracks); },
    disposeOutput: function () { disposed++; Voice.prototype.disposeOutput.call(this); }
  });

  // 100%: direto no <audio id="remoteAudio">, ZERO Web Audio
  fakeVoice.updateOutput();
  assert.equal(built, 0);
  assert.equal(streamSourcesCreated, 0);
  assert.equal(remoteAudio.muted, false);
  assert.equal(voiceOut.srcObject, null);

  // 150%: ativa Web Audio sob demanda
  fakeVoice.settings.volume = 150;
  fakeVoice.updateOutput();
  assert.equal(built, 1);
  assert.equal(streamSourcesCreated, 1);
  assert.equal(fakeVoice.output.active, true);
  assert.equal(remoteAudio.muted, true);
  assert.ok(voiceOut.srcObject !== null);

  // Volta para 80%: desativa Web Audio e retorna para <audio id="remoteAudio"> direto
  fakeVoice.settings.volume = 80;
  fakeVoice.applyVolume();
  assert.equal(fakeVoice.output.active, false);
  assert.equal(remoteAudio.muted, false);
  assert.equal(remoteAudio.volume, 0.8);
  assert.equal(voiceOut.srcObject, null);
  assert.ok(disposed >= 1);
});

test('Voice: Meter usa getAudioLevel sem criar createMediaStreamSource na faixa remota', async () => {
  const voiceSource = fs.readFileSync('public/js/features/voice.js', 'utf8')
    .replace(/^import .+;$/gm, '')
    .replace('export class Voice', 'class Voice');
  const context = {
    AVATARS: [],
    avatarById: () => ({ id: 'fox', name: 'Raposa' }),
    avatarMarkup: () => '',
    unknownAvatarMarkup: '',
    loadAvatarId: () => 'fox',
    saveAvatarId: () => {},
    sanitizeName: x => x,
    defaultNameFor: () => 'Raposa',
    loadCustomName: () => '',
    saveCustomName: () => {},
    pop: () => {},
    performance: { now: () => 0 },
    MediaStream: class FakeMediaStream { constructor(t) { this.t = t; } }
  };
  const Meter = vm.runInNewContext(voiceSource + '\nMeter', context);
  let sourceCalls = 0;
  const ctx = { createMediaStreamSource: () => { sourceCalls++; return { connect() {}, disconnect() {} }; } };
  const meter = new Meter(() => ({ getAudioTracks: () => [{ id: 't1', readyState: 'live' }] }), { getAudioLevel: () => 0.1 });
  meter.read(ctx, 100);
  assert.equal(sourceCalls, 0);
  assert.equal(meter.speaking, true);
  assert.ok(meter.level >= 0.39);
});

test('Media: mutar/desmutar em chamada atualiza UI em 1 clique mesmo com replaceTrack pendente', async () => {
  const Media = loadMediaClass();
  const ui = fakeUI();
  const releases = [];
  const audioSender = {
    replaceTrack: () => new Promise(resolve => { releases.push(resolve); })
  };
  const noopSender = { replaceTrack: async () => {} };
  const media = new Media(ui);
  await media.autoEnableMicForLobby();
  media.setInCall(true);
  const attachPromise = media.attachSenders(audioSender, noopSender, noopSender);
  await Promise.resolve();

  // Muta enquanto replaceTrack ainda está pendente -> UI atualiza sincronamente em 1 clique
  const mutePromise = media.toggleMic();
  assert.equal(media.isMicMuted(), true);
  assert.equal(ui.states.at(-1), 'muted');

  // Desmuta imediatamente -> UI volta para 'on' sincronamente sem exigir vários cliques
  const unmutePromise = media.toggleMic();
  assert.equal(media.isMicActive(), true);
  assert.equal(ui.states.at(-1), 'on');

  let done = false;
  const all = Promise.allSettled([attachPromise, mutePromise, unmutePromise]).then(() => { done = true; });
  while (!done) {
    while (releases.length) releases.shift()();
    await new Promise(resolve => setImmediate(resolve));
  }
  await all;
});
