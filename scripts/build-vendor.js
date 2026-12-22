'use strict';

// Gera public/vendor a partir de node_modules. Rode `npm run vendor` após atualizar Open Props, Motion, AutoAnimate ou Phosphor,
// ou depois de usar um ícone novo (o CSS do Phosphor contém só os ícones que aparecem em public/).
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const esbuild = require('esbuild');

const root = path.join(__dirname, '..');
const publicDir = path.join(root, 'public');
const out = path.join(publicDir, 'vendor');
fs.mkdirSync(out, { recursive: true });

const openProps = ['easings', 'durations', 'animations', 'sizes', 'shadows', 'zindex'];
const css = openProps.map(name => fs.readFileSync(path.join(root, 'node_modules', 'open-props', `${name}.min.css`), 'utf8')).join('\n');
fs.writeFileSync(path.join(out, 'open-props.css'), css);

const entry = "export { animate } from 'motion/mini';";
esbuild.buildSync({
  stdin: { contents: entry, resolveDir: root, loader: 'js' },
  bundle: true, minify: true, format: 'esm', target: 'es2022', outfile: path.join(out, 'motion.js')
});
esbuild.buildSync({
  entryPoints: [path.join(root, 'node_modules', '@formkit', 'auto-animate', 'index.mjs')],
  bundle: true, minify: true, format: 'esm', target: 'es2022', outfile: path.join(out, 'auto-animate.js')
});
// Extrai o WASM de RNNoise 0.2 do rnnoise-sync.js para public/vendor/rnnoise/rnnoise.wasm
// (mantém o worklet em ~2,5 KB e evita decodificação base64 síncrona na thread de áudio).
const rnnoiseSyncPath = path.join(root, 'node_modules', '@jitsi', 'rnnoise-wasm', 'dist', 'rnnoise-sync.js');
const rnnoiseWasmDir = path.join(out, 'rnnoise');
const rnnoiseWasmPath = path.join(rnnoiseWasmDir, 'rnnoise.wasm');
const rnnoiseMatch = fs.readFileSync(rnnoiseSyncPath, 'utf8').match(/data:application\/octet-stream;base64,([A-Za-z0-9+/=]+)/);
if (!rnnoiseMatch) throw new Error('WASM base64 não encontrado em @jitsi/rnnoise-wasm/dist/rnnoise-sync.js.');
fs.mkdirSync(rnnoiseWasmDir, { recursive: true });
const rnnoiseBytes = Buffer.from(rnnoiseMatch[1], 'base64');
if (!fs.existsSync(rnnoiseWasmPath) || !fs.readFileSync(rnnoiseWasmPath).equals(rnnoiseBytes)) {
  fs.writeFileSync(rnnoiseWasmPath, rnnoiseBytes);
}

esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'rnnoise-worklet-entry.js')],
  bundle: true, minify: true, format: 'esm', target: 'es2022', outfile: path.join(out, 'rnnoise-worklet.js')
});
esbuild.buildSync({
  entryPoints: [path.join(__dirname, 'deepfilternet3-worklet-entry.js')],
  bundle: true, minify: true, format: 'esm', target: 'es2022', outfile: path.join(out, 'deepfilternet3-worklet.js')
});

// Verifica integridade dos assets locais do DeepFilterNet3 (workadventure/noise-suppression, MIT/Apache-2.0).
const DF3_CHECKSUMS = [
  ['deepfilternet3/pkg/df_bg.wasm', '8EBF2B217B80FC128505B993C8D7D7D892DF5A845AB7A2516FED74B76E7FE708'],
  ['deepfilternet3/models/DeepFilterNet3_onnx.tar.gz', 'C94D91F70911001C946E0FABB4AA9ADC37045F45A03B56008CB0C8244CB63616']
];
for (const [rel, expected] of DF3_CHECKSUMS) {
  const full = path.join(out, rel);
  if (!fs.existsSync(full)) { console.warn(`Aviso: asset ausente: public/vendor/${rel}`); continue; }
  const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').toUpperCase();
  if (hash !== expected) throw new Error(`SHA-256 inválido em public/vendor/${rel}: ${hash} !== ${expected}`);
}

