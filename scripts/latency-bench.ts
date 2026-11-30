/**
 * Measures real per-stage latency of the voice loop against live Gemini + live EspoCRM.
 * Each sample is one user turn sent over the WebSocket; numbers come from the server's own
 * TurnMetricsTracker (GET /api/metrics). Playback start is reported by this client immediately
 * when a clip arrives, i.e. it approximates "time to first audio at the client" on localhost.
 *
 *   pnpm run build && pnpm run bench:latency -- 8
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { closeSharedBrowser } from '../src/browser/espo.js';
import { BINARY_FRAME } from '../src/core/events.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3198;
const SAMPLES = Math.max(1, Number(process.argv[2] ?? 6));

const PROMPTS = [
  'What is the Email field for?',
  'Open the contacts list please.',
  'What does the Account field do?',
  'Is Last Name required?',
  'Open the create contact form.',
  'What is the Description field for?',
];

async function main() {
  const server = spawn(process.execPath, ['dist/server/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DEFAULT_TTS: 'gemini', DEFAULT_VOICE_MODE: 'hybrid' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  try {
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(`http://localhost:${PORT}/health`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }

    const ws = new WebSocket(`ws://localhost:${PORT}/ws`);
    ws.binaryType = 'arraybuffer';
    let turnDone: (() => void) | null = null;
    let ready: (() => void) | null = null;
    const readyP = new Promise<void>((r) => (ready = r));

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.from(data as ArrayBuffer);
        if (buf[0] === BINARY_FRAME.WAV_TTS_OUT) {
          ws.send(JSON.stringify({ type: 'playback_started', epoch: buf.readUInt32BE(1), clipId: buf.readUInt32BE(5) }));
        }
        return;
      }
      const msg = JSON.parse(data.toString());
      if (msg.type === 'session.ready') ready?.();
      if (msg.type === 'turn.metrics') {
        console.log(`  turn ${msg.turnId}: ${JSON.stringify(msg.stages)} tools=${msg.toolCalls} llm=${msg.modelCalls}`);
        turnDone?.();
      }
    });
    await readyP;
    await new Promise((r) => setTimeout(r, 4000)); // let the greeting finish

    for (let i = 0; i < SAMPLES; i++) {
      const done = new Promise<void>((r) => (turnDone = r));
      ws.send(JSON.stringify({ type: 'text', text: PROMPTS[i % PROMPTS.length] }));
      await done;
      await new Promise((r) => setTimeout(r, 2500)); // the clip-level playback reports arrive after turn end
    }

    const metrics = await (await fetch(`http://localhost:${PORT}/api/metrics`)).json();
    console.log('\n| Stage | n | p50 (ms) | p95 (ms) |\n|---|---:|---:|---:|');
    for (const [stage, s] of Object.entries(metrics.stages) as Array<[string, { n: number; p50: number; p95: number }]>) {
      if (s.n) console.log(`| ${stage} | ${s.n} | ${s.p50} | ${s.p95} |`);
    }
    ws.close();
  } finally {
    server.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1000));
    await closeSharedBrowser();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
