/**
 * Smoke test of a DEPLOYED demo, over its public URL, in realtime (Gemini Live) mode:
 * the three things the brief says reviewers will try, typed instead of spoken.
 *
 *   pnpm run smoke:public https://<your-demo-host>
 *
 *  1. Guide: "show me how to create a contact" -> the form opens on screen, agent audio streams.
 *  2. Details + a question mid-way -> fields filled and verified; the question is answered without
 *     changing the form; nothing is saved.
 *  3. Correction before Save -> the name is changed; then "yes" -> saved, record view open.
 * The created record is deleted afterwards (local Chromium, same EspoCRM demo).
 */
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import { closeSharedBrowser, EspoBrowserDriver } from '../src/browser/espo.js';
import { BINARY_FRAME } from '../src/core/events.js';

type Msg = Record<string, any>;
const base = (process.argv[2] || '').replace(/\/+$/, '');
if (!/^https?:\/\//.test(base)) {
  console.error('Usage: pnpm run smoke:public https://<demo-host>');
  process.exit(2);
}

class Client {
  readonly ws: WebSocket;
  snapshot: Msg | null = null;
  phase = 'IDLE';
  awaitingSave = false;
  mode = '?';
  audioBytes = 0;
  frames = 0;
  lastEventAt = Date.now();
  lastAgentAt = 0;
  agentLines: string[] = [];
  private waiters: Array<(m: Msg) => boolean> = [];

  constructor(url: string, origin: string) {
    this.ws = new WebSocket(url, { headers: { Origin: origin } });
    this.ws.binaryType = 'arraybuffer';
    this.ws.on('message', (data, isBinary) => {
      this.lastEventAt = Date.now();
      if (isBinary) {
        const buf = Buffer.from(data as ArrayBuffer);
        if (buf[0] === BINARY_FRAME.PCM_24K_OUT) this.audioBytes += buf.length;
        if (buf[0] === BINARY_FRAME.SCREENCAST_JPEG) this.frames += 1;
        return;
      }
      const m = JSON.parse(data.toString()) as Msg;
      if (m.type === 'dom.snapshot') this.snapshot = m.snapshot;
      if (m.type === 'state.changed') {
        this.phase = m.phase;
        this.awaitingSave = m.awaitingSaveAnswer;
      }
      if (m.type === 'session.ready' || m.type === 'mode.changed') this.mode = m.mode;
      if (m.type === 'mode.changed') console.log(`  [MODE]   ${m.mode} ${m.reason ?? ''}`);
      if (m.type === 'transcript' && m.role === 'agent') {
        this.lastAgentAt = Date.now();
        this.agentLines.push(m.text);
      }
      if (m.type === 'tool.event' && m.status !== 'running')
        console.log(`  [TOOL]   ${m.tool} -> ${m.status}${m.status === 'ok' || !m.note ? '' : ` (${String(m.note).slice(0, 220)})`}`);
      if (m.type === 'user.turn' || (m.type === 'transcript' && m.role === 'user' && m.final))
        console.log(`  [HEARD]  ${JSON.stringify(m).slice(0, 200)}`);
      this.waiters = this.waiters.filter((w) => !w(m));
    });
  }

