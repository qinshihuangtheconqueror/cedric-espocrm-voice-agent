import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import type { SessionBrowserDriver, SessionSocket } from '../../src/server/session.js';
import {
  createEmptyFields,
  type ContactFieldName,
  type ContactFingerprint,
  type ScreenSnapshot,
} from '../../src/core/state.js';
import type {
  FillFieldOutcome,
  FoundContact,
  OpenRecordOutcome,
  ReadyState,
  SaveOutcome,
} from '../../src/core/tools.js';
import type { ModelClient } from '../../src/voice/engine.js';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(cond: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timed out');
    await sleep(2);
  }
}

// ---------------------------------------------------------------------------------------------
// Fake EspoCRM
// ---------------------------------------------------------------------------------------------

export type SaveMode =
  | 'normal'
  | 'duplicate_once'
  | 'validation'
  | 'unknown_but_created'
  | 'unknown_not_created';

interface StoredContact {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
}

/** In-memory EspoCRM: routes, a Create Contact form, a records table and failure injection. */
export class FakeEspo implements SessionBrowserDriver {
  route: ScreenSnapshot['route'] = 'contact_list';
  fields = createEmptyFields();
  records: StoredContact[] = [];
  viewingId = '';
  duplicateModalOpen = false;
  saveMode: SaveMode = 'normal';
  /** Records created by an "unknown" save become visible only after this flag flips. */
  pendingLateRecord: StoredContact | null = null;
  readyQueue: ReadyState[] = [];
  fillDelayMs = 0;
  saveClicks = 0;
  fillCalls: Array<{ field: ContactFieldName; value: string }> = [];
  findCalls = 0;
  readonly accounts = ['Acme Corp', 'Acme Holdings', 'Globex'];
  private nextId = 1;

  async launch() {
    return null;
  }
  async close() {}
  async captureScreenshot() {
    return Buffer.from('jpeg');
  }

  snapshot(): ScreenSnapshot {
    const viewing = this.records.find((r) => r.id === this.viewingId);
    return {
      url: `https://espo.test/#${this.route}`,
      route: this.route,
      pageTitle: 'EspoCRM',
      fields: { ...this.fields },
      requiredMissing: this.route === 'contact_create' && !this.fields.lastName.trim() ? ['lastName'] : [],
      validationErrors: [],
      duplicateModalOpen: this.duplicateModalOpen,
      ...(this.route === 'contact_view' && viewing
        ? {
            savedRecord: {
              id: viewing.id,
              name: `${viewing.firstName} ${viewing.lastName}`.trim(),
              email: viewing.email,
              url: `https://espo.test/#Contact/view/${viewing.id}`,
            },
          }
        : {}),
      capturedAt: new Date().toISOString(),
    };
  }

  async ensureReady(): Promise<ReadyState> {
    const next = this.readyQueue.shift() ?? 'ok';
    if (next !== 'ok') {
      this.route = 'dashboard';
      this.fields = createEmptyFields();
    }
    return next;
  }
  async readScreenSnapshot() {
    return this.snapshot();
  }
  async openContactsList() {
    this.route = 'contact_list';
    return this.snapshot();
  }
  async openCreateContactForm() {
    if (this.route !== 'contact_create') {
      this.route = 'contact_create';
      this.fields = createEmptyFields();
    }
    return this.snapshot();
  }
  async highlightField() {
    return this.snapshot();
  }
  async fillField(field: ContactFieldName, value: string): Promise<FillFieldOutcome> {
    this.fillCalls.push({ field, value });
    if (this.fillDelayMs) await sleep(this.fillDelayMs);
    if (field === 'account') {
      const matches = this.accounts.filter((a) => a.toLowerCase().startsWith(value.toLowerCase()));
      const exact = matches.find((a) => a.toLowerCase() === value.toLowerCase());
      if (exact || matches.length === 1) {
        this.fields.account = exact ?? matches[0];
        return { ok: true, verifiedValue: this.fields.account, snapshot: this.snapshot() };
      }
      return { ok: false, verifiedValue: '', ambiguous: true, candidates: matches, error: 'ambiguous', snapshot: this.snapshot() };
    }
    this.fields[field] = value;
    return { ok: true, verifiedValue: value, snapshot: this.snapshot() };
  }
  async clearField(field: ContactFieldName) {
    this.fields[field] = '';
    return this.snapshot();
  }

  private create(): StoredContact {
    const rec = {
      id: `rec${this.nextId++}`,
      firstName: this.fields.firstName,
      lastName: this.fields.lastName,
      email: this.fields.email.toLowerCase(),
    };
    return rec;
  }

  async clickSaveAndVerify(opts: { confirmDuplicate?: boolean } = {}): Promise<SaveOutcome> {
    this.saveClicks += 1;
    if (this.saveMode === 'validation') {
      return { ok: false, outcome: 'validation', error: 'Last Name is required', snapshot: this.snapshot() };
    }
    if (this.saveMode === 'duplicate_once' && !opts.confirmDuplicate) {
      this.duplicateModalOpen = true;
      return { ok: false, outcome: 'duplicate', duplicateWarning: true, error: 'duplicate', snapshot: this.snapshot() };
    }
    if (this.saveMode === 'unknown_but_created') {
      this.records.push(this.create());
      return { ok: false, outcome: 'unknown', error: 'no response', snapshot: this.snapshot() };
    }
    if (this.saveMode === 'unknown_not_created') {
      this.pendingLateRecord = this.create();
      return { ok: false, outcome: 'unknown', error: 'no response', snapshot: this.snapshot() };
    }
    this.duplicateModalOpen = false;
    const rec = this.create();
    this.records.push(rec);
    this.viewingId = rec.id;
    this.route = 'contact_view';
    return {
      ok: true,
      outcome: 'saved',
      recordId: rec.id,
      savedName: `${rec.firstName} ${rec.lastName}`.trim(),
      url: `https://espo.test/#Contact/view/${rec.id}`,
      snapshot: this.snapshot(),
    };
  }

