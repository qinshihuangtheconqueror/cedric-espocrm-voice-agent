import type { FunctionResponse, LiveConnectParameters, LiveServerMessage } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { createInitialSessionState } from '../src/core/state.js';
import type { ToolResultPayload } from '../src/core/tools.js';
import type { VoiceEngineCallbacks } from '../src/voice/engine.js';
import { LiveVoiceEngine, type LiveConnector, type LiveSessionLike } from '../src/voice/live.js';
import { sleep, waitUntil } from './helpers/fakes.js';

// ---------------------------------------------------------------------------------------------
// Fake Gemini Live server
// ---------------------------------------------------------------------------------------------

class FakeLiveSession implements LiveSessionLike {
  realtime: Array<Record<string, unknown>> = [];
  clientContent: Array<Record<string, unknown>> = [];
  toolResponses: FunctionResponse[][] = [];
  closed = false;
  constructor(private readonly params: LiveConnectParameters) {}
  emit(msg: LiveServerMessage) {
    this.params.callbacks.onmessage(msg);
  }
  serverClose(code = 1011, reason = 'server going away') {
    this.params.callbacks.onclose?.({ code, reason } as CloseEvent);
  }
  sendRealtimeInput(p: Record<string, unknown>) {
    this.realtime.push(p);
  }
  sendClientContent(p: Record<string, unknown>) {
    this.clientContent.push(p);
  }
  sendToolResponse(p: { functionResponses: FunctionResponse[] }) {
    this.toolResponses.push(p.functionResponses);
  }
  close() {
    this.closed = true;
  }
}

class FakeLiveServer implements LiveConnector {
  connects: LiveConnectParameters[] = [];
  sessions: FakeLiveSession[] = [];
  unavailable = new Set<string>();
  async connect(params: LiveConnectParameters): Promise<LiveSessionLike> {
    this.connects.push(params);
    if (this.unavailable.has(params.model)) throw new Error(`${params.model} not available`);
    const s = new FakeLiveSession(params);
    this.sessions.push(s);
    // Reproduces the real SDK ordering: setupComplete arrives BEFORE connect() resolves.
    params.callbacks.onmessage({ setupComplete: {} } as LiveServerMessage);
    return s;
  }
  get live(): FakeLiveSession {
    return this.sessions.at(-1)!;
  }
}

const heard = (text: string): LiveServerMessage => ({ serverContent: { inputTranscription: { text } } }) as LiveServerMessage;
const says = (text: string): LiveServerMessage => ({ serverContent: { outputTranscription: { text } } }) as LiveServerMessage;
const audio = (bytes = 480): LiveServerMessage =>
  ({
    serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(bytes).toString('base64') } }] } },
  }) as LiveServerMessage;
const turnComplete = (): LiveServerMessage => ({ serverContent: { turnComplete: true } }) as LiveServerMessage;
const generationComplete = (): LiveServerMessage => ({ serverContent: { generationComplete: true } }) as LiveServerMessage;
const interrupted = (): LiveServerMessage => ({ serverContent: { interrupted: true } }) as LiveServerMessage;
let fcId = 0;
const toolCall = (...calls: Array<{ name: string; args?: Record<string, unknown> }>): LiveServerMessage =>
  ({ toolCall: { functionCalls: calls.map((c) => ({ id: `fc${++fcId}`, name: c.name, args: c.args ?? {} })) } }) as LiveServerMessage;

/** A mic frame with clear voice energy (what a real barge-in always has). */
function loudFrame(): Buffer {
  const b = Buffer.alloc(3200);
  for (let i = 0; i < 1600; i++) b.writeInt16LE(i % 2 ? 8000 : -8000, i * 2);
  return b;
}

