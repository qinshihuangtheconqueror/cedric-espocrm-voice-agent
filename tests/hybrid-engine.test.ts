import type { Content } from '@google/genai';
import { describe, expect, it } from 'vitest';
import { createInitialSessionState } from '../src/core/state.js';
import type { ToolResultPayload } from '../src/core/tools.js';
import type { ModelCallInfo, VoiceEngineCallbacks } from '../src/voice/engine.js';
import {
  HybridVoiceEngine,
  isRetryableError,
  sanitizePrematureSaveClaim,
  stripSpeechFormatting,
  trimHistorySafely,
} from '../src/voice/hybrid.js';
import { apiError, modelReply, ScriptedModel, sleep } from './helpers/fakes.js';

function harness(tts: 'none' | 'gemini' | 'browser' = 'none') {
  const state = createInitialSessionState('engine-test');
  const model = new ScriptedModel();
  const events: string[] = [];
  const modelCalls: ModelCallInfo[] = [];
  const clips: Array<{ text: string; clipId: number }> = [];
  const toolCalls: string[] = [];
  const callbacks: VoiceEngineCallbacks = {
    onUserTurnStart: ({ transcript }) => {
      state.userTurnSeq += 1;
      state.lastUserTranscript = transcript ?? '';
      events.push(`turn:${transcript}`);
    },
    onUserTranscript: (t) => events.push(`stt:${t}`),
    onAgentText: (t) => events.push(`agent:${t}`),
    onWavClip: (text, _wav, _e, clipId) => clips.push({ text, clipId }),
    onBrowserSpeak: (text, _e, clipId) => clips.push({ text, clipId }),
    onModelCall: (info) => modelCalls.push(info),
    onTurnEnd: () => events.push('end'),
  };
  const executeTool = async (_id: string, name: string): Promise<ToolResultPayload> => {
    toolCalls.push(name);
    return { ok: true, status: 'ok', phase: state.phase, dom: state.domSnapshot, llm_instruction: 'done' };
  };
  const engine = new HybridVoiceEngine({
    getState: () => state,
    executeTool,
    callbacks,
    tts,
    model,
    config: { textModel: 'primary', fallbackModels: ['backup'], sttModel: 'stt', ttsModels: ['tts'] },
  });
  return { state, model, engine, events, modelCalls, clips, toolCalls };
}

/** Every functionCall in history must be answered by a functionResponse in the next item. */
function assertPaired(history: Content[]) {
  history.forEach((item, i) => {
    const calls = item.parts?.filter((p) => p.functionCall) ?? [];
    if (!calls.length) return;
    const next = history[i + 1];
    const responses = next?.parts?.filter((p) => p.functionResponse) ?? [];
    expect(responses.map((r) => r.functionResponse?.name)).toEqual(calls.map((c) => c.functionCall?.name));
  });
}