  /** Simulates the slow backend finally committing an "unknown" save. */
  commitLateRecord(): void {
    if (this.pendingLateRecord) this.records.push(this.pendingLateRecord);
    this.pendingLateRecord = null;
  }

  async findContact(fp: ContactFingerprint): Promise<FoundContact | null> {
    this.findCalls += 1;
    const rec = this.records.find(
      (r) =>
        r.lastName.toLowerCase() === fp.lastName.toLowerCase() &&
        r.firstName.toLowerCase() === fp.firstName.toLowerCase() &&
        r.email === fp.email
    );
    return rec ? { id: rec.id, name: `${rec.firstName} ${rec.lastName}`.trim(), email: rec.email } : null;
  }

  async openSavedContact(opts: { recordId?: string; name?: string }): Promise<OpenRecordOutcome> {
    const rec = this.records.find((r) => r.id === opts.recordId);
    if (!rec) return { ok: false, error: 'not found', snapshot: this.snapshot() };
    this.viewingId = rec.id;
    this.route = 'contact_view';
    return { ok: true, recordId: rec.id, snapshot: this.snapshot() };
  }
  async resetWorkflow() {
    this.route = 'contact_list';
    this.fields = createEmptyFields();
    return this.snapshot();
  }
}

// ---------------------------------------------------------------------------------------------
// Fake WebSocket
// ---------------------------------------------------------------------------------------------

export class FakeSocket implements SessionSocket {
  readyState = 1;
  bufferedAmount = 0;
  sent: Array<string | Buffer> = [];
  closed: { code?: number; reason?: string } | null = null;

  send(data: string | Buffer): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  events(type?: string): Array<Record<string, any>> {
    return this.sent
      .filter((d): d is string => typeof d === 'string')
      .map((d) => JSON.parse(d) as Record<string, any>)
      .filter((e) => !type || e.type === type);
  }
  binaries(): Buffer[] {
    return this.sent.filter((d): d is Buffer => Buffer.isBuffer(d));
  }
}

// ---------------------------------------------------------------------------------------------
// Scripted Gemini
// ---------------------------------------------------------------------------------------------

export interface FakeCall {
  name: string;
  args?: Record<string, unknown>;
}

let fcCounter = 0;

export function modelReply(text = '', calls: FakeCall[] = []): GenerateContentResponse {
  const functionCalls = calls.map((c) => ({ id: `fc${++fcCounter}`, name: c.name, args: c.args ?? {} }));
  const parts = [
    ...(text ? [{ text }] : []),
    ...functionCalls.map((fc) => ({ functionCall: fc })),
  ];
  return {
    candidates: [{ content: { role: 'model', parts } }],
    text: text || undefined,
    functionCalls: functionCalls.length ? functionCalls : undefined,
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
  } as unknown as GenerateContentResponse;
}

export function apiError(status: number, message = `HTTP ${status}`): Error {
  return Object.assign(new Error(message), { status });
}

export type ChatStep =
  | GenerateContentResponse
  | Error
  | ((params: GenerateContentParameters) => GenerateContentResponse | Promise<GenerateContentResponse>);

/**
 * Deterministic stand-in for the Gemini SDK. Chat calls consume `chat` steps in order; STT and TTS
 * calls are routed to their own handlers. Every request is recorded for assertions.
 */
export class ScriptedModel implements ModelClient {
  chat: ChatStep[] = [];
  chatRequests: GenerateContentParameters[] = [];
  sttRequests = 0;
  ttsRequests: string[] = [];
  stt: (() => Promise<string>) | null = null;
  tts: ((text: string) => Promise<Buffer | null>) | null = null;

  async generateContent(params: GenerateContentParameters): Promise<GenerateContentResponse> {
    const config = params.config ?? {};
    if (config.responseModalities?.length) {
      const text = String(params.contents);
      this.ttsRequests.push(text);
      const wav = this.tts ? await this.tts(text) : Buffer.from('RIFFfake');
      if (!wav) return { candidates: [] } as unknown as GenerateContentResponse;
      return {
        candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/wav', data: wav.toString('base64') } }] } }],
      } as unknown as GenerateContentResponse;
    }

    const isStt = JSON.stringify(params.contents).includes('Transcribe the spoken');
    if (isStt) {
      this.sttRequests += 1;
      const text = this.stt ? await this.stt() : '';
      return { text, candidates: [] } as unknown as GenerateContentResponse;
    }

    this.chatRequests.push(structuredClone({ ...params, config: { ...config, abortSignal: undefined } }));
    const step = this.chat.shift();
    if (!step) return modelReply('(no more scripted replies)');
    if (step instanceof Error) throw step;
    if (typeof step === 'function') return step(params);
    return step;
  }
}