function harness(opts: { toolDelayMs?: number; consentSettleMs?: number; followUpTimeoutMs?: number } = {}) {
  const state = createInitialSessionState('live-test');
  const server = new FakeLiveServer();
  const log: string[] = [];
  const executed: Array<{ name: string; transcript: string; turn: number }> = [];
  const audioChunks: number[] = [];
  let interruptions: string[] = [];
  const callbacks: VoiceEngineCallbacks = {
    onUserTurnStart: ({ kind, transcript, overheard }) => {
      state.userTurnSeq += 1;
      state.lastUserTranscript = transcript ?? '';
      log.push(`turn${state.userTurnSeq}:${kind}:${transcript ?? '∅'}${overheard ? ` |overheard:${overheard}` : ''}`);
    },
    onUserTranscript: (text) => {
      state.lastUserTranscript = text;
      log.push(`late:${text}`);
    },
    onUserPartial: (text) => log.push(`partial:${text}`),
    onAgentText: (text) => log.push(`agent:${text}`),
    onAgentPartial: () => {},
    onAudioChunk: (pcm, epoch) => audioChunks.push(epoch),
    onWavClip: () => {},
    onBrowserSpeak: () => {},
    onModelCall: () => {},
    onTurnEnd: () => log.push('end'),
    onServerInterrupted: (h, opts) => {
      interruptions.push(opts?.answerFinished ? `${h}|finished` : h);
      // What DemoSession does on a model-detected barge-in.
      engine.cancelOutput(++epoch, { serverDetected: true });
    },
    onPolicyViolation: (code) => log.push(`violation:${code}`),
    onFatal: (reason) => log.push(`fatal:${reason}`),
  };
  const executeTool = async (_id: string, name: string): Promise<ToolResultPayload> => {
    executed.push({ name, transcript: state.lastUserTranscript, turn: state.userTurnSeq });
    if (opts.toolDelayMs) await sleep(opts.toolDelayMs);
    return { ok: true, status: 'ok', phase: state.phase, dom: state.domSnapshot, llm_instruction: 'done' };
  };
  let epoch = 1;
  const engine: LiveVoiceEngine = new LiveVoiceEngine({
    getState: () => state,
    executeTool,
    callbacks,
    connector: server,
    config: {
      models: ['live-primary', 'live-backup'],
      consentSettleMs: opts.consentSettleMs ?? 60,
      consentSettleMaxMs: 600,
      maxReconnects: 2,
      ...(opts.followUpTimeoutMs ? { followUpTimeoutMs: opts.followUpTimeoutMs } : {}),
    },
  });
  /** The user starts talking over the agent: real mic energy after the agent began answering. */
  const userTalksOver = async () => {
    await sleep(280);
    engine.pushAudio(loudFrame());
  };
  return { state, server, engine, log, executed, audioChunks, userTalksOver, interruptions: () => interruptions, resetInterruptions: () => (interruptions = []) };
}

