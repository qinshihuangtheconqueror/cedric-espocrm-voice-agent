import type { Content } from '@google/genai';
import { afterEach, describe, expect, it } from 'vitest';
import { MetricsRegistry } from '../src/common/metrics.js';
import { DemoSession, readBackWasHeard, type ManualInputSink } from '../src/server/session.js';
import { HybridVoiceEngine } from '../src/voice/hybrid.js';
import { FakeEspo, FakeSocket, modelReply, ScriptedModel, sleep, waitUntil } from './helpers/fakes.js';

const sessions: DemoSession[] = [];

async function startSession(opts: { idleTimeoutMs?: number; inputSink?: ManualInputSink } = {}) {
  const espo = new FakeEspo();
  const socket = new FakeSocket();
  const model = new ScriptedModel();
  const metrics = new MetricsRegistry();
  const session = new DemoSession(socket, {
    driver: espo,
    metrics,
    initialTts: 'none',
    initialMode: 'hybrid',
    greeting: null,
    idleTimeoutMs: opts.idleTimeoutMs ?? 60_000,
    manualSyncDelayMs: 5,
    inputSink: opts.inputSink,
    createEngine: (args) =>
      new HybridVoiceEngine({ ...args, model, config: { textModel: 'm', fallbackModels: [], sttModel: 'stt' } }),
  });
  sessions.push(session);
  await session.init();
  const send = (event: Record<string, unknown>) => session.handleRawMessage(JSON.stringify(event), false);
  return { espo, socket, model, metrics, session, send, state: session.getStateForTest() };
}

afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.destroy()));
});

const fillJohn = [
  modelReply('Opening the form.', [
    { name: 'open_create_contact_form' },
    { name: 'fill_contact_field', args: { field: 'firstName', value: 'John' } },
    { name: 'fill_contact_field', args: { field: 'lastName', value: 'Smith' } },
    { name: 'fill_contact_field', args: { field: 'email', value: 'john@example.com' } },
  ]),
];

