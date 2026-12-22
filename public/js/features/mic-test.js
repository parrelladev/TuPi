// Teste rápido de microfone (3 s): grava a faixa de áudio que realmente seria enviada
// (pós-cancelamento de ruído) e reproduz localmente sem risco de microfonia.
const TEST_DURATION_MS = 3000;

export class MicTest {
  constructor(ui, media, speaker) {
    this.ui = ui;
    this.media = media;
    this.speaker = speaker;
    this.state = 'idle'; // 'idle' | 'recording' | 'playing'
    this.recorder = null;
    this.chunks = [];
    this.timer = null;
    this.countdownTimer = null;
    this.audio = null;
    this.url = null;
    this.runId = 0;

    for (const id of ['lobbyMicTestBtn', 'micTest']) {
      ui.$(id)?.addEventListener('click', () => { void this.toggle(); });
    }
    this.render('idle');
  }

  async toggle() {
    if (this.state !== 'idle') {
      this.stop();
      return;
    }
    const runId = ++this.runId;
    if (!this.media.isMicActive()) {
      const ok = await this.media.enableMic({ silent: false });
      if (!ok || runId !== this.runId) return;
    }
    this.media.noiseCanceller?.resumeIfNeeded?.();
    const track = this.media.getOutboundAudioTrack();
    if (!track || track.readyState !== 'live') {
      this.ui.notify('Ative o microfone para testar o áudio.');
      return;
    }
    if (typeof MediaRecorder !== 'function') {
      this.ui.notify('Este navegador não oferece gravação para teste de microfone.');
      return;
    }

    let recorder;
    try {
      recorder = new MediaRecorder(new MediaStream([track]));
    } catch {
      this.ui.notify('Não foi possível iniciar o teste de microfone.');
      return;
    }

    this.recorder = recorder;
    this.chunks = [];
    this.state = 'recording';
    let remaining = Math.ceil(TEST_DURATION_MS / 1000);
    this.render('recording', remaining);

    recorder.ondataavailable = event => {
      if (event.data && event.data.size > 0) this.chunks.push(event.data);
    };
    recorder.onerror = () => {
      if (runId !== this.runId) return;
      this.stop();
      this.ui.notify('Não foi possível gravar o teste de microfone.');
    };
    recorder.onstop = () => {
      if (runId !== this.runId) return;
      clearInterval(this.countdownTimer);
      clearTimeout(this.timer);
      this.countdownTimer = this.timer = null;
      this.recorder = null;
      const chunks = this.chunks;
      this.chunks = [];
      if (!chunks.length) {
        this.stop();
        this.ui.notify('Nenhum áudio capturado no teste.');
        return;
      }
      const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' });
      void this.playBlob(blob, runId);
    };

    try {
      recorder.start();
    } catch {
      this.stop();
      this.ui.notify('Não foi possível iniciar o teste de microfone.');
      return;
    }

    this.countdownTimer = setInterval(() => {
      if (runId !== this.runId || this.state !== 'recording') return;
      remaining = Math.max(1, remaining - 1);
      this.render('recording', remaining);
    }, 1000);

    this.timer = setTimeout(() => {
      if (runId !== this.runId || this.recorder?.state !== 'recording') return;
      try { this.recorder.stop(); } catch { this.stop(); }
    }, TEST_DURATION_MS);
  }

  async playBlob(blob, runId) {
    if (runId !== this.runId) return;
    this.state = 'playing';
    this.render('playing');
    const url = URL.createObjectURL(blob);
    const audio = new Audio(url);
    this.url = url;
    this.audio = audio;
    const done = () => {
      if (runId === this.runId) this.stop();
    };
    audio.addEventListener('ended', done, { once: true });
    audio.addEventListener('error', () => {
      if (runId !== this.runId) return;
      this.stop();
      this.ui.notify('Não foi possível reproduzir o teste de microfone.');
    }, { once: true });
    try {
      await this.speaker?.applyTo?.(audio);
      if (runId !== this.runId) return;
      await audio.play();
    } catch {
      if (runId !== this.runId) return;
      this.stop();
      this.ui.notify('Não foi possível reproduzir o teste de microfone.');
    }
  }

  stop() {
    this.runId++;
    clearInterval(this.countdownTimer);
    clearTimeout(this.timer);
    this.countdownTimer = this.timer = null;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder && recorder.state !== 'inactive') {
      try { recorder.ondataavailable = recorder.onstop = recorder.onerror = null; recorder.stop(); } catch { /* já parado */ }
    }
    this.chunks = [];
    if (this.audio) {
      try { this.audio.pause(); this.audio.src = ''; } catch { /* ignorar */ }
      this.audio = null;
    }
    if (this.url) {
      try { URL.revokeObjectURL(this.url); } catch { /* ignorar */ }
      this.url = null;
    }
    this.state = 'idle';
    this.render('idle');
  }

  render(state, remaining = 3) {
    const busy = state !== 'idle';
    const lobbyBtn = this.ui.$('lobbyMicTestBtn');
    const lobbyValue = this.ui.$('lobbyMicTestValue');
    if (lobbyBtn) {
      lobbyBtn.setAttribute('aria-pressed', String(busy));
      lobbyBtn.dataset.state = state;
      const icon = lobbyBtn.querySelector('i');
      if (icon) icon.className = busy ? 'ph-fill ph-stop' : 'ph-fill ph-play';
      lobbyBtn.setAttribute('aria-label',
        state === 'recording' ? `Gravando teste de microfone (${remaining}s). Clique para parar.`
        : state === 'playing' ? 'Reproduzindo teste de microfone. Clique para parar.'
        : 'Testar microfone: grava 3 segundos do áudio enviado e reproduz'
      );
    }
    if (lobbyValue) {
      lobbyValue.textContent = state === 'recording' ? `Gravando ${remaining}s…`
        : state === 'playing' ? 'Ouvindo…'
        : 'Gravar';
    }
    const menuBtn = this.ui.$('micTest');
    if (menuBtn) {
      menuBtn.setAttribute('aria-pressed', String(busy));
      const iconClass = busy ? 'ph-fill ph-stop' : 'ph-fill ph-play';
      const label = state === 'recording' ? `${remaining}s…`
        : state === 'playing' ? 'Ouvindo…'
        : 'Testar';
      menuBtn.replaceChildren(
        Object.assign(document.createElement('i'), { className: iconClass }),
        label
      );
      menuBtn.firstElementChild.setAttribute('aria-hidden', 'true');
    }
  }
}