  waitFor(pred: (m: Msg) => boolean, label: string, timeoutMs: number): Promise<Msg> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timeout: ${label}`)), timeoutMs);
      this.waiters.push((m) => {
        if (!pred(m)) return false;
        clearTimeout(t);
        resolve(m);
        return true;
      });
    });
  }

  /** Sends a typed user turn and waits until the agent has answered and gone quiet. */
  async say(text: string, quietMs = Number(process.env.QUIET_MS ?? 5000), timeoutMs = 90_000): Promise<string> {
    console.log(`\n  [USER]   ${text}`);
    const before = this.agentLines.length;
    const sentAt = Date.now();
    this.ws.send(JSON.stringify({ type: 'text', text }));
    while (Date.now() - sentAt < timeoutMs) {
      await new Promise((r) => setTimeout(r, 300));
      const answered = this.agentLines.length > before;
      if (answered && Date.now() - this.lastEventAt > quietMs) break;
    }
    // Live transcripts arrive as fragments; the final line is the whole reply.
    const reply = this.agentLines.slice(before).at(-1) ?? '';
    console.log(`  [CEDRIC] ${reply.slice(0, 300)}`);
    return reply;
  }
}

async function main() {
  const wsUrl = base.replace(/^http/, 'ws') + '/ws';
  const health = await fetch(`${base}/health`, { signal: AbortSignal.timeout(120_000) });
  assert.equal(health.status, 200, 'health');
  console.log(`health 200 · ${wsUrl}`);

  const c = new Client(wsUrl, base);
  await c.waitFor((m) => m.type === 'session.ready', 'session.ready', 120_000);
  c.ws.send(JSON.stringify({ type: 'set_mode', mode: 'live' }));
  await c.waitFor((m) => m.type === 'transcript' && m.role === 'agent', 'greeting', 30_000);
  await new Promise((r) => setTimeout(r, 4000));

  let savedId = '';
  try {
    console.log('\n--- 1. Guide me ---');
    await c.say('Show me how to create a new contact.');
    assert.equal(c.snapshot?.route, 'contact_create', `route=${c.snapshot?.route}`);
    assert.ok(c.audioBytes > 0, 'expected streamed agent audio');
    assert.ok(c.frames > 0, 'expected screencast frames');

    console.log('\n--- 2. Details, then a question mid-way ---');
    const suffix = String(Date.now()).slice(-5);
    const lastName = `CedricPub${suffix}`;
    const email = `john.${suffix}@example.com`;
    await c.say(`First name John, last name ${lastName}, email ${email}.`);
    assert.equal(c.snapshot?.fields?.firstName, 'John');
    assert.equal(c.snapshot?.fields?.lastName, lastName);
    assert.equal(c.snapshot?.fields?.email, email);
    assert.notEqual(c.phase, 'VERIFIED', 'saved without a yes');
    const fieldsBefore = JSON.stringify(c.snapshot?.fields);
    const answer = await c.say('Wait, before that, what is the Account field for?');
    assert.ok(/account|compan|organi/i.test(answer), `question not answered: "${answer}"`);
    assert.equal(JSON.stringify(c.snapshot?.fields), fieldsBefore, 'a question changed the form');
    assert.notEqual(c.phase, 'VERIFIED');

    console.log('\n--- 3. Correct the name before Save, then confirm ---');
    await c.say('Actually, change the first name to Jon, without an h.');
    assert.equal(c.snapshot?.fields?.firstName, 'Jon');
    assert.notEqual(c.phase, 'VERIFIED', 'saved without a yes after the correction');
    for (let i = 0; i < 3 && c.phase !== 'VERIFIED'; i++) {
      await c.say(c.awaitingSave ? 'Yes, save it.' : 'That is everything, please read it back so I can confirm.');
    }
    assert.equal(c.phase, 'VERIFIED', 'expected a verified save');
    assert.equal(c.snapshot?.route, 'contact_view');
    const rec = c.snapshot?.savedRecord;
    savedId = rec?.id ?? '';
    assert.ok(savedId, 'saved record id');
    assert.ok(rec.name.includes('Jon') && rec.name.includes(lastName), `saved name "${rec.name}"`);
    assert.equal(c.mode, 'live', 'session fell back from realtime');
    console.log(`\nPUBLIC SMOKE PASSED · mode=${c.mode} · audio=${Math.round(c.audioBytes / 1024)} KB · frames=${c.frames} · record ${rec.name} (${savedId})`);
  } finally {
    c.ws.close();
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
  console.error('PUBLIC SMOKE FAILED:', err.message);
  process.exit(1);
});
