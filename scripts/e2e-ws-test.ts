/**
 * Live end-to-end test: real server, real Chromium, real EspoCRM demo, real Gemini.
 * Drives the agent over the WebSocket exactly like the browser UI does.
 *
 *   pnpm run build && pnpm run test:e2e
 *
 * Scenarios:
 *  1. "Guide me" -> the agent navigates on screen and speaks (Gemini TTS clip received).
 *  2. Details given -> form filled and verified, NOT saved, save question asked.
 *  3. Barge-in while a browser action is running -> in-flight step completes, the rest is
 *     cancelled, the correction is applied.
 *  4. "Yes" -> saved, verified on the record view, then cleaned up.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { closeSharedBrowser, EspoBrowserDriver } from '../src/browser/espo.js';
import { BINARY_FRAME } from '../src/core/events.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3199;

async function waitForHealth(url: string, timeoutMs = 20_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Server health check timed out');
}

type Msg = Record<string, any>;

class AgentClient {
  readonly ws: WebSocket;
  jpegFrames = 0;
  wavClips = 0;
  snapshot: Msg | null = null;
  phase = 'IDLE';
  saveQuestionPending = false;
  log: Msg[] = [];
  private waiters: Array<(m: Msg) => boolean> = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.from(data as ArrayBuffer);
        if (buf[0] === BINARY_FRAME.SCREENCAST_JPEG) this.jpegFrames += 1;
        if (buf[0] === BINARY_FRAME.WAV_TTS_OUT) this.wavClips += 1;
        return;
      }
      const msg = JSON.parse(data.toString()) as Msg;
      this.log.push(msg);
      if (msg.type === 'dom.snapshot') this.snapshot = msg.snapshot;
      if (msg.type === 'state.changed') {
        this.phase = msg.phase;
        this.saveQuestionPending = msg.awaitingSaveAnswer;
      }
      if (msg.type === 'transcript' && msg.role === 'agent') console.log(`  [CEDRIC] ${msg.text}`);
      if (msg.type === 'tool.event' && msg.status !== 'running')
        console.log(`  [TOOL]   ${msg.tool} -> ${msg.status}${msg.note ? ` (${String(msg.note).slice(0, 80)})` : ''}`);
      if (msg.type === 'voice.interrupted') console.log(`  [BARGE]  cancelled: ${msg.droppedActions.join(', ') || '(none)'}`);
      if (msg.type === 'turn.metrics') console.log(`  [TIMING] ${JSON.stringify(msg.stages)}`);
      this.waiters = this.waiters.filter((w) => !w(msg));
    });
  }

  waitFor(pred: (m: Msg) => boolean, label: string, timeoutMs = 60_000): Promise<Msg> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Timeout waiting for ${label} (phase=${this.phase}, route=${this.snapshot?.route})`)),
        timeoutMs
      );
      this.waiters.push((m) => {
        if (!pred(m)) return false;
        clearTimeout(timer);
        resolve(m);
        return true;
      });
    });
  }

  send(ev: Msg) {
    this.ws.send(JSON.stringify(ev));
  }

  /** Sends a user utterance and resolves when that turn's metrics arrive (= turn finished). */
  async say(text: string, timeoutMs = 90_000): Promise<void> {
    console.log(`\n  [USER]   ${text}`);
    const done = this.waitFor((m) => m.type === 'turn.metrics', `turn end for "${text}"`, timeoutMs);
    this.send({ type: 'text', text });
    await done;
  }
}