// Pré-comprime os arquivos .wasm em sidecars .br (Brotli-11) e .gz (Gzip-9), só quando ausentes ou desatualizados.
for (const rel of ['deepfilternet3/pkg/df_bg.wasm', 'rnnoise/rnnoise.wasm']) {
  const src = path.join(out, rel);
  if (!fs.existsSync(src)) continue;
  const srcStat = fs.statSync(src);
  const brPath = src + '.br';
  const gzPath = src + '.gz';
  const needsBr = !fs.existsSync(brPath) || fs.statSync(brPath).mtimeMs < srcStat.mtimeMs;
  const needsGz = !fs.existsSync(gzPath) || fs.statSync(gzPath).mtimeMs < srcStat.mtimeMs;
  if (!needsBr && !needsGz) continue;
  const raw = fs.readFileSync(src);
  if (needsBr) {
    fs.writeFileSync(brPath, zlib.brotliCompressSync(raw, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length }
    }));
  }
  if (needsGz) {
    fs.writeFileSync(gzPath, zlib.gzipSync(raw, { level: 9 }));
  }
}

// Phosphor Icons: só os ícones usados, nos pesos regular e fill, com fonte woff2.
function sourceFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) { if (!['vendor', 'avatars'].includes(entry.name)) files.push(...sourceFiles(full)); }
    else if (/\.(html|js|css)$/.test(entry.name)) files.push(full);
  }
  return files;
}
const used = new Set();
for (const file of sourceFiles(publicDir)) {
  for (const match of fs.readFileSync(file, 'utf8').matchAll(/\bph-([a-z0-9]+(?:-[a-z0-9]+)*)\b/g)) if (match[1] !== 'fill') used.add(match[1]);
}
const weights = [
  { dir: 'regular', cls: '.ph', family: 'Phosphor', file: 'Phosphor.woff2' },
  { dir: 'fill', cls: '.ph-fill', family: 'Phosphor-Fill', file: 'Phosphor-Fill.woff2' }
];
const phosphorDir = path.join(out, 'phosphor');
fs.mkdirSync(phosphorDir, { recursive: true });
let phosphorCss = '/* Phosphor Icons (MIT) — gerado por scripts/build-vendor.js */\n';
const missing = new Set();
for (const weight of weights) {
  const srcDir = path.join(root, 'node_modules', '@phosphor-icons', 'web', 'src', weight.dir);
  const source = fs.readFileSync(path.join(srcDir, 'style.css'), 'utf8');
  fs.copyFileSync(path.join(srcDir, weight.file), path.join(phosphorDir, weight.file));
  phosphorCss += `@font-face{font-family:"${weight.family}";src:url("./${weight.file}") format("woff2");font-weight:normal;font-style:normal;font-display:block}\n`;
  const base = source.match(new RegExp(`^\\${weight.cls} \\{[\\s\\S]*?^\\}`, 'm'));
  if (!base) throw new Error(`Regra base ${weight.cls} não encontrada.`);
  phosphorCss += base[0].replace(/\/\*[\s\S]*?\*\//g, '').replace(/\n\s*\n/g, '\n') + '\n';
  for (const name of [...used].sort()) {
    const rule = source.match(new RegExp(`\\${weight.cls}\\.ph-${name}:before \\{\\s*content: "([^"]+)";\\s*\\}`));
    if (rule) phosphorCss += `${weight.cls}.ph-${name}:before{content:"${rule[1]}"}\n`;
    else if (weight.dir === 'regular') missing.add(name);
  }
}
if (missing.size) { console.error('Ícones inexistentes no Phosphor:', [...missing].join(', ')); process.exit(1); }
fs.writeFileSync(path.join(phosphorDir, 'phosphor.css'), phosphorCss);
console.log(`Phosphor: ${used.size} ícones`);

function listing(dir, prefix = '') {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) listing(path.join(dir, entry.name), `${prefix}${entry.name}/`);
    else console.log(prefix + entry.name, fs.statSync(path.join(dir, entry.name)).size, 'bytes');
  }
}
listing(out);