describe('HybridVoiceEngine agent loop', () => {
  it('runs tools in order, answers every call, and ends with a spoken reply', async () => {
    const h = harness();
    h.model.chat = [
      modelReply('Opening the form.', [{ name: 'open_create_contact_form' }, { name: 'read_screen_state' }]),
      modelReply('The form is open. What is the last name?'),
    ];
    await h.engine.submitText('create a contact', 1);
    expect(h.toolCalls).toEqual(['open_create_contact_form', 'read_screen_state']);
    expect(h.events).toEqual([
      'turn:create a contact',
      'agent:Opening the form.',
      'agent:The form is open. What is the last name?',
      'end',
    ]);
    assertPaired(h.model.chatRequests[1].contents as Content[]);
  });

  it('falls back immediately on a retryable error, and starts the next turn on the primary again', async () => {
    const h = harness();
    h.model.chat = [apiError(503, 'UNAVAILABLE'), modelReply('Hello!'), modelReply('Again!')];
    await h.engine.submitText('hi', 1);
    await h.engine.submitText('hi again', 1);
    expect(h.model.chatRequests.map((r) => r.model)).toEqual(['primary', 'backup', 'primary']);
    expect(h.modelCalls.filter((c) => c.kind === 'chat').map((c) => c.ok)).toEqual([false, true, true]);
  });

  it('hedges a slow primary: races the fallback and takes whichever answers first', async () => {
    const state = createInitialSessionState('hedge');
    const aborted: string[] = [];
    const replies: string[] = [];
    const engine = new HybridVoiceEngine({
      getState: () => state,
      executeTool: async () => ({ ok: true, status: 'ok', phase: 'IDLE', dom: state.domSnapshot, llm_instruction: '' }),
      callbacks: {
        onUserTurnStart: () => {},
        onUserTranscript: () => {},
        onAgentText: (t) => replies.push(t),
        onWavClip: () => {},
        onBrowserSpeak: () => {},
        onModelCall: () => {},
        onTurnEnd: () => {},
      },
      tts: 'none',
      config: { textModel: 'primary', fallbackModels: ['backup'], hedgeAfterMs: 20 },
      model: {
        generateContent: (params) =>
          new Promise((resolve, reject) => {
            const delay = params.model === 'primary' ? 500 : 5;
            const timer = setTimeout(() => resolve(modelReply(`from ${params.model}`)), delay);
            params.config?.abortSignal?.addEventListener('abort', () => {
              clearTimeout(timer);
              aborted.push(String(params.model));
              reject(new Error('aborted'));
            });
          }),
      },
    });
    const t0 = Date.now();
    await engine.submitText('hi', 1);
    expect(replies).toEqual(['from backup']);
    expect(aborted).toEqual(['primary']);
    expect(Date.now() - t0).toBeLessThan(300);
  });

  it('does not retry non-retryable errors and tells the user honestly', async () => {
    const h = harness();
    h.model.chat = [apiError(400, 'INVALID_ARGUMENT')];
    await h.engine.submitText('hi', 1);
    expect(h.model.chatRequests).toHaveLength(1);
    expect(h.events.at(-2)).toMatch(/connection problem/);
    expect(h.events.at(-1)).toBe('end');
  });

  it('caps tool steps and forces a tool-less spoken summary', async () => {
    const h = harness();
    h.model.chat = Array.from({ length: 10 }, () => modelReply('', [{ name: 'read_screen_state' }]));
    h.model.chat.push(modelReply('I checked the screen several times; nothing changed.'));
    await h.engine.submitText('loop', 1);
    const last = h.model.chatRequests.at(-1)!;
    expect(h.model.chatRequests).toHaveLength(11);
    expect(JSON.stringify(last.config?.toolConfig)).toMatch(/NONE/);
    expect(h.events.at(-2)).toMatch(/nothing changed/);
  });

  it('skips turns whose epoch was superseded before they started', async () => {
    const h = harness();
    h.model.chat = [modelReply('second')];
    const stale = h.engine.submitText('first', 1);
    h.engine.cancelOutput(2);
    await stale;
    await h.engine.submitText('second', 2);
    expect(h.events).toEqual(['turn:second', 'agent:second', 'end']);
  });

  it('cancellation reports the planned calls that will not run and keeps history paired', async () => {
    const h = harness();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const engine = new HybridVoiceEngine({
      getState: () => h.state,
      executeTool: async (_id, name) => {
        h.toolCalls.push(name);
        await gate;
        return { ok: true, status: 'ok', phase: 'FILLING', dom: h.state.domSnapshot, llm_instruction: 'ok' };
      },
      callbacks: {
        onUserTurnStart: () => {},
        onUserTranscript: () => {},
        onAgentText: (t) => h.events.push(t),
        onWavClip: () => {},
        onBrowserSpeak: () => {},
        onModelCall: () => {},
        onTurnEnd: () => h.events.push('end'),
      },
      tts: 'none',
      model: h.model,
      config: { textModel: 'primary', fallbackModels: [] },
    });
    h.model.chat = [
      modelReply('', [
        { name: 'fill_contact_field', args: { field: 'firstName', value: 'A' } },
        { name: 'fill_contact_field', args: { field: 'lastName', value: 'B' } },
        { name: 'fill_contact_field', args: { field: 'email', value: 'c@d.e' } },
      ]),
      modelReply('Okay, what would you like instead?'),
    ];
    const turn = engine.submitText('fill A B c@d.e', 1);
    while (h.toolCalls.length === 0) await sleep(1);
    const dropped = engine.cancelOutput(2);
    expect(dropped).toHaveLength(2);
    expect(dropped[0]).toMatch(/lastName/);
    release();
    await turn;
    expect(h.toolCalls).toEqual(['fill_contact_field']);
    expect(h.events).not.toContain('end');

    await engine.submitText('stop, change it', 2);
    const history = h.model.chatRequests.at(-1)!.contents as Content[];
    assertPaired(history);
    const responses = history.flatMap((c) => c.parts ?? []).filter((p) => p.functionResponse);
    expect(responses.map((r) => (r.functionResponse?.response as { output: { status: string } }).output.status)).toEqual([
      'ok',
      'cancelled_before_start',
      'cancelled_before_start',
    ]);
  });

  it('delivers speech clips in order even when a later clip synthesizes faster', async () => {
    const h = harness('gemini');
    h.model.tts = async (text) => {
      await sleep(text.startsWith('Opening') ? 40 : 1);
      return Buffer.from(text);
    };
    h.model.chat = [modelReply('Opening the form now.', [{ name: 'open_create_contact_form' }]), modelReply('Done.')];
    await h.engine.submitText('go', 1);
    expect(h.clips.map((c) => c.text)).toEqual(['Opening the form now.', 'Done.']);
    expect(h.clips[0].clipId).toBeLessThan(h.clips[1].clipId);
  });

  it('falls back to browser speech when Gemini TTS returns no audio', async () => {
    const h = harness('gemini');
    h.model.tts = async () => null;
    h.model.chat = [modelReply('Hello there.')];
    await h.engine.submitText('hi', 1);
    expect(h.clips).toEqual([{ text: 'Hello there.', clipId: 1 }]);
  });

  it('answers "didn\'t catch that" without an agent round-trip when STT hears nothing', async () => {
    const h = harness();
    h.model.stt = async () => '';
    await h.engine.submitAudio(Buffer.alloc(400), 'audio/wav', 1);
    expect(h.model.chatRequests).toHaveLength(0);
    expect(h.events).toContain("agent:Sorry, I didn't catch that. Could you say it again?");
  });

  it('enforces the read-back and the save question on the turn that asked it', () => {
    const h = harness();
    h.state.userTurnSeq = 3;
    h.state.domSnapshot.fields.lastName = 'Nguyen';
    h.state.saveQuestion = { turnSeq: 3, hash: 'x', summary: 'First name: An; Last name: Nguyen' };
    expect(h.engine.finalizeReply('All set on screen.')).toBe(
      "All set on screen. Here is what's on screen: First name: An; Last name: Nguyen. Shall I save this contact?"
    );
    expect(h.engine.finalizeReply('An Nguyen is entered. Shall I save it?')).toBe('An Nguyen is entered. Shall I save it?');
  });
});