describe('DemoSession end to end (fake browser, scripted model)', () => {
  it('creates a contact only after the user answers the read-back question', async () => {
    const t = await startSession();
    t.model.chat = [
      ...fillJohn,
      modelReply('', [{ name: 'request_save_confirmation' }]),
      modelReply('I entered John Smith with email john@example.com. Shall I save this contact?'),
    ];
    await t.send({ type: 'text', text: 'Create John Smith, john@example.com' });
    expect(t.espo.records).toHaveLength(0);
    expect(t.state.saveQuestion?.turnSeq).toBe(1);

    t.model.chat = [
      modelReply('', [{ name: 'confirm_contact_details' }]),
      modelReply('', [{ name: 'save_contact' }]),
      modelReply('Saved! John Smith is now in EspoCRM.'),
    ];
    await t.send({ type: 'text', text: 'Yes, save it' });
    expect(t.espo.records).toHaveLength(1);
    expect(t.state.phase).toBe('VERIFIED');

    const states = t.socket.events('state.changed').map((e) => e.statusLabel);
    expect(states).toContain('Waiting for your answer');
    expect(states.at(-1)).toBe('Contact Saved');
    const turnMetrics = t.socket.events('turn.metrics');
    expect(turnMetrics).toHaveLength(2);
    expect(turnMetrics[1].toolCalls).toBe(2);
    expect(t.metrics.summary().stages.endMs.n).toBe(2);
  });

  it('a model that "confirms" on an unrelated okay cannot save', async () => {
    const t = await startSession();
    t.model.chat = [...fillJohn, modelReply('Do you want to add a phone number?')];
    await t.send({ type: 'text', text: 'Create John Smith, john@example.com' });

    t.model.chat = [
      modelReply('', [{ name: 'confirm_contact_details' }, { name: 'save_contact' }]),
      modelReply('Let me read it back first.'),
    ];
    await t.send({ type: 'text', text: 'okay' });
    expect(t.espo.saveClicks).toBe(0);
    const tools = t.socket.events('tool.event').filter((e) => e.status === 'blocked').map((e) => e.tool);
    expect(tools).toEqual(['confirm_contact_details', 'save_contact']);
  });

  it('audio whose transcription failed can never count as consent (stale "okay" is not reused)', async () => {
    const t = await startSession();
    t.model.chat = [...fillJohn, modelReply('', [{ name: 'request_save_confirmation' }]), modelReply('Shall I save John Smith?')];
    await t.send({ type: 'text', text: 'Okay, create John Smith, john@example.com' });
    expect(t.state.lastUserTranscript).toMatch(/^Okay/);

    t.model.stt = async () => {
      throw new Error('fetch failed');
    };
    t.model.chat = [
      modelReply('', [{ name: 'confirm_contact_details' }]),
      modelReply('Sorry, could you say yes or no?'),
    ];
    await t.send({ type: 'audio_utterance', mimeType: 'audio/wav', dataBase64: Buffer.alloc(600).toString('base64') });

    expect(t.state.userTurnSeq).toBe(2);
    expect(t.state.lastUserTranscript).toBe('');
    expect(t.state.phase).not.toBe('AWAIT_CONFIRM');
    const blocked = t.socket.events('tool.event').find((e) => e.tool === 'confirm_contact_details' && e.status === 'blocked');
    expect(blocked?.note).toMatch(/no transcript/);
  });

  it('barge-in mid-action: in-flight step finishes, planned steps are dropped and reported, model is re-grounded', async () => {
    const t = await startSession();
    t.espo.fillDelayMs = 30;
    t.model.chat = [
      modelReply('', [{ name: 'open_create_contact_form' }]),
      modelReply('', [
        { name: 'fill_contact_field', args: { field: 'firstName', value: 'John' } },
        { name: 'fill_contact_field', args: { field: 'lastName', value: 'Smith' } },
        { name: 'fill_contact_field', args: { field: 'email', value: 'john@example.com' } },
      ]),
    ];
    const turn = t.send({ type: 'text', text: 'Create John Smith, john@example.com' });
    await waitUntil(() => t.espo.fillCalls.length === 1);

    t.model.chat = [modelReply('Sure, the first name is now Jon.', [])];
    await t.send({ type: 'interrupt', spokenSoFar: 'Filling in', reason: 'mic_vad' });
    await turn;

    expect(t.espo.fillCalls.map((c) => c.field)).toEqual(['firstName']);
    const interrupted = t.socket.events('voice.interrupted')[0];
    expect(interrupted.droppedActions).toHaveLength(2);
    expect(interrupted.droppedActions.join()).toMatch(/lastName.*email/);

    await t.send({ type: 'text', text: 'Wait, it is Jon without an h' });
    const contents = t.model.chatRequests.at(-1)!.contents as Content[];
    const lastUser = JSON.stringify(contents.at(-1));
    expect(lastUser).toContain('INTERRUPT CONTEXT');
    expect(lastUser).toContain('firstName=\\"John\\"');
    expect(lastUser).toContain('CANCELLED');
  });

  it('rejects malformed and non-allowlisted client events', async () => {
    const t = await startSession();
    await t.session.handleRawMessage('{not json', false);
    await t.send({ type: 'key', action: 'down', key: 'F12' });
    await t.send({ type: 'text', text: '' });
    await t.send({ type: 'teleport' });
    await t.session.handleRawMessage(Buffer.from([1, 2, 3]), true); // wrong tag + odd length
    const errors = t.socket.events('error');
    expect(errors).toHaveLength(5);
    expect(errors.every((e) => e.code === 'BAD_EVENT')).toBe(true);
    expect(t.model.chatRequests).toHaveLength(0);
  });

  it('pauses manual canvas input while the agent is acting, and applies it when idle', async () => {
    const applied: string[] = [];
    const sink: ManualInputSink = {
      dispatchMouse: async (action) => {
        applied.push(action);
      },
      dispatchWheel: async () => {},
      dispatchKey: async () => {},
    };
    const t = await startSession({ inputSink: sink });
    t.espo.fillDelayMs = 40;
    t.model.chat = [
      modelReply('', [{ name: 'open_create_contact_form' }]),
      modelReply('', [{ name: 'fill_contact_field', args: { field: 'lastName', value: 'Smith' } }]),
      modelReply('Done.'),
    ];
    const turn = t.send({ type: 'text', text: 'Last name Smith' });
    await waitUntil(() => t.espo.fillCalls.length === 1);
    await t.send({ type: 'mouse', action: 'click', x: 10, y: 10 });
    expect(applied).toEqual([]);
    expect(t.socket.events('input.blocked')).toHaveLength(1);
    await turn;

    await t.send({ type: 'mouse', action: 'click', x: 10, y: 10 });
    expect(applied).toEqual(['click']);
  });

  it('manual edits on the screen cancel a pending save question', async () => {
    const t = await startSession({
      inputSink: { dispatchMouse: async () => {}, dispatchWheel: async () => {}, dispatchKey: async () => {} },
    });
    t.model.chat = [...fillJohn, modelReply('', [{ name: 'request_save_confirmation' }]), modelReply('Shall I save John Smith?')];
    await t.send({ type: 'text', text: 'Create John Smith, john@example.com' });
    expect(t.state.saveQuestion).not.toBeNull();

    t.espo.fields.lastName = 'Smyth'; // the user typed on the canvas
    await t.send({ type: 'key', action: 'up', key: 'h' });
    await waitUntil(() => t.state.saveQuestion === null);
    expect(t.socket.events('state.changed').at(-1)?.statusLabel).toBe('Screen changed by you');
  });

  it('closes idle sessions to free the browser slot', async () => {
    const t = await startSession({ idleTimeoutMs: 20 });
    await sleep(60);
    expect(t.socket.closed?.code).toBe(4000);
    expect(t.socket.events('error').at(-1)?.code).toBe('IDLE_TIMEOUT');
  });

  it('answers NOT_READY to events that arrive before the browser is up', async () => {
    const socket = new FakeSocket();
    const session = new DemoSession(socket, { driver: new FakeEspo(), greeting: null, initialTts: 'none', initialMode: 'hybrid' });
    sessions.push(session);
    await session.handleRawMessage(JSON.stringify({ type: 'text', text: 'hello' }), false);
    expect(socket.events('error')[0].code).toBe('NOT_READY');
  });
});

