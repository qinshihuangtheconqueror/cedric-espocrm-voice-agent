/**
 * Live end-to-end test of the REALTIME voice path with real spoken audio.
 *
 * Utterances are synthesized offline (Windows SAPI, 16 kHz PCM) and streamed into the server as
 * microphone frames at real-time pace, with silence in between, exactly like an open mic. Gemini
 * Live does speech recognition, turn detection, barge-in detection and tool calls.
 *
 *   pnpm run build && pnpm run test:e2e:voice
 *
 * Measures: voice-to-voice latency (end of user speech -> first agent audio) and barge-in
 * latency (start of user speech over the agent -> agent audio stopped / interrupted event).
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { closeSharedBrowser, EspoBrowserDriver } from '../src/browser/espo.js';
import { percentile } from '../src/common/metrics.js';
import { BINARY_FRAME } from '../src/core/events.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 3197;
const FRAME_MS = 100;
const FRAME_BYTES = (16_000 * 2 * FRAME_MS) / 1000;

// ---------------------------------------------------------------------------------------------
// Speech synthesis for the "user" (offline, no API quota)
// ---------------------------------------------------------------------------------------------

function speak(text: string): Buffer {
  if (process.platform !== 'win32') throw new Error('This test synthesizes speech with Windows SAPI.');
  const file = path.join(os.tmpdir(), `cedric-utt-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
  const ps = `
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$s.Rate = 0
$s.SetOutputToWaveFile('${file.replace(/'/g, "''")}', $fmt)
$s.Speak('${text.replace(/'/g, "''")}')
$s.Dispose()`;
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' });
  if (res.status !== 0) throw new Error(`SAPI failed: ${res.stderr}`);
  const wav = fs.readFileSync(file);
  fs.rmSync(file, { force: true });
  const dataIdx = wav.indexOf(Buffer.from('data'));
  return wav.subarray(dataIdx + 8);
}

// ---------------------------------------------------------------------------------------------
// Client that behaves like the browser UI with an open microphone
// ---------------------------------------------------------------------------------------------

type Msg = Record<string, any>;

class VoiceClient {
  readonly ws: WebSocket;
  snapshot: Msg | null = null;
  phase = 'IDLE';
  awaitingSaveAnswer = false;
  log: Msg[] = [];
  agentAudioChunks = 0;
  lastAgentAudioAt = 0;
  private micQueue: Buffer[] = [];
  /** First speech frame of each queued utterance; its send time is when the user "starts talking". */
  private utteranceStarts = new Set<Buffer>();
  lastSpeechStartedAt = 0;
  private micTimer: NodeJS.Timeout | null = null;
  private speechEndAt = 0;
  voiceToVoice: number[] = [];
  private waiters: Array<(m: Msg) => boolean> = [];
  private agentSpeaking = false;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.binaryType = 'arraybuffer';
    this.ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.from(data as ArrayBuffer);
        if (buf[0] === BINARY_FRAME.PCM_24K_OUT) {
          this.agentAudioChunks += 1;
          // A gap in the audio stream means a new agent utterance has started.
          if (Date.now() - this.lastAgentAudioAt > 700) this.agentSpeaking = false;
          this.lastAgentAudioAt = Date.now();
          if (!this.agentSpeaking) {
            this.agentSpeaking = true;
            if (this.speechEndAt) {
              const ms = Date.now() - this.speechEndAt;
              this.voiceToVoice.push(ms);
              this.send({ type: 'latency_report', epoch: buf.readUInt32BE(1), voiceToVoiceMs: ms });
              console.log(`  [LATENCY] voice-to-voice ${ms} ms`);
              this.speechEndAt = 0;
            }
          }
        }
        return;
      }
      const msg = JSON.parse(data.toString()) as Msg;
      this.log.push({ ...msg, at: Date.now() });
      if (msg.type === 'dom.snapshot') this.snapshot = msg.snapshot;
      if (msg.type === 'state.changed') {
        this.phase = msg.phase;
        this.awaitingSaveAnswer = msg.awaitingSaveAnswer;
      }
      if (msg.type === 'transcript' && msg.final) console.log(`  [${msg.role === 'user' ? 'HEARD ' : 'CEDRIC'}] ${msg.text}`);
      if (msg.type === 'tool.event' && msg.status !== 'running')
        console.log(`  [TOOL]   ${msg.tool} -> ${msg.status}${msg.note ? ` (${String(msg.note).slice(0, 70)})` : ''}`);
      if (msg.type === 'voice.interrupted') console.log(`  [BARGE]  interrupted; cancelled: ${msg.droppedActions.join(', ') || '(none)'}`);
      this.waiters = this.waiters.filter((w) => !w(msg));
    });
  }

  send(ev: Msg) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(ev));
  }

  /** Opens the "microphone": a frame every 100 ms, speech when queued, silence otherwise. */
  openMic() {
    const silence = Buffer.alloc(FRAME_BYTES);
    this.micTimer = setInterval(() => {
      const frame = this.micQueue.shift() ?? silence;
      if (this.utteranceStarts.delete(frame)) this.lastSpeechStartedAt = Date.now();
      if (this.micQueue.length === 0 && frame !== silence && !this.speechEndAt) this.speechEndAt = Date.now() + FRAME_MS;
      if (this.ws.readyState === WebSocket.OPEN) this.ws.send(Buffer.concat([Buffer.from([BINARY_FRAME.PCM_16K_IN]), frame]));
    }, FRAME_MS);
  }

  closeMic() {
    if (this.micTimer) clearInterval(this.micTimer);
  }

  /** Queues an utterance on the open mic; resolves when its last frame has been sent. */
  async say(text: string, pcm: Buffer = speak(text)): Promise<number> {
    console.log(`\n  [SAY]    ${text}`);
    const startedAt = Date.now();
    this.speechEndAt = 0;
    for (let off = 0; off < pcm.length; off += FRAME_BYTES) {
      const frame = Buffer.alloc(FRAME_BYTES);
      pcm.copy(frame, 0, off, Math.min(off + FRAME_BYTES, pcm.length));
      if (off === 0) this.utteranceStarts.add(frame);
      this.micQueue.push(frame);
    }
    while (this.micQueue.length) await new Promise((r) => setTimeout(r, 20));
    return startedAt;
  }

  waitFor(pred: (m: Msg) => boolean, label: string, timeoutMs = 60_000): Promise<Msg> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${label} (phase=${this.phase})`)), timeoutMs);
      this.waiters.push((m) => {
        if (!pred(m)) return false;
        clearTimeout(timer);
        resolve({ ...m, at: Date.now() });
        return true;
      });
    });
  }

  private toolsRunning(): number {
    let n = 0;
    for (const m of this.log) if (m.type === 'tool.event') n += m.status === 'running' ? 1 : -1;
    return Math.max(0, n);
  }

  /** Waits like a person would: until the agent has answered and then been quiet for a moment. */
  async waitForAgentQuiet(sinceChunks: number, quietMs = 1800, timeoutMs = 60_000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const answered = this.agentAudioChunks > sinceChunks;
      if (answered && Date.now() - this.lastAgentAudioAt >= quietMs && this.toolsRunning() === 0) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Agent did not finish answering within ${timeoutMs} ms (phase=${this.phase})`);
  }

  /** Speaks and waits for the agent's full spoken reply. */
  async sayAndWait(text: string, timeoutMs = 60_000): Promise<void> {
    // The server closes a turn only when the model has also answered any tool results, so its
    // turn.metrics is the real "done"; then let the last audio drain like a listener would.
    const ended = this.waitFor((m) => m.type === 'turn.metrics', `reply to "${text}"`, timeoutMs);
    await this.say(text);
    await ended;
    await this.waitForAgentQuiet(0, 1000, timeoutMs);
  }
}

