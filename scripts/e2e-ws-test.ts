import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import { EspoBrowserDriver } from '../src/browser/espo.js';
import { BINARY_FRAME } from '../src/core/events.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

async function waitForHealth(url: string, timeoutMs = 15000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Server health check timed out');
}

async function main() {
  const port = 3199;
  const serverProc = spawn(process.execPath, ['dist/server/server.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), DEFAULT_VOICE_MODE: 'hybrid' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  serverProc.stdout?.on('data', (d) => process.stdout.write(`[SERVER] ${d}`));
  serverProc.stderr?.on('data', (d) => process.stderr.write(`[SERVER-ERR] ${d}`));

  let savedId = '';
  try {
    await waitForHealth(`http://localhost:${port}/health`);
    console.log('Server healthy! Connecting WebSocket...');

    savedId = await runScenarioSuite(`ws://localhost:${port}/ws`);
    console.log('\nALL LIVE E2E SCENARIOS PASSED!');
  } finally {
    serverProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 800));
    if (savedId) {
      console.log(`Cleaning up test contact ${savedId} on EspoCRM...`);
      const cleaner = new EspoBrowserDriver();
      try {
        await cleaner.launch();
        const deleted = await cleaner.deleteContactById(savedId);
        console.log('Cleanup deleted:', deleted);
      } finally {
        await cleaner.close();
      }
    }
  }
}

async function runScenarioSuite(wsUrl: string): Promise<string> {
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  let jpegFrames = 0;
  let wavClips = 0;
  let latestSnapshot: any = null;
  let latestPhase = 'IDLE';
  const waiters: Array<(msg: any) => boolean> = [];

  const waitFor = (
    predicate: (msg: any) => boolean,
    label: string,
    timeoutMs = 50000
  ): Promise<any> => {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timeout waiting for: ${label} (phase=${latestPhase}, route=${latestSnapshot?.route})`
          )
        );
      }, timeoutMs);
      waiters.push((msg) => {
        if (predicate(msg)) {
          clearTimeout(timer);
          resolve(msg);
          return true;
        }
        return false;
      });
    });
  };

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
      if (buf[0] === BINARY_FRAME.SCREENCAST_JPEG) jpegFrames += 1;
      if (buf[0] === BINARY_FRAME.WAV_TTS_OUT) wavClips += 1;
      return;
    }
    const msg = JSON.parse(data.toString());
    if (msg.type === 'dom.snapshot') latestSnapshot = msg.snapshot;
    if (msg.type === 'state.changed') latestPhase = msg.phase;
    if (msg.type === 'transcript' && msg.role === 'agent' && msg.final) {
      console.log(`  [CEDRIC]: ${msg.text}`);
    }
    if (msg.type === 'tool.event' && msg.status !== 'running') {
      console.log(`  [TOOL]: ${msg.tool} -> ${msg.status} (${msg.note || ''})`);
    }

    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i](msg)) waiters.splice(i, 1);
    }
  });

  const isTurnEndState = (m: any) =>
    m.type === 'state.changed' &&
    (m.statusLabel === 'Listening' ||
      m.statusLabel === 'Waiting Confirmation' ||
      m.statusLabel === 'Contact Saved');

  const readyDone = waitFor((m) => m.type === 'session.ready', 'session.ready', 60000);
  const greetingDone = waitFor(
    (m) => m.type === 'transcript' && m.role === 'agent' && m.final,
    'greeting',
    30000
  );
  await readyDone;
  console.log('Session ready. Greeting & Gemini WAV initialized.');
  await greetingDone;

  // Scenario 1: Talk to it — guide through creating a contact (with Gemini WAV TTS on)
  console.log('\n--- Scenario 1: Guide to create contact ---');
  const turn1Done = waitFor(isTurnEndState, 'turn1 complete');
  ws.send(JSON.stringify({ type: 'text', text: 'Can you guide me to create a new contact in EspoCRM?' }));
  await turn1Done;
  assert.ok(
    latestSnapshot?.route === 'contact_list' || latestSnapshot?.route === 'contact_create',
    `Expected contact_list or contact_create, got ${latestSnapshot?.route}`
  );
  assert.ok(jpegFrames > 0, 'Expected live CDP JPEG screencast frames');
  assert.ok(wavClips > 0, 'Expected at least 1 Gemini WAV TTS clip');

  // Switch TTS to none for rapid remaining turns
  ws.send(JSON.stringify({ type: 'set_mode', tts: 'none' }));

  // Scenario 2: Provide contact details + verify NOT auto-saved
  console.log('\n--- Scenario 2: Fill contact details (unique test record) ---');
  const uniqueSuffix = String(Date.now()).slice(-4);
  const lastName = `CedricE2E${uniqueSuffix}`;
  const turn2Done = waitFor(isTurnEndState, 'turn2 complete');
  ws.send(
    JSON.stringify({
      type: 'text',
      text: `Please enter First Name John, Last Name ${lastName}, and email john.${uniqueSuffix}@example.com.`,
    })
  );
  await turn2Done;
  assert.equal(latestSnapshot?.route, 'contact_create');
  assert.equal(latestSnapshot?.fields?.firstName, 'John');
  assert.equal(latestSnapshot?.fields?.lastName, lastName);
  assert.equal(latestSnapshot?.fields?.email, `john.${uniqueSuffix}@example.com`);
  assert.notEqual(latestPhase, 'VERIFIED', 'Must NOT save without confirmation');

  // Scenario 3: Interrupt & correct name before Save + ask mid-flow question
  console.log('\n--- Scenario 3: Interrupt, correct First Name to Jon, and ask about Accounts ---');
  const interruptedDone = waitFor((m) => m.type === 'voice.interrupted', 'voice.interrupted');
  const interruptedStateDone = waitFor(
    (m) => m.type === 'state.changed' && m.statusLabel === 'Interrupted - Listening',
    'Interrupted - Listening state'
  );
  ws.send(JSON.stringify({ type: 'interrupt', spokenSoFar: `I entered John ${lastName}`, reason: 'e2e_test' }));
  await Promise.all([interruptedDone, interruptedStateDone]);
  const turn3Done = waitFor(isTurnEndState, 'turn3 complete');
  ws.send(
    JSON.stringify({
      type: 'text',
      text: 'Wait, change the first name to Jon without an H, and quickly explain what the Accounts field is for.',
    })
  );
  await turn3Done;
  assert.equal(latestSnapshot?.fields?.firstName, 'Jon');
  assert.notEqual(latestPhase, 'VERIFIED');

  // Scenario 4: Confirm and verify saved record
  console.log('\n--- Scenario 4: Confirm and Save ---');
  const turn4Done = waitFor(isTurnEndState, 'turn4 complete', 60000);
  ws.send(JSON.stringify({ type: 'text', text: 'Yes, looks good, please save the contact now.' }));
  await turn4Done;
  assert.equal(latestSnapshot?.route, 'contact_view', `Expected contact_view, got ${latestSnapshot?.route}`);
  assert.ok(latestSnapshot?.savedRecord?.id, 'Expected saved record ID');
  assert.ok(
    latestSnapshot?.savedRecord?.name?.includes('Jon') &&
      latestSnapshot?.savedRecord?.name?.includes(lastName),
    `Expected saved name "Jon ${lastName}", got "${latestSnapshot?.savedRecord?.name}"`
  );

  const savedId = latestSnapshot.savedRecord.id as string;
  console.log(`Verified stats: jpegFrames=${jpegFrames}, wavClips=${wavClips}, savedId=${savedId}`);
  ws.close();
  return savedId;
}

main().catch((err) => {
  console.error('E2E Test Failed:', err);
  process.exit(1);
});