describe('LiveVoiceEngine', () => {
  it('connects even when setupComplete arrives before connect() resolves, with resumption and compression on', async () => {
    const h = harness();
    await h.engine.start();
    h.engine.pushAudio(Buffer.alloc(320));
    expect(h.server.live.realtime[0]).toMatchObject({ audio: { mimeType: 'audio/pcm;rate=16000' } });
    const config = h.server.connects[0].config!;
    expect(config.sessionResumption).toEqual({});
    expect(config.contextWindowCompression).toBeDefined();
    expect(config.inputAudioTranscription).toBeDefined();
  });

  it('falls back to the next Live model when the first is unavailable', async () => {
    const h = harness();
    h.server.unavailable.add('live-primary');
    await h.engine.start();
    expect(h.engine.model).toBe('live-backup');
  });

  it('commits the spoken user turn BEFORE the first tool of that turn runs', async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit(heard('Open the '));
    h.server.live.emit(heard('contacts list.'));
    h.server.live.emit(toolCall({ name: 'open_contacts_list' }));
    await waitUntil(() => h.server.live.toolResponses.length === 1);
    expect(h.executed).toEqual([{ name: 'open_contacts_list', transcript: 'Open the contacts list.', turn: 1 }]);
    expect(h.log.slice(0, 3)).toEqual(['partial:Open the', 'partial:Open the contacts list.', 'turn1:audio:Open the contacts list.']);
    expect(h.server.live.toolResponses[0][0]).toMatchObject({ name: 'open_contacts_list', response: { output: { ok: true } } });
  });

  it('waits for the transcript to settle before a consent tool ("Yes, but change the email" is not a yes)', async () => {
    const h = harness({ consentSettleMs: 150 });
    await h.engine.start();
    h.server.live.emit(heard('Yes,'));
    h.server.live.emit(toolCall({ name: 'confirm_contact_details' }));
    await sleep(40);
    h.server.live.emit(heard(' but change the email first'));
    await waitUntil(() => h.executed.length === 1);
    expect(h.executed[0].transcript).toBe('Yes, but change the email first');
  });

  it('treats speech heard while the agent talks as the NEXT utterance, never as part of the judged turn', async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit(heard('What is the account field?'));
    h.server.live.emit(audio());
    h.server.live.emit(says('The account field links'));
    await h.userTalksOver();
    h.server.live.emit(heard('Stop, change'));
    h.server.live.emit(interrupted());
    expect(h.state.lastUserTranscript).toBe('What is the account field?');
    expect(h.interruptions()).toEqual(['The account field links']);

    h.server.live.emit(heard(' the name to Jon'));
    h.server.live.emit(toolCall({ name: 'fill_contact_field', args: { field: 'firstName', value: 'Jon' } }));
    await waitUntil(() => h.executed.length === 1);
    expect(h.executed[0]).toEqual({ name: 'fill_contact_field', transcript: 'Stop, change the name to Jon', turn: 2 });
  });

  it('the turnComplete that follows an interruption neither ends a turn nor loses the barge-in speech', async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit(heard('Explain every field'));
    h.server.live.emit(audio());
    h.server.live.emit(says('The salutation field is'));
    await h.userTalksOver();
    h.server.live.emit(heard('Stop. Change the first name'));
    h.server.live.emit(interrupted());
    h.server.live.emit(turnComplete()); // Gemini closes the interrupted generation
    expect(h.log.filter((l) => l === 'end')).toHaveLength(0);

    h.server.live.emit(heard(' to Jon.'));
    h.server.live.emit(toolCall({ name: 'fill_contact_field', args: { field: 'firstName', value: 'Jon' } }));
    await waitUntil(() => h.executed.length === 1);
    expect(h.executed[0]).toEqual({ name: 'fill_contact_field', transcript: 'Stop. Change the first name to Jon.', turn: 2 });
  });

  it('a tool call after a narration turn continues the previous turn instead of opening a phantom one', async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit(heard('Yes, save it.'));
    h.server.live.emit(toolCall({ name: 'confirm_contact_details' }));
    await waitUntil(() => h.server.live.toolResponses.length === 1);
    h.server.live.emit(audio());
    h.server.live.emit(says('Sure, saving now.'));
    h.server.live.emit(turnComplete());
    // The model keeps going without any new user input:
    h.server.live.emit(toolCall({ name: 'save_contact' }));
    await waitUntil(() => h.executed.length === 2);
    expect(h.executed.map((e) => e.turn)).toEqual([1, 1]);
    expect(h.state.userTurnSeq).toBe(1);
  });

  it('closes the exchange if the model never speaks after a tool response', async () => {
    const h = harness();
    (h.engine as unknown as { cfg: { followUpTimeoutMs: number } }).cfg.followUpTimeoutMs = 50;
    await h.engine.start();
    h.server.live.emit(heard('Open contacts'));
    h.server.live.emit(toolCall({ name: 'open_contacts_list' }));
    await waitUntil(() => h.server.live.toolResponses.length === 1);
    h.server.live.emit(turnComplete());
    expect(h.log).not.toContain('end');
    await waitUntil(() => h.log.includes('end'), 1000);
  });

  it('opens a voice turn from mic energy even before any transcript arrives', async () => {
    const h = harness();
    await h.engine.start();
    const loud = Buffer.alloc(3200);
    for (let i = 0; i < 1600; i++) loud.writeInt16LE(i % 2 ? 8000 : -8000, i * 2);
    h.engine.pushAudio(loud);
    h.server.live.emit(toolCall({ name: 'read_screen_state' }));
    await waitUntil(() => h.executed.length === 1);
    expect(h.log[0]).toBe('turn1:audio:∅');
  });

  it('joins narration and follow-up transcript segments with a space', async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit(heard('Open the form'));
    h.server.live.emit(audio());
    h.server.live.emit(says('Opening the form now.'));
    h.server.live.emit(says("I've opened it."));
    h.server.live.emit(turnComplete());
    expect(h.log).toContain("agent:Opening the form now. I've opened it.");
  });

  it('a manual stop drops the rest of the generation and its tool calls until the model finishes', async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit(heard('Fill everything in'));
    h.server.live.emit(audio());
    expect(h.audioChunks).toHaveLength(1);
    h.engine.cancelOutput(2);
    h.server.live.emit(audio());
    h.server.live.emit(toolCall({ name: 'fill_contact_field', args: { field: 'lastName', value: 'X' } }));
    await waitUntil(() => h.server.live.toolResponses.length === 1);
    expect(h.audioChunks).toHaveLength(1);
    expect(h.executed).toHaveLength(0);
    expect(h.server.live.toolResponses[0][0].response).toMatchObject({ output: { status: 'cancelled_before_start' } });
    h.server.live.emit(turnComplete());
    expect(h.log).not.toContain('end');

    h.server.live.emit(heard('Hello?'));
    h.server.live.emit(audio());
    expect(h.audioChunks).toEqual([1, 2]);
  });

  it('a tool-call turn that completes silently is not the end of the exchange; the spoken follow-up is', async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit(heard('Open contacts'));
    h.server.live.emit(toolCall({ name: 'open_contacts_list' }));
    await waitUntil(() => h.server.live.toolResponses.length === 1);
    h.server.live.emit(turnComplete());
    expect(h.log).not.toContain('end');
    h.server.live.emit(audio());
    h.server.live.emit(says('The contacts list is open.'));
    h.server.live.emit(turnComplete());
    expect(h.log.filter((l) => l === 'end')).toHaveLength(1);
    expect(h.log).toContain('agent:The contacts list is open.');
    expect(h.log.filter((l) => l.startsWith('turn'))).toHaveLength(1);
  });

  it('a spoken follow-up that ends with generationComplete only (no turnComplete) still closes the turn', async () => {
    // Sequence recorded from gemini-3.8-live: toolCall, generationComplete, turnComplete, tool
    // response, spoken follow-up, generationComplete -- and no second turnComplete. The turn used
    // to stay "active", so the user's next "yes" was handled as a barge-in that cancelled the
    // save question.
    const h = harness();
    await h.engine.start();
    const done = h.engine.submitText('Change the first name to Jon', 1);
    h.server.live.emit(toolCall({ name: 'request_save_confirmation' }));
    h.server.live.emit(generationComplete());
    h.server.live.emit(turnComplete());
    await waitUntil(() => h.server.live.toolResponses.length === 1);
    await sleep(10);
    expect(h.engine.isTurnActive()).toBe(true);
    h.server.live.emit(audio());
    h.server.live.emit(says('First name Jon. Shall I save this contact?'));
    h.server.live.emit(generationComplete());
    await done;
    expect(h.engine.isTurnActive()).toBe(false);
    expect(h.log.filter((l) => l === 'end')).toHaveLength(1);
    expect(h.log).toContain('agent:First name Jon. Shall I save this contact?');

    // A trailing turnComplete for that generation, if it does come, closes nothing new.
    h.server.live.emit(turnComplete());
    expect(h.log.filter((l) => l === 'end')).toHaveLength(1);

    // The next user turn is a fresh turn, not an interruption of a still-open one.
    h.engine.submitText('Yes, save it', 1);
    expect(h.log.at(-1)).toBe('turn2:text:Yes, save it');
  });

  it("Gemini's `interrupted` for an answer that already ended does not cancel the user's next turn", async () => {
    // Recorded: after a generationComplete-only answer, the user's "Yes" makes Gemini send
    // `interrupted` + turnComplete for that finished generation. That used to be handled as a
    // barge-in: the save question was dropped and the "yes" turn was replaced by an empty one.
    const h = harness();
    await h.engine.start();
    const first = h.engine.submitText('Change the first name to Jon', 1);
    h.server.live.emit(toolCall({ name: 'request_save_confirmation' }));
    h.server.live.emit(turnComplete());
    await waitUntil(() => h.server.live.toolResponses.length === 1);
    h.server.live.emit(audio(480)); // 10 ms of audio: long finished playing by the next turn
    h.server.live.emit(says('Shall I save this contact?'));
    h.server.live.emit(generationComplete());
    await first;
    await sleep(450);

    h.engine.submitText('Yes, save it', 1);
    h.server.live.emit(interrupted());
    h.server.live.emit(turnComplete());
    expect(h.interruptions()).toEqual([]);
    expect(h.engine.isTurnActive()).toBe(false);
    h.server.live.emit(toolCall({ name: 'confirm_contact_details' }));
    await waitUntil(() => h.executed.length === 2);
    expect(h.executed[1]).toEqual({ name: 'confirm_contact_details', transcript: 'Yes, save it', turn: 2 });
    expect(h.log.filter((l) => l.startsWith('turn'))).toEqual(['turn1:text:Change the first name to Jon', 'turn2:text:Yes, save it']);
  });

  it('talking over the still-playing audio of a finished answer stops playback as an after-answer interruption', async () => {
    const h = harness();
    await h.engine.start();
    const first = h.engine.submitText('Read it back', 1);
    h.server.live.emit(toolCall({ name: 'request_save_confirmation' }));
    h.server.live.emit(turnComplete());
    await waitUntil(() => h.server.live.toolResponses.length === 1);
    h.server.live.emit(audio(24_000 * 2 * 3)); // 3 s of audio, generated faster than real time
    h.server.live.emit(says('First name Jon. Shall I save this contact?'));
    h.server.live.emit(generationComplete());
    await first;

    h.engine.pushAudio(loudFrame());
    h.server.live.emit(interrupted());
    expect(h.interruptions()).toEqual(['|finished']);
    expect(h.engine.isTurnActive()).toBe(false);
  });

  it('generationComplete of the tool-call generation itself does not close the exchange', async () => {
    const h = harness();
    await h.engine.start();
    h.engine.submitText('Open contacts', 1);
    h.server.live.emit(toolCall({ name: 'open_contacts_list' }));
    h.server.live.emit(generationComplete());
    await waitUntil(() => h.server.live.toolResponses.length === 1);
    expect(h.log).not.toContain('end');
    expect(h.engine.isTurnActive()).toBe(true);
  });

  it('text input commits immediately with the exact text and resolves when the turn ends', async () => {
    const h = harness();
    await h.engine.start();
    const done = h.engine.submitText('Yes, save it', 1);
    expect(h.log).toEqual(['turn1:text:Yes, save it']);
    expect(h.server.live.realtime.at(-1)).toEqual({ text: 'Yes, save it' });
    h.server.live.emit(audio());
    h.server.live.emit(turnComplete());
    await done;
  });

  it('makes the agent correct itself when it claims a save that did not happen', async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit(heard('Save it'));
    h.server.live.emit(audio());
    h.server.live.emit(says("I've saved the contact for you."));
    h.server.live.emit(turnComplete());
    expect(h.log).toContain('violation:PREMATURE_SAVE_CLAIM');
    expect(String(h.server.live.realtime.at(-1)?.text)).toMatch(/NOT saved/);
  });

  it('reconnects with the resumption handle after the server closes the socket', async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle-123' } } as LiveServerMessage);
    h.server.live.serverClose(1011, 'going away');
    await waitUntil(() => h.server.connects.length === 2, 3000);
    expect(h.server.connects[1].config?.sessionResumption).toEqual({ handle: 'handle-123' });
    h.engine.pushAudio(Buffer.alloc(320));
    expect(h.server.live.realtime).toHaveLength(1);
  });

  it('reports a fatal error after reconnects are exhausted', async () => {
    const h = harness();
    await h.engine.start();
    h.server.unavailable.add('live-primary');
    h.server.live.serverClose(1011, 'gone');
    await waitUntil(() => h.log.some((l) => l.startsWith('fatal:')), 5000);
  });

  it('does not count a greeting as a user turn', async () => {
    const h = harness();
    await h.engine.start();
    h.engine.speakStandalone('Hi!', 1);
    h.server.live.emit(audio());
    h.server.live.emit(says('Hi!'));
    h.server.live.emit(turnComplete());
    expect(h.state.userTurnSeq).toBe(0);
    expect(h.log).toContain('agent:Hi!');
  });
});