describe('DemoSession voice modes', () => {
  it('falls back to turn-based voice when the realtime engine cannot connect, and tells the client', async () => {
    const socket = new FakeSocket();
    const model = new ScriptedModel();
    const modes: string[] = [];
    const session = new DemoSession(socket, {
      driver: new FakeEspo(),
      greeting: null,
      initialTts: 'none',
      initialMode: 'live',
      createEngine: (args) => {
        modes.push(args.mode);
        if (args.mode === 'live') {
          return {
            kind: 'live',
            start: async () => {
              throw new Error('Live API not enabled for this key');
            },
            isTurnActive: () => false,
            submitText: async () => {},
            submitAudio: async () => {},
            injectContext: () => {},
            cancelOutput: () => [],
            setTtsProvider: () => {},
            speakStandalone: () => {},
            seedTranscript: () => {},
            stop: async () => {},
          };
        }
        return new HybridVoiceEngine({ ...args, model, config: { textModel: 'm', fallbackModels: [] } });
      },
    });
    sessions.push(session);
    await session.init();
    expect(modes).toEqual(['live', 'hybrid']);
    expect(session.getModeForTest()).toBe('hybrid');
    expect(socket.events('session.ready')[0].mode).toBe('hybrid');
  });

  it('forwards valid microphone frames to the realtime engine and rejects malformed ones', async () => {
    const socket = new FakeSocket();
    const pushed: number[] = [];
    const session = new DemoSession(socket, {
      driver: new FakeEspo(),
      greeting: null,
      initialTts: 'none',
      initialMode: 'live',
      createEngine: () => ({
        kind: 'live',
        start: async () => {},
        isTurnActive: () => false,
        submitText: async () => {},
        submitAudio: async () => {},
        pushAudio: (pcm) => pushed.push(pcm.length),
        injectContext: () => {},
        cancelOutput: () => [],
        setTtsProvider: () => {},
        speakStandalone: () => {},
        seedTranscript: () => {},
        stop: async () => {},
      }),
    });
    sessions.push(session);
    await session.init();
    await session.handleRawMessage(Buffer.concat([Buffer.from([0x03]), Buffer.alloc(3200)]), true);
    await session.handleRawMessage(Buffer.concat([Buffer.from([0x03]), Buffer.alloc(3)]), true);
    await session.handleRawMessage(Buffer.concat([Buffer.from([0x03]), Buffer.alloc(70_000)]), true);
    expect(pushed).toEqual([3200]);
    expect(socket.events('error').filter((e) => e.code === 'BAD_EVENT')).toHaveLength(2);
  });
});