async function run(url: string): Promise<string | null> {
  const c = new VoiceClient(url);
  const ready = await c.waitFor((m) => m.type === 'session.ready', 'session.ready', 90_000);
  assert.equal(ready.mode, 'live', `expected realtime mode, got ${ready.mode}`);
  c.openMic();
  await c.waitFor((m) => m.type === 'turn.metrics' || (m.type === 'transcript' && m.role === 'agent' && m.final), 'greeting', 30_000).catch(() => {});
  await new Promise((r) => setTimeout(r, 1500));

  console.log('\n--- 0. Voice: explore beyond the scripted workflow (accessibility-tree tools) ---');
  await c.sayAndWait('Can you show me the list of accounts?');
  assert.ok(/#Account/.test(String(c.snapshot?.url)), `expected the Accounts list, url=${c.snapshot?.url}`);
  assert.ok(
    c.log.some((m) => m.type === 'tool.event' && m.tool === 'click_element' && m.status === 'ok'),
    'expected a generic click_element'
  );

  console.log('\n--- 1. Voice: open the form ---');
  await c.sayAndWait('Hi Cedric. Please open the form to create a new contact.');
  assert.equal(c.snapshot?.route, 'contact_create', `route=${c.snapshot?.route}`);

  console.log('\n--- 2. Voice: dictate the name ---');
  await c.sayAndWait('The first name is John. The last name is Thornbury.');
  const lastName = String(c.snapshot?.fields?.lastName ?? '');
  assert.ok(lastName.length > 0, 'last name should be filled from speech');
  assert.notEqual(c.phase, 'VERIFIED');

  console.log('\n--- 3. Voice barge-in while the agent is talking ---');
  // Synthesize the interruption up front, so it can start the instant the agent is mid-explanation.
  const bargeText = 'Stop. Change the first name to Jon. J, O, N.';
  const bargePcm = speak(bargeText);
  let explained = 0;
  const midExplanation = c.waitFor(
    (m) => m.type === 'transcript' && m.role === 'agent' && !m.final && (explained += String(m.text).length) > 80,
    'agent well into its explanation'
  );
  await c.say('Please explain every field on this form, one by one, in detail.');
  await midExplanation;
  const interrupted = c.waitFor((m) => m.type === 'voice.interrupted', 'voice.interrupted', 20_000);
  const corrected = c.waitFor(
    (m) => m.type === 'tool.event' && m.tool === 'fill_contact_field' && m.status === 'ok' && /^jon$/i.test(String(m.note)),
    'first name corrected to Jon',
    60_000
  );
  void c.say(bargeText, bargePcm);
  const intMsg = await interrupted;
  const bargeMs = intMsg.at - c.lastSpeechStartedAt;
  console.log(`  [LATENCY] barge-in detected ${bargeMs} ms after the user started speaking`);
  const chunksAtCorrection = c.agentAudioChunks;
  await corrected;
  await c.waitForAgentQuiet(chunksAtCorrection);
  assert.equal(c.snapshot?.fields?.firstName, 'Jon', `firstName=${c.snapshot?.fields?.firstName}`);

  console.log('\n--- 4. Voice: confirm and save ---');
  // React like a person: say yes only after HEARING the agent ask whether to save.
  const lastAgentLine = () =>
    String([...c.log].reverse().find((m) => m.type === 'transcript' && m.role === 'agent' && m.final)?.text ?? '');
  for (let attempt = 0; attempt < 4 && c.phase !== 'VERIFIED'; attempt++) {
    const asked = /\bsave\b[^.!?]*\?/i.test(lastAgentLine()) || /duplicate/i.test(lastAgentLine());
    await c.sayAndWait(asked ? 'Yes, save it.' : 'That is everything. Please read it back to me so I can confirm.');
  }
  assert.equal(c.phase, 'VERIFIED', 'expected the contact to be saved by voice');
  const saved = c.snapshot?.savedRecord;
  assert.ok(saved?.id && /jon/i.test(saved.name), `saved record ${JSON.stringify(saved)}`);

  c.closeMic();
  const v2v = c.voiceToVoice;
  console.log(
    `\nVoice-to-voice (n=${v2v.length}): p50=${percentile(v2v, 50)} ms, p95=${percentile(v2v, 95)} ms; barge-in detection ${bargeMs} ms`
  );
  c.ws.close();
  return saved.id as string;
}

async function main() {
  const server = spawn(process.execPath, ['dist/server/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), DEFAULT_VOICE_MODE: 'live', TRACES_ENABLED: 'true' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  server.stderr?.on('data', (d) => {
    const line = String(d);
    if (!/non-text parts/.test(line)) process.stderr.write(`[SERVER] ${line}`);
  });

  let savedId: string | null = null;
  try {
    for (let i = 0; i < 80; i++) {
      try {
        if ((await fetch(`http://localhost:${PORT}/health`)).ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    savedId = await run(`ws://localhost:${PORT}/ws`);
    console.log('\nREALTIME VOICE E2E PASSED');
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
  console.error('Realtime voice E2E failed:', err);
  process.exit(1);
});