describe('reply sanitizing', () => {
  it.each([
    ["I've saved the contact for you.", 'REVIEW', 'The contact is not saved yet.'],
    ['Great news. The contact has been created!', 'FILLING', 'Great news. The contact is not saved yet.'],
    ["I've added Jon as the first name. What's the email?", 'FILLING', "I've added Jon as the first name. What's the email?"],
    ['I created the form for you.', 'COLLECTING', 'I created the form for you.'],
    ["I haven't saved it yet.", 'REVIEW', "I haven't saved it yet."],
    ["I've saved the contact!", 'VERIFIED', "I've saved the contact!"],
  ])('%j in %s', (input, phase, expected) => {
    expect(sanitizePrematureSaveClaim(input, phase)).toBe(expected);
  });

  it('strips markdown for speech', () => {
    expect(stripSpeechFormatting('Hello **Jon** `Smith`!')).toBe('Hello Jon Smith!');
  });
});

describe('history trimming', () => {
  const text = (role: string, t: string): Content => ({ role, parts: [{ text: t }] });
  const call: Content = { role: 'model', parts: [{ functionCall: { name: 'a', args: {} } }] };
  const resp: Content = { role: 'user', parts: [{ functionResponse: { name: 'a', response: {} } }] };

  it('never starts on a functionResponse', () => {
    const h = [text('user', 'hi'), call, resp, text('model', 'done'), text('user', 'next'), text('model', 'ok')];
    const trimmed = trimHistorySafely(h, 4);
    expect(trimmed[0]).toEqual(text('user', 'next'));
  });

  it('widens the window backwards instead of dropping all context', () => {
    const h = [text('user', 'start'), call, resp, call, resp, call, resp];
    const trimmed = trimHistorySafely(h, 3);
    expect(trimmed[0]).toEqual(text('user', 'start'));
  });

  it('classifies retryable errors by status and message', () => {
    expect(isRetryableError(apiError(429))).toBe(true);
    expect(isRetryableError(new Error('fetch failed'))).toBe(true);
    expect(isRetryableError(apiError(400, 'INVALID_ARGUMENT'))).toBe(false);
  });
});

describe('speech latency helpers', () => {
  it('splits at sentence boundaries without breaking emails or abbreviations', async () => {
    const { splitForSpeech } = await import('../src/voice/speech.js');
    expect(splitForSpeech('I entered john.doe@example.com for Dr. Smith. Shall I save this contact?')).toEqual([
      'I entered john.doe@example.com for Dr. Smith.',
      'Shall I save this contact?',
    ]);
    expect(splitForSpeech('Okay. Opening it.')).toEqual(['Okay. Opening it.']);
    expect(splitForSpeech('A long first sentence that is long enough. B second one is also long enough here. C third. D fourth.')).toHaveLength(3);
  });

  it('plays a cached intent-only ack when the model acts before speaking', async () => {
    const h = harness('gemini');
    await sleep(5); // ack clips are warmed at construction
    h.model.chat = [modelReply('', [{ name: 'open_contacts_list' }]), modelReply('The contacts list is open.')];
    await h.engine.submitText('show contacts', 1);
    expect(h.clips.map((c) => c.text)).toEqual(['Sure, one moment.', 'The contacts list is open.']);
  });

  it('does not add an ack when the model already narrated', async () => {
    const h = harness('gemini');
    await sleep(5);
    h.model.chat = [modelReply('Opening contacts.', [{ name: 'open_contacts_list' }]), modelReply('Done.')];
    await h.engine.submitText('show contacts', 1);
    expect(h.clips.map((c) => c.text)).toEqual(['Opening contacts.', 'Done.']);
  });
});