describe('save question across a realtime barge-in', () => {
  async function liveSessionWithQuestion() {
    const socket = new FakeSocket();
    const espo = new FakeEspo();
    let cbs!: import('../src/voice/engine.js').VoiceEngineCallbacks;
    const session = new DemoSession(socket, {
      driver: espo,
      greeting: null,
      initialTts: 'none',
      initialMode: 'live',
      createEngine: (args) => {
        cbs = args.callbacks;
        return {
          kind: 'live',
          start: async () => {},
          isTurnActive: () => false,
          submitText: async () => {},
          submitAudio: async () => {},
          injectContext: () => {},
          cancelOutput: () => [],
          setTtsProvider: () => {},
          speakStandalone: () => {},
          seedTranscript: () => {},
          stop: async () => {},
        };
      },
    });
    sessions.push(session);
    await session.init();
    const state = session.getStateForTest();
    espo.route = 'contact_create';
    espo.fields.lastName = 'Thornberry';
    state.domSnapshot = espo.snapshot();
    state.userTurnSeq = 2;
    state.saveQuestion = { turnSeq: 2, hash: 'h', summary: 'Last name: Thornberry' };
    return { cbs: () => cbs, state };
  }

  it('keeps the question when the user had already heard the read-back and the question', async () => {
    const t = await liveSessionWithQuestion();
    t.cbs().onServerInterrupted?.('First name: Jon; Last name: Thornberry. Shall I save this contact?');
    await sleep(20);
    expect(t.state.saveQuestion?.turnSeq).toBe(2);
  });

  it('bumps the epoch synchronously, before any later realtime message is processed', async () => {
    const t = await liveSessionWithQuestion();
    const before = t.state.epoch;
    t.cbs().onServerInterrupted?.('Hello');
    expect(t.state.epoch).toBe(before + 1);
  });

  it('drops the question when the user cut in before hearing it', async () => {
    const t = await liveSessionWithQuestion();
    t.cbs().onServerInterrupted?.('First name: Jon; Last name');
    await sleep(20);
    expect(t.state.saveQuestion).toBeNull();
  });
});

describe('read-back heard check', () => {
  const summary = 'First name: John; Last name: Smith; Email: wrong@example.com';
  it('requires every value and the question', () => {
    expect(readBackWasHeard(summary, 'I have John Smith, email wrong at example dot com. Shall I save this contact?')).toBe(true);
    expect(readBackWasHeard(summary, 'Ready to save John Smith?')).toBe(false);
    expect(readBackWasHeard(summary, 'John Smith, wrong at example dot com.')).toBe(false);
  });
});