describe('LiveVoiceEngine: realtime race conditions (cross-review findings)', () => {
  it('late transcript of the SAME utterance after an early agent ack still reaches the consent check', async () => {
    const h = harness({ consentSettleMs: 120 });
    await h.engine.start();
    h.server.live.emit(heard('Yes,'));
    h.server.live.emit(audio()); // "Got it." -- the acknowledgement the prompt asks for
    h.server.live.emit(says('Got it.'));
    h.server.live.emit(heard(" wait, don't save"));
    h.server.live.emit(toolCall({ name: 'confirm_contact_details' }));
    await waitUntil(() => h.executed.length === 1);
    expect(h.executed[0].transcript).toBe("Yes, wait, don't save");
  });

  it('a consent tool that arrives before ANY transcript waits for it', async () => {
    const h = harness({ consentSettleMs: 100 });
    await h.engine.start();
    h.engine.pushAudio(loudFrame());
    h.server.live.emit(toolCall({ name: 'confirm_contact_details' }));
    await sleep(60);
    h.server.live.emit(heard('Yes, save it.'));
    await waitUntil(() => h.executed.length === 1);
    expect(h.executed[0].transcript).toBe('Yes, save it.');
  });

  it("a server-detected barge-in during a running tool does not drop the model's answer to it", async () => {
    const h = harness({ toolDelayMs: 900 }); // the tool is still running when the user cuts in
    await h.engine.start();
    h.server.live.emit(heard('Fill in the email'));
    h.server.live.emit(toolCall({ name: 'fill_contact_field', args: { field: 'email', value: 'a@b.c' } }));
    await h.userTalksOver();
    h.server.live.emit(heard('Stop'));
    h.server.live.emit(interrupted());
    h.server.live.emit(turnComplete());
    h.server.live.emit(audio());
    expect(h.audioChunks.length).toBe(1);
  });

  it('a turnComplete that arrives while tools run is replayed afterwards (silent follow-up still closes the turn)', async () => {
    const h = harness({ toolDelayMs: 60, followUpTimeoutMs: 80 });
    await h.engine.start();
    h.server.live.emit(heard('Open contacts'));
    h.server.live.emit(toolCall({ name: 'open_contacts_list' }));
    h.server.live.emit(turnComplete()); // while the tool is still running
    await waitUntil(() => h.log.includes('end'), 1500);
    expect(h.engine.isTurnActive()).toBe(false);
  });

  it("the engine's own correction prompt does not swallow the user's pending speech (kept as overheard context)", async () => {
    const h = harness();
    await h.engine.start();
    h.server.live.emit(heard('Save it'));
    h.server.live.emit(audio());
    h.server.live.emit(says("I've saved the contact for you."));
    await h.userTalksOver();
    h.server.live.emit(heard('Wait, what about the email?'));
    h.server.live.emit(turnComplete()); // triggers the correction prompt
    expect(h.log).toContain('violation:PREMATURE_SAVE_CLAIM');
    h.server.live.emit(audio());
    h.server.live.emit(says('Sorry, it is not saved yet.'));
    h.server.live.emit(turnComplete());
    h.server.live.emit(toolCall({ name: 'read_screen_state' }));
    await waitUntil(() => h.executed.length === 1);
    expect(h.log.some((l) => l.endsWith('|overheard:Wait, what about the email?'))).toBe(true);
    // Said over the agent's (wrong) answer, so it is context, not consent material.
    expect(h.executed[0].transcript).toBe('');
  });

  it('an "okay" said over the read-back (agent not interrupted) never counts as the consent of the next turn', async () => {
    const h = harness({ consentSettleMs: 60 });
    await h.engine.start();
    h.server.live.emit(heard('Read it back please'));
    h.server.live.emit(audio());
    h.server.live.emit(says('First name Jon, last name Thornberry. Shall I save this contact?'));
    await h.userTalksOver();
    h.server.live.emit(heard('okay')); // overlapping the read-back; Gemini keeps talking
    h.server.live.emit(turnComplete());
    // The model now acts on what it heard; the user has said nothing new and clear.
    h.engine.pushAudio(loudFrame());
    h.server.live.emit(toolCall({ name: 'confirm_contact_details' }));
    await waitUntil(() => h.executed.length === 1, 2000);
    expect(h.executed[0]).toMatchObject({ name: 'confirm_contact_details', transcript: '', turn: 2 });
  });

  it('a clear "yes" after the read-back finished is judged on its own words, with the overlap as context', async () => {
    const h = harness({ consentSettleMs: 60 });
    await h.engine.start();
    h.server.live.emit(heard('Read it back please'));
    h.server.live.emit(audio());
    h.server.live.emit(says('Jon Thornberry. Shall I save this contact?'));
    await h.userTalksOver();
    h.server.live.emit(heard('okay so'));
    h.server.live.emit(turnComplete());
    h.server.live.emit(heard('Yes, save it.'));
    h.server.live.emit(toolCall({ name: 'confirm_contact_details' }));
    await waitUntil(() => h.executed.length === 1);
    expect(h.executed[0].transcript).toBe('Yes, save it.');
    expect(h.log).toContain('turn2:audio:Yes, save it. |overheard:okay so');
  });

  it('tool results from a dead socket are never sent into the reconnected session', async () => {
    const h = harness({ toolDelayMs: 150 });
    await h.engine.start();
    const first = h.server.live;
    first.emit(heard('Open contacts'));
    first.emit(toolCall({ name: 'open_contacts_list' }));
    await sleep(20);
    first.serverClose(1011, 'going away');
    await waitUntil(() => h.server.connects.length === 2, 3000);
    await sleep(250);
    expect(h.server.live).not.toBe(first);
    expect(h.server.live.toolResponses).toHaveLength(0);
    expect(first.toolResponses).toHaveLength(0);
  });
});