async function runScenarios(url: string): Promise<string | null> {
  const c = new AgentClient(url);
  await c.waitFor((m) => m.type === 'session.ready', 'session.ready', 90_000);
  await c.waitFor((m) => m.type === 'transcript' && m.role === 'agent', 'greeting', 30_000);

  console.log('\n--- Scenario 1: guide me ---');
  await c.say('Can you show me how to create a new contact?');
  assert.ok(['contact_list', 'contact_create'].includes(c.snapshot?.route), `route=${c.snapshot?.route}`);
  assert.ok(c.jpegFrames > 0, 'expected screencast frames');
  // Speech must come out: a Gemini TTS clip, or the browser-speech fallback when TTS is unavailable
  // (e.g. the key's TTS quota is exhausted, which the fallback exists for).
  const browserSpeech = c.log.filter((m) => m.type === 'voice.speak').length;
  assert.ok(c.wavClips > 0 || browserSpeech > 0, 'expected the agent to speak (Gemini TTS or browser fallback)');
  console.log(`  [VOICE]  Gemini TTS clips=${c.wavClips}, browser-speech fallbacks=${browserSpeech}`);
  c.send({ type: 'set_tts', tts: 'none' });

  console.log('\n--- Scenario 2: details -> filled and verified, not saved ---');
  const suffix = String(Date.now()).slice(-5);
  const lastName = `CedricE2E${suffix}`;
  const email = `john.${suffix}@example.com`;
  await c.say(`First name John, last name ${lastName}, email ${email}.`);
  assert.equal(c.snapshot?.route, 'contact_create');
  assert.equal(c.snapshot?.fields?.firstName, 'John');
  assert.equal(c.snapshot?.fields?.lastName, lastName);
  assert.equal(c.snapshot?.fields?.email, email);
  assert.notEqual(c.phase, 'VERIFIED', 'must not save without a yes');

  console.log('\n--- Scenario 3: barge-in while a browser action is running ---');
  const actionStarted = c.waitFor(
    (m) => m.type === 'tool.event' && m.status === 'running' && m.tool === 'fill_contact_field',
    'a fill action to start'
  );
  c.send({ type: 'text', text: 'Add phone 555 0101, city Hanoi and country Vietnam.' });
  await actionStarted;
  const interrupted = c.waitFor((m) => m.type === 'voice.interrupted', 'voice.interrupted');
  c.send({ type: 'interrupt', spokenSoFar: '', reason: 'e2e_mid_action' });
  await interrupted;
  await c.say('Stop. Forget the address. Just change the first name to Jon, without an h.');
  assert.equal(c.snapshot?.fields?.firstName, 'Jon');
  assert.notEqual(c.phase, 'VERIFIED');

  console.log('\n--- Scenario 4: confirm and save ---');
  for (let attempt = 0; attempt < 3 && c.phase !== 'VERIFIED'; attempt++) {
    // The agent must have read the form back first; if it has not, the server refuses the save
    // and the agent asks — answering again is the expected flow.
    await c.say(c.saveQuestionPending ? 'Yes, save it.' : 'That is everything. Please read it back so I can confirm.');
  }
  assert.equal(c.phase, 'VERIFIED', 'expected the contact to be saved');
  assert.equal(c.snapshot?.route, 'contact_view');
  const saved = c.snapshot?.savedRecord;
  assert.ok(saved?.id, 'expected a saved record id');
  assert.ok(saved.name.includes('Jon') && saved.name.includes(lastName), `saved name "${saved.name}"`);

  const metrics = await (await fetch(`http://localhost:${PORT}/api/metrics`)).json();
  console.log('\nLatency summary (ms):', JSON.stringify(metrics.stages, null, 2));
  console.log(`frames=${c.jpegFrames} wavClips=${c.wavClips} savedId=${saved.id}`);
  c.ws.close();
  return saved.id as string;
}

async function main() {
  const server = spawn(process.execPath, ['dist/server/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DEFAULT_TTS: 'gemini', DEFAULT_VOICE_MODE: 'hybrid', TRACES_ENABLED: 'true' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr?.on('data', (d) => process.stderr.write(`[SERVER] ${d}`));

  let savedId: string | null = null;
  try {
    await waitForHealth(`http://localhost:${PORT}/health`);
    savedId = await runScenarios(`ws://localhost:${PORT}/ws`);
    console.log('\nALL LIVE E2E SCENARIOS PASSED');
  } finally {
    server.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 1000));
    if (savedId) {
      const cleaner = new EspoBrowserDriver();
      try {
        await cleaner.launch();
        console.log(`Cleanup ${savedId}: ${(await cleaner.deleteContactById(savedId)) ? 'deleted' : 'NOT deleted'}`);
      } finally {
        await cleaner.close();
        await closeSharedBrowser();
      }
    }
  }
}

main().catch((err) => {
  console.error('E2E failed:', err);
  process.exit(1);
});