describe('a spoken re-ask re-dates the save question', () => {
  async function setupQuestion() {
    const { computeFormHash } = await import('../src/core/state.js');
    const socket = new FakeSocket();
    const espo = new FakeEspo();
    let cbs!: import('../src/voice/engine.js').VoiceEngineCallbacks;
    const session = new DemoSession(socket, {
      driver: espo,
      greeting: null,
      initialTts: 'none',
      initialMode: 'live',
      createEngine: (args) => {
        cbs = args.callbacks;
        return {
          kind: 'live',
          start: async () => {},
          isTurnActive: () => false,
          submitText: async () => {},
          submitAudio: async () => {},
          injectContext: () => {},
          cancelOutput: () => [],
          setTtsProvider: () => {},
          speakStandalone: () => {},
          seedTranscript: () => {},
          stop: async () => {},
        };
      },
    });
    sessions.push(session);
    await session.init();
    const state = session.getStateForTest();
    espo.route = 'contact_create';
    espo.fields.firstName = 'Jon';
    espo.fields.lastName = 'Thornberry';
    state.domSnapshot = espo.snapshot();
    state.userTurnSeq = 6;
    state.saveQuestion = { turnSeq: 5, hash: computeFormHash(espo.fields), summary: 'First name: Jon; Last name: Thornberry' };
    return { state, espo, cbs: () => cbs };
  }

  it('when the agent speaks every value and the question again', async () => {
    const t = await setupQuestion();
    t.cbs().onAgentText('The details are First name: Jon, Last name: Thornberry. Shall I save this contact?', t.state.epoch);
    expect(t.state.saveQuestion?.turnSeq).toBe(6);
  });

  it('not when a value is missing from what was said', async () => {
    const t = await setupQuestion();
    t.cbs().onAgentText('Shall I save Jon?', t.state.epoch);
    expect(t.state.saveQuestion?.turnSeq).toBe(5);
  });

  it('not when the form changed since the read-back', async () => {
    const t = await setupQuestion();
    t.state.domSnapshot = { ...t.state.domSnapshot, fields: { ...t.state.domSnapshot.fields, lastName: 'Smith' } };
    t.cbs().onAgentText('First name: Jon, Last name: Thornberry. Shall I save this contact?', t.state.epoch);
    expect(t.state.saveQuestion?.turnSeq).toBe(5);
  });
});

describe('a full spoken read-back records the save question even without the tool', () => {
  it('records it when every on-screen value and the question were said', async () => {
    const socket = new FakeSocket();
    const espo = new FakeEspo();
    let cbs!: import('../src/voice/engine.js').VoiceEngineCallbacks;
    const session = new DemoSession(socket, {
      driver: espo,
      greeting: null,
      initialTts: 'none',
      initialMode: 'live',
      createEngine: (args) => {
        cbs = args.callbacks;
        return {
          kind: 'live',
          start: async () => {},
          isTurnActive: () => false,
          submitText: async () => {},
          submitAudio: async () => {},
          injectContext: () => {},
          cancelOutput: () => [],
          setTtsProvider: () => {},
          speakStandalone: () => {},
          seedTranscript: () => {},
          stop: async () => {},
        };
      },
    });
    sessions.push(session);
    await session.init();
    const state = session.getStateForTest();
    espo.route = 'contact_create';
    espo.fields.firstName = 'Jon';
    espo.fields.lastName = 'Thornberry';
    espo.fields.email = 'jon@example.com';
    state.domSnapshot = espo.snapshot();
    state.userTurnSeq = 4;
    expect(state.saveQuestion).toBeNull();

    cbs.onAgentText('I have Jon Thornberry. Shall I save this contact?', state.epoch); // email missing
    expect(state.saveQuestion).toBeNull();

    cbs.onAgentText('Jon Thornberry, email jon at example dot com. Shall I save this contact?', state.epoch);
    expect(state.saveQuestion).toMatchObject({ turnSeq: 4, summary: 'First name: Jon; Last name: Thornberry; Email: jon@example.com' });
  });
});
