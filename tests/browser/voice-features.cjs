'use strict';

const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

(async () => {
  const root = path.resolve(__dirname, '../..');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tupi-voice-browser-'));
  const server = spawn(process.execPath, [path.join(root, 'server.js')], {
    cwd: root,
    env: { ...process.env, PORT: '3141', HOST: '127.0.0.1', BOARD_DATA_DIR: dir, ICE_SERVERS: '[]' },
    stdio: 'pipe'
  });
  let browser;
  const errors = [];
  const consoleErrors = [];
  try {
    await new Promise((resolve, reject) => {
      server.stdout.once('data', resolve);
      server.once('error', reject);
      server.once('exit', code => reject(new Error(`Servidor encerrou: ${code}`)));
    });
    browser = await chromium.launch({
      headless: true,
      channel: process.env.BROWSER_CHANNEL || 'msedge'
    });
    const contexts = await Promise.all([browser.newContext(), browser.newContext()]);
    const pages = await Promise.all(contexts.map(context => context.newPage()));

    for (const page of pages) {
      page.setDefaultTimeout(15000);
      page.on('pageerror', error => errors.push(error.message));
      page.on('console', msg => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });
      await page.addInitScript(() => {
        // Cria um sinal sintético controlado (440 Hz) via Web Audio para testar supressão DF3 e aviso de fala mutada.
        window.__setFakeMicLevel = () => {};
        window.__df3Telemetry = null;
        const OrigWorkletNode = AudioWorkletNode;
        window.AudioWorkletNode = class extends OrigWorkletNode {
          constructor(ctx, name, opts) {
            super(ctx, name, opts);
            if (name === 'deepfilternet3-processor') {
              this.port.addEventListener('message', event => {
                if (event.data?.type === 'telemetry') window.__df3Telemetry = event.data;
              });
            }
          }
        };
        window.mutedSpeechSoundNotes = [];
        const origSetValueAtTime = AudioParam.prototype.setValueAtTime;
        AudioParam.prototype.setValueAtTime = function (value, at) {
          if (value === 520) window.mutedSpeechSoundNotes.push(at);
          return origSetValueAtTime.call(this, value, at);
        };
        if (!navigator.mediaDevices) navigator.mediaDevices = {};
        navigator.mediaDevices.getUserMedia = async constraints => {
          if (constraints?.audio) {
            const ctx = window.__fakeMicCtx || new AudioContext();
            window.__fakeMicCtx = ctx;
            if (ctx.state === 'suspended') ctx.resume().catch(() => {});
            const osc = ctx.createOscillator();
            osc.type = 'triangle';
            osc.frequency.value = 440;
            const gain = ctx.createGain();
            gain.gain.value = window.__fakeMicGain ?? 0;
            const dest = ctx.createMediaStreamDestination();
            osc.connect(gain).connect(dest);
            osc.start();
            window.__setFakeMicLevel = level => {
              window.__fakeMicGain = level;
              gain.gain.setValueAtTime(level, ctx.currentTime);
            };
            window.__scheduleFakeBursts = (level = 0.4, count = 4, onSec = 0.015, periodSec = 0.15) => {
              const base = ctx.currentTime + 0.02;
              gain.gain.setValueAtTime(0, base);
              for (let i = 0; i < count; i++) {
                const start = base + i * periodSec;
                gain.gain.setValueAtTime(level, start);
                gain.gain.setValueAtTime(0, start + onSec);
              }
            };
            const track = dest.stream.getAudioTracks()[0];
            const origStop = track.stop.bind(track);
            track.stop = () => { try { osc.stop(); } catch {} origStop(); };
            return dest.stream;
          }
          throw new Error('video not mocked');
        };
        navigator.mediaDevices.enumerateDevices = async () => [
          { deviceId: 'fake-mic', kind: 'audioinput', label: 'Fake Mic' }
        ];
      });
      await page.goto('http://127.0.0.1:3141/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    }

    const [a, b] = pages;

    // 1. Lobby abre com o microfone ativo automaticamente.
    for (const page of pages) {
      await page.waitForFunction(() => document.querySelector('#lobbyPreview').dataset.mic === 'on');
    }

    // 2. Toggle de cancelamento de ruído no lobby mostra rótulo único Ligado/Desligado (com DF3 ativo no title) e persiste no localStorage.
    await a.waitForFunction(() => document.querySelector('#lobbyNoiseValue').textContent === 'Ligado' && (document.querySelector('#lobbyNoiseBtn').title || '').includes('DeepFilterNet3'), { timeout: 20000 });
    assert.equal(await a.locator('#lobbyNoiseValue').textContent(), 'Ligado');
    assert.equal(await a.locator('#noiseMenuValue').textContent(), 'Ligado');
    await a.locator('#lobbyNoiseBtn').click();
    assert.equal(await a.evaluate(() => localStorage.getItem('tupi-audio-profile')), 'off');
    assert.equal(await a.locator('#lobbyNoiseValue').textContent(), 'Desligado');
    assert.equal(await a.locator('#noiseMenuValue').textContent(), 'Desligado');
    await a.locator('#lobbyNoiseBtn').click();
    assert.equal(await a.evaluate(() => localStorage.getItem('tupi-audio-profile')), 'on');
    await a.waitForFunction(() => document.querySelector('#lobbyNoiseValue').textContent === 'Ligado' && (document.querySelector('#lobbyNoiseBtn').title || '').includes('DeepFilterNet3'), { timeout: 15000 });
    assert.equal(await a.locator('#lobbyNoiseValue').textContent(), 'Ligado');

    // 3. Entrar na chamada mantém o microfone ativo para ambos e usa reprodução direta (<audio id="remoteAudio">) em 100%.
    await a.locator('#lobbyJoinBtn').click();
    await b.locator('#lobbyJoinBtn').click();
    for (const page of pages) {
      await page.waitForFunction(() => document.querySelector('#chatStatus').textContent === 'Conectado');
      await page.waitForFunction(() => document.querySelector('#personLocal').dataset.mic === 'on');
    }
    const directAudio = await a.evaluate(() => ({
      remoteMuted: document.querySelector('#remoteAudio').muted,
      voiceOutActive: Boolean(document.querySelector('#voiceOut').srcObject)
    }));
    assert.equal(directAudio.remoteMuted, false);
    assert.equal(directAudio.voiceOutActive, false);

    // 3b. Medidor local reflete o áudio pós-DF3 (tom contínuo é suprimido no medidor visual).
    await a.evaluate(() => {
      window.__fakeMicCtx?.resume?.();
      window.__setFakeMicLevel(0.25);
    });
    await a.waitForFunction(() => window.__df3Telemetry && window.__df3Telemetry.rmsIn > 0.08, { timeout: 8000 }).catch(() => {});
    await a.waitForTimeout(350);
    const postFilterLevel = await a.evaluate(() => parseFloat(document.querySelector('#micMeter').style.getPropertyValue('--level') || '0'));
    assert.ok(postFilterLevel < 0.08, `medidor local pós-DF3 deveria ficar baixo, veio ${postFilterLevel}`);

    // 3c. Rajadas curtas com precisão de amostra simulando cliques de teclado (15 ms a cada 150 ms) são mantidas fechadas pelo PauseGate.
    await a.evaluate(() => window.__setFakeMicLevel(0));
    await a.waitForTimeout(150);
    await a.evaluate(() => window.__scheduleFakeBursts(0.4, 4, 0.015, 0.15));
    await a.waitForTimeout(700);
    const keyboardLevel = await a.evaluate(() => parseFloat(document.querySelector('#micMeter').style.getPropertyValue('--level') || '0'));
    assert.ok(keyboardLevel < 0.08, `cliques curtos (teclado) deveriam ser suprimidos pelo PauseGate, veio ${keyboardLevel}`);
    await a.evaluate(() => window.__setFakeMicLevel(0));

    // 3d. Mute/unmute em 1 clique responde imediatamente.
    await a.locator('#micBtn').click();
    await a.waitForFunction(() => document.querySelector('#personLocal').dataset.mic === 'muted');
    await a.locator('#micBtn').click();
    await a.waitForFunction(() => document.querySelector('#personLocal').dataset.mic === 'on');

    // 4. Mutar durante a chamada entra em soft-mute e o peer remoto vê mic desligado.
    await a.locator('#micBtn').click();
    await a.waitForFunction(() => document.querySelector('#personLocal').dataset.mic === 'muted');
    assert.equal(await a.locator('#stateLocal').textContent(), 'Microfone silenciado');
    await b.waitForFunction(() => document.querySelector('#personRemote').dataset.mic === 'off');

    // 5. Com cancelamento ligado (DeepFilterNet3), tom contínuo sintético (não-voz) deve ser fortemente suprimido
    //    sem gerar falso positivo no aviso de fala silenciada.
    await a.evaluate(() => {
      window.__fakeMicCtx?.resume?.();
      window.__setFakeMicLevel(0.25);
    });
    await a.waitForFunction(() => window.__df3Telemetry && window.__df3Telemetry.rmsIn > 0.08 && window.__df3Telemetry.rmsOut < 0.005, { timeout: 8000 });
    const df3Stats = await a.evaluate(() => window.__df3Telemetry);
    const attenuationDb = 20 * Math.log10(df3Stats.rmsOut / df3Stats.rmsIn);
    assert.ok(attenuationDb < -25, `atenuação DF3 insuficiente: ${attenuationDb.toFixed(1)} dB`);
    assert.equal(await a.locator('#mutedSpeechAlert').isVisible(), false);
    assert.equal(await a.evaluate(() => window.mutedSpeechSoundNotes.length), 0);

    // 6. Desligando o cancelamento pelo menu Mais na chamada, o sinal vocal dispara o aviso e toca o som uma vez.
    await a.locator('#moreBtn').click();
    await a.locator('#noiseMenuBtn').click();
    await a.waitForFunction(() => document.querySelector('#noiseMenuValue').textContent === 'Desligado');
    await a.locator('#moreBtn').click();
    await a.evaluate(() => {
      window.__fakeMicCtx?.resume?.();
      window.__setFakeMicLevel(0.25);
    });
    await a.locator('#mutedSpeechAlert').waitFor({ state: 'visible', timeout: 8000 });
    await a.waitForFunction(() => window.mutedSpeechSoundNotes.length === 1);

    // 7. Clicar em "Ativar (M)" desmuta instantaneamente, esconde o aviso e não toca som extra.
    await a.locator('#mutedSpeechUnmuteBtn').click();
    await a.locator('#mutedSpeechAlert').waitFor({ state: 'hidden' });
    await a.waitForFunction(() => document.querySelector('#personLocal').dataset.mic === 'on');
    await b.waitForFunction(() => document.querySelector('#personRemote').dataset.mic === 'on');
    await a.evaluate(() => window.__setFakeMicLevel(0));
    assert.equal(await a.evaluate(() => window.mutedSpeechSoundNotes.length), 1);

    assert.deepEqual(errors, [], `pageerrors: ${errors.join('; ')}`);
    assert.deepEqual(consoleErrors, [], `console errors: ${consoleErrors.join('; ')}`);
    console.log(`PASS: saída direta AEC3, toggle on/off (DeepFilterNet3 ${attenuationDb.toFixed(1)} dB), soft-mute, presença remota e aviso visual+sonoro.`);
  } finally {
    await browser?.close();
    server.kill();
    await new Promise(resolve => server.exitCode !== null ? resolve() : server.once('exit', resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
