'use strict';

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const commonJsFiles = ['server.js', 'server/whiteboard.js', 'tests/browser/whiteboard.cjs', 'tests/browser/activity-notifications.cjs', 'tests/browser/voice-features.cjs', 'public/sw.js', 'public/js/theme-boot.js'];
const moduleFiles = [
  'public/js/features/activity-notifications.js',
  'public/js/features/stage-layout.js',
  'public/js/features/whiteboard/index.js', 'public/js/features/whiteboard/view.js', 'public/js/features/whiteboard/renderer.js', 'public/js/features/whiteboard/export.js', 'public/app.js', 'public/js/ui.js', 'public/js/fx.js', 'public/js/theme.js', 'public/js/core/signaling.js',
  'public/js/core/peer.js', 'public/js/core/quality.js', 'public/js/core/stats.js', 'public/js/core/diagnostics.js', 'public/js/core/diagnostics-runner.js',
  'public/js/features/chat.js', 'public/js/features/media.js',
  'public/js/features/files.js', 'public/js/features/stream-save.js', 'public/js/features/youtube.js',
  'public/js/features/avatars.js', 'public/js/features/presence.js', 'public/js/features/voice.js', 'public/js/features/speaker.js', 'public/js/features/notifier.js', 'public/js/features/screen.js', 'public/js/features/noise-canceller.js', 'public/js/features/muted-speech.js'
];

function check(file, module = false) {
  const args = module ? ['--input-type=module', '--check'] : ['--check', file];
  const result = spawnSync(process.execPath, args, module ? { input: fs.readFileSync(path.join(process.cwd(), file)) } : { cwd: process.cwd(), encoding: 'utf8' });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status || 1;
}

for (const file of commonJsFiles) check(file);
for (const file of moduleFiles) check(file, true);
