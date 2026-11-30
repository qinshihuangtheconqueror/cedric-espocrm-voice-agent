import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  Modality,
  type Content,
  type GenerateContentResponse,
  type Part,
} from '@google/genai';
import { envConfig } from '../common/config.js';
import { createLogger, type Logger } from '../common/logger.js';
import type { TtsProvider } from '../core/events.js';
import { SYSTEM_PROMPT } from '../core/prompt.js';
import type { SessionState } from '../core/state.js';
import { GEMINI_FUNCTION_DECLARATIONS, toModelPayload } from '../core/tools.js';
import type { ModelClient, ToolCallExecutor, VoiceEngine, VoiceEngineCallbacks } from './engine.js';
import { AckClipCache, ackForTool, splitForSpeech } from './speech.js';

export function wrapPcmAsWav(pcmBytes: Buffer, sampleRate = 24000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBytes.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE((sampleRate * numChannels * bitsPerSample) / 8, 28);
  header.writeUInt16LE((numChannels * bitsPerSample) / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcmBytes.length, 40);
  return Buffer.concat([header, pcmBytes]);
}

export function stripSpeechFormatting(text: string): string {
  return text
    .replace(/[*_`#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Phrases that assert the contact record now exists. Narration such as "I've added Jon as the
 * first name" or "I created the form" is NOT a save claim and must pass through untouched.
 */
const SAVE_CLAIM_RE =
  /\b(?:(?:i|we)(?:'ve| have)?\s+(?:just\s+|now\s+|successfully\s+)?(?:saved|created)\s+(?:the\s+|this\s+|your\s+|a\s+new\s+)?(?:contact|record)|(?:contact|record|it)\s+(?:has|have)\s+been\s+(?:successfully\s+)?(?:saved|created)|(?:contact|record)\s+(?:is|was)\s+(?:now\s+)?(?:saved|created)|(?:successfully|all)\s+saved|saved\s+successfully)\b/i;
const NEGATED_CLAIM_RE = /\b(?:not|n't|never|yet to|before saving|without saving)\b/i;

/** True when the text asserts that the contact record now exists. */
export function claimsSaved(text: string): boolean {
  return text.split(/(?<=[.!?])\s+/).some((s) => SAVE_CLAIM_RE.test(s) && !NEGATED_CLAIM_RE.test(s));
}

/** Rewrites a premature "it's saved" claim made before the server verified the save. */
export function sanitizePrematureSaveClaim(text: string, phase: string): string {
  if (phase === 'VERIFIED') return text;
  const sentences = text.split(/(?<=[.!?])\s+/);
  let rewrote = false;
  const kept = sentences.filter((s) => {
    const claims = SAVE_CLAIM_RE.test(s) && !NEGATED_CLAIM_RE.test(s);
    if (claims) rewrote = true;
    return !claims;
  });
  if (!rewrote) return text;
  logger.warn('Removed premature save claim from agent reply', { phase });
  const rest = kept.join(' ').trim();
  return `${rest ? rest + ' ' : ''}The contact is not saved yet.`.trim();
}

const SAVE_QUESTION_RE = /\bsave\b[^.!?]*\?/i;

/** Visible text of a model response (excluding thoughts), read from parts to avoid SDK warnings. */
export function responseText(res: GenerateContentResponse): string {
  const parts = res.candidates?.[0]?.content?.parts;
  if (!parts) return res.text ?? '';
  return parts
    .filter((p) => typeof p.text === 'string' && !p.thought)
    .map((p) => p.text)
    .join('');
}

/**
 * Trims history to at most `maxItems`, starting on a plain user turn so that no functionResponse
 * is ever separated from its functionCall. If the window contains no such boundary, the window is
 * widened backwards instead of dropping all context.
 */
export function trimHistorySafely(history: Content[], maxItems = 24): Content[] {
  if (history.length <= maxItems) return history;
  const isBoundary = (item: Content) =>
    item.role === 'user' && !item.parts?.some((p) => 'functionResponse' in p && p.functionResponse);

  const start = history.length - maxItems;
  for (let i = start; i < history.length; i++) {
    if (isBoundary(history[i])) return history.slice(i);
  }
  for (let i = start - 1; i >= 0; i--) {
    if (isBoundary(history[i])) return history.slice(i);
  }
  return history;
}

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

export function isRetryableError(err: unknown): boolean {
  const status = (err as { status?: unknown })?.status;
  if (typeof status === 'number' && RETRYABLE_STATUS.has(status)) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(408|429|500|502|503|504|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|timeout|timed out|aborted|fetch failed|ECONNRESET)\b/i.test(
    msg
  );
}

const logger = createLogger('HybridVoiceEngine');

export interface EngineModelConfig {
  textModel: string;
  fallbackModels: string[];
  sttModel: string;
  ttsModels: string[];
  voiceName: string;
  maxToolSteps: number;
  maxNarrations: number;
  llmTimeoutMs: number;
  /** If the current model has not answered after this long, race the next model in parallel. */
  hedgeAfterMs: number;
  sttTimeoutMs: number;
  ttsTimeoutMs: number;
  historyItems: number;
  /** Play a cached intent-only acknowledgement when a turn starts with a silent tool call. */
  ackEnabled: boolean;
}

export function defaultEngineConfig(): EngineModelConfig {
  return {
    textModel: envConfig.TEXT_MODEL,
    fallbackModels: envConfig.FALLBACK_MODELS,
    sttModel: envConfig.STT_MODEL,
    ttsModels: [envConfig.TTS_MODEL, envConfig.TTS_FALLBACK_MODEL].filter(Boolean),
    voiceName: envConfig.VOICE_NAME,
    maxToolSteps: 10,
    maxNarrations: 2,
    llmTimeoutMs: 14_000,
    hedgeAfterMs: 3_500,
    sttTimeoutMs: 8_000,
    ttsTimeoutMs: 7_000,
    historyItems: 24,
    ackEnabled: true,
  };
}

let defaultModelClient: ModelClient | null = null;

/** One Gemini client per process, so per-process caches (acknowledgement clips) are shared. */
function sharedModelClient(): ModelClient {
  defaultModelClient ??= new GoogleGenAI({ apiKey: envConfig.GEMINI_API_KEY, httpOptions: { apiVersion: 'v1beta' } }).models;
  return defaultModelClient;
}

const ackCaches = new WeakMap<ModelClient, Map<string, AckClipCache>>();

/**
 * Acknowledgement clips are identical for every session with the same voice: synthesize them once
 * per process (per model client), not once per session — each warm-up costs several TTS calls.
 */
function sharedAckCache(
  model: ModelClient,
  key: string,
  synthesize: (text: string) => Promise<Buffer | null>
): AckClipCache {
  let byKey = ackCaches.get(model);
  if (!byKey) ackCaches.set(model, (byKey = new Map()));
  let cache = byKey.get(key);
  if (!cache) byKey.set(key, (cache = new AckClipCache(synthesize)));
  return cache;
}

export interface HybridEngineDeps {
  getState: () => SessionState;
  executeTool: ToolCallExecutor;
  callbacks: VoiceEngineCallbacks;
  tts: TtsProvider;
  model?: ModelClient;
  config?: Partial<EngineModelConfig>;
  logger?: Logger;
}

type TurnInput = { kind: 'text'; text: string } | { kind: 'audio'; wav: Buffer; mimeType: string };

/**
 * Turn-based voice agent: user text (from browser SpeechRecognition) or a VAD-segmented audio
 * utterance -> Gemini function-calling loop over the browser tools -> spoken reply (Gemini TTS
 * clips, or browser speechSynthesis).
 *
 * Guarantees:
 * - Turns are processed strictly one at a time; a turn submitted under an old epoch never runs.
 * - Every functionCall in history gets a matching functionResponse, including cancelled ones.
 * - Speech clips are synthesized in parallel but delivered in the order they were produced.
 * - Nothing from a cancelled epoch reaches the user.
 */
export class HybridVoiceEngine implements VoiceEngine {
  readonly kind = 'hybrid' as const;
  private readonly model: ModelClient;
  private readonly cfg: EngineModelConfig;
  private readonly log: Logger;
  private history: Content[] = [];
  private pendingContextNotes: string[] = [];
  private activeAbort: AbortController | null = null;
  private currentEpoch = 1;
  /** Epochs of turns that are queued or running; cancelled ones keep draining but are not "live". */
  private outstandingEpochs: number[] = [];
  private turnQueue: Promise<void> = Promise.resolve();
  private preferredModel: string;
  private plannedCalls: string[] = [];
  private clipSeq = 0;
  private speechChain: Promise<void> = Promise.resolve();
  private tts: TtsProvider;
  private readonly acks: AckClipCache;

  constructor(private readonly deps: HybridEngineDeps) {
    this.cfg = { ...defaultEngineConfig(), ...deps.config };
    this.tts = deps.tts;
    this.log = deps.logger ?? logger;
    this.model = deps.model ?? sharedModelClient();
    this.preferredModel = this.cfg.textModel;
    this.acks = sharedAckCache(this.model, `${this.cfg.voiceName}|${this.cfg.ttsModels.join(',')}`, (text) =>
      this.synthesizeGeminiTts(text, AbortSignal.timeout(20_000))
    );
    this.warmAcks();
  }

  private warmAcks(): void {
    if (this.tts === 'gemini' && this.cfg.ackEnabled) void this.acks.warm();
  }

  private get callbacks(): VoiceEngineCallbacks {
    return this.deps.callbacks;
  }

  isTurnActive(): boolean {
    return this.outstandingEpochs.includes(this.currentEpoch);
  }

  setTtsProvider(tts: TtsProvider): void {
    this.tts = tts;
    this.warmAcks();
  }

  seedTranscript(items: Array<{ role: 'user' | 'agent'; text: string }>): void {
    const clean = items.slice(-12);
    const seeded: Content[] = [];
    if (clean.length > 0 && clean[0].role === 'agent') {
      seeded.push({ role: 'user', parts: [{ text: '[Session started]' }] });
    }
    for (const item of clean) {
      seeded.push({ role: item.role === 'user' ? 'user' : 'model', parts: [{ text: item.text }] });
    }
    this.history = trimHistorySafely(seeded, this.cfg.historyItems);
  }

  injectContext(note: string): void {
    if (!note.trim()) return;
    this.pendingContextNotes.push(note.trim());
    if (this.pendingContextNotes.length > 4) this.pendingContextNotes.shift();
  }

  cancelOutput(newEpoch: number, _opts?: { serverDetected?: boolean }): string[] {
    this.currentEpoch = newEpoch;
    const planned = this.plannedCalls;
    this.plannedCalls = [];
    this.activeAbort?.abort();
    this.activeAbort = null;
    this.speechChain = Promise.resolve();
    return planned;
  }

  submitText(text: string, epoch: number): Promise<void> {
    return this.enqueueTurn({ kind: 'text', text }, epoch);
  }

  submitAudio(wav: Buffer, mimeType: string, epoch: number): Promise<void> {
    return this.enqueueTurn({ kind: 'audio', wav, mimeType }, epoch);
  }

  speakStandalone(text: string, epoch: number): void {
    this.callbacks.onAgentText(text, epoch);
    this.speakChunks(text, epoch, new AbortController().signal);
  }

  async stop(): Promise<void> {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  private enqueueTurn(input: TurnInput, epoch: number): Promise<void> {
    this.currentEpoch = epoch;
    this.outstandingEpochs.push(epoch);
    const run = this.turnQueue
      .then(() => this.runTurn(input, epoch))
      .catch((err) => this.log.error('Turn crashed', { error: (err as Error).message }))
      .finally(() => {
        const idx = this.outstandingEpochs.indexOf(epoch);
        if (idx >= 0) this.outstandingEpochs.splice(idx, 1);
      });
    this.turnQueue = run;
    return run;
  }

  private isLive(epoch: number, signal: AbortSignal): boolean {
    return !signal.aborted && epoch === this.currentEpoch;
  }

  private async runTurn(input: TurnInput, epoch: number): Promise<void> {
    if (epoch !== this.currentEpoch) return;
    const abort = new AbortController();
    this.activeAbort = abort;

    try {
      let parts: Part[];
      if (input.kind === 'text') {
        this.callbacks.onUserTurnStart({ kind: 'text', transcript: input.text }, epoch);
        parts = [{ text: input.text }];
      } else {
        this.callbacks.onUserTurnStart({ kind: 'audio', transcript: null }, epoch);
        let transcript: string | null = null;
        try {
          transcript = await this.transcribeAudio(input.wav, input.mimeType, abort.signal);
        } catch (err) {
          if (!this.isLive(epoch, abort.signal)) return;
          this.log.warn('Transcription failed; sending audio to the model directly', {
            error: (err as Error).message.slice(0, 160),
          });
        }
        if (!this.isLive(epoch, abort.signal)) return;

        if (transcript === '') {
          // The STT model heard no speech: answer immediately instead of a full agent round-trip.
          this.finishWithReply("Sorry, I didn't catch that. Could you say it again?", epoch, abort.signal);
          await this.speechChain;
          this.callbacks.onTurnEnd(epoch);
          return;
        }
        if (transcript) {
          this.callbacks.onUserTranscript(transcript, epoch);
          parts = [{ text: transcript }];
        } else {
          // Transcript unknown: the save guard sees an empty utterance and will refuse consent.
          parts = [
            { inlineData: { mimeType: input.mimeType, data: input.wav.toString('base64') } },
            { text: 'The user spoke this audio. Respond to it in the context of the current screen.' },
          ];
        }
      }

      await this.processUserParts(parts, epoch, abort);
    } finally {
      if (this.activeAbort === abort) this.activeAbort = null;
    }
  }

  private async transcribeAudio(wav: Buffer, mimeType: string, signal: AbortSignal): Promise<string> {
    const t0 = Date.now();
    try {
      const res = await this.model.generateContent({
        model: this.cfg.sttModel,
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType, data: wav.toString('base64') } },
              {
                text: 'Transcribe the spoken English or Vietnamese in this audio verbatim. Return ONLY the transcript. If there is no intelligible speech, return an empty string.',
              },
            ],
          },
        ],
        config: {
          abortSignal: AbortSignal.any([signal, AbortSignal.timeout(this.cfg.sttTimeoutMs)]),
          temperature: 0,
        },
      });
      this.reportModelCall('stt', this.cfg.sttModel, t0, true, res);
      return (res.text || '').trim().replace(/^["']|["']$/g, '');
    } catch (err) {
      this.reportModelCall('stt', this.cfg.sttModel, t0, false, undefined, err);
      throw err;
    }
  }

  private reportModelCall(
    kind: 'chat' | 'stt' | 'tts',
    model: string,
    t0: number,
    ok: boolean,
    res?: GenerateContentResponse,
    err?: unknown
  ): void {
    this.callbacks.onModelCall({
      kind,
      model,
      latencyMs: Date.now() - t0,
      ok,
      promptTokens: res?.usageMetadata?.promptTokenCount,
      outputTokens: res?.usageMetadata?.candidatesTokenCount,
      ...(err ? { error: (err as Error).message?.slice(0, 160) } : {}),
    });
  }

  private closeInterruptedHistory(): void {
    const last = this.history[this.history.length - 1];
    if (last?.role === 'user') {
      this.history.push({ role: 'model', parts: [{ text: '[interrupted by the user]' }] });
    }
  }

  private async processUserParts(userParts: Part[], epoch: number, abort: AbortController): Promise<void> {
    const state = this.deps.getState();
    const dom = state.domSnapshot;
    const filled = Object.fromEntries(Object.entries(dom.fields).filter(([, v]) => v.trim()));
    const contextHeader = [
      `[LIVE SCREEN CONTEXT] route=${dom.route} phase=${state.phase} filledFields=${JSON.stringify(filled)}`,
      ...this.pendingContextNotes.splice(0),
    ].join('\n');

    // Every turn starts on the primary model; a fallback that won a race only sticks for this turn.
    this.preferredModel = this.cfg.textModel;
    this.history.push({ role: 'user', parts: [{ text: contextHeader }, ...userParts] });
    this.history = trimHistorySafely(this.history, this.cfg.historyItems);

    let finalReplyText = '';
    let narrations = 0;

    try {
      for (let step = 0; step < this.cfg.maxToolSteps; step++) {
        if (!this.isLive(epoch, abort.signal)) return this.closeInterruptedHistory();

        const response = await this.generateWithFallback(abort.signal, true);
        if (!this.isLive(epoch, abort.signal)) return this.closeInterruptedHistory();

        const candidateContent = response.candidates?.[0]?.content;
        const functionCalls = response.functionCalls ?? [];
        if (candidateContent) this.history.push(candidateContent);
        const stepText = stripSpeechFormatting(responseText(response));

        if (functionCalls.length === 0) {
          finalReplyText = stepText;
          break;
        }

        // Narrate before acting, so speech leads the screen instead of lagging behind it.
        if (stepText && narrations < this.cfg.maxNarrations) {
          narrations += 1;
          const narration = sanitizePrematureSaveClaim(stepText, this.deps.getState().phase);
          this.callbacks.onAgentText(narration, epoch);
          this.speakChunks(narration, epoch, abort.signal);
        } else if (step === 0 && !stepText && this.cfg.ackEnabled) {
          // The model went straight to acting: fill the silence with an instant, intent-only ack.
          this.speakAck(ackForTool(functionCalls[0]?.name ?? ''), epoch, abort.signal);
        }

        const labels = functionCalls.map((fc) => `${fc.name}(${JSON.stringify(fc.args ?? {}).slice(0, 60)})`);
        const responseParts: Part[] = [];
        for (let i = 0; i < functionCalls.length; i++) {
          const fc = functionCalls[i];
          const name = fc.name || 'unknown';
          const callId = fc.id || `call_${epoch}_${step}_${i}`;
          let output: Record<string, unknown>;
          if (!this.isLive(epoch, abort.signal)) {
            output = {
              ok: false,
              status: 'cancelled_before_start',
              llm_instruction: 'Not executed: the user interrupted before this action started.',
            };
          } else {
            this.plannedCalls = labels.slice(i + 1);
            const result = await this.deps.executeTool(callId, name, (fc.args as Record<string, unknown>) ?? {});
            output = toModelPayload(result);
          }
          responseParts.push({ functionResponse: { id: fc.id, name, response: { output } } });
        }
        this.plannedCalls = [];
        this.history.push({ role: 'user', parts: responseParts });
      }

      if (!finalReplyText && this.isLive(epoch, abort.signal)) {
        // Step cap reached (or the model returned no text): force a spoken summary without tools.
        const summary = await this.generateWithFallback(abort.signal, false);
        if (!this.isLive(epoch, abort.signal)) return this.closeInterruptedHistory();
        const content = summary.candidates?.[0]?.content;
        if (content) this.history.push(content);
        finalReplyText = stripSpeechFormatting(responseText(summary));
      }
    } catch (err) {
      if (!this.isLive(epoch, abort.signal)) return this.closeInterruptedHistory();
      this.log.error('Agent turn failed', { error: (err as Error).message.slice(0, 300) });
      this.closeInterruptedHistory();
      this.finishWithReply(
        'Sorry, I hit a connection problem talking to the model. The screen is unchanged since my last step. Could you repeat that?',
        epoch,
        abort.signal
      );
      await this.speechChain;
      if (this.isLive(epoch, abort.signal)) this.callbacks.onTurnEnd(epoch);
      return;
    } finally {
      this.plannedCalls = [];
    }

    if (!this.isLive(epoch, abort.signal)) return;
    this.finishWithReply(this.finalizeReply(finalReplyText), epoch, abort.signal);
    await this.speechChain;
    if (this.isLive(epoch, abort.signal)) this.callbacks.onTurnEnd(epoch);
  }

  /**
   * Server-side guarantees on the final spoken reply:
   * - no "it's saved" claim before the save was verified;
   * - if the agent asked the save question this turn, the user actually hears the on-screen values
   *   and an explicit "Shall I save this contact?" — so a "yes" in the next turn has a clear referent.
   */
  finalizeReply(text: string): string {
    const state = this.deps.getState();
    let out = sanitizePrematureSaveClaim(text, state.phase);
    const q = state.saveQuestion;
    if (q && q.turnSeq === state.userTurnSeq) {
      const lastName = state.domSnapshot.fields.lastName.trim().toLowerCase();
      if (lastName && !out.toLowerCase().includes(lastName)) {
        out = `${out} Here is what's on screen: ${q.summary}.`.trim();
      }
      if (!SAVE_QUESTION_RE.test(out)) out = `${out} Shall I save this contact?`.trim();
    }
    return out || 'Done on screen. What would you like to do next?';
  }

  private finishWithReply(text: string, epoch: number, signal: AbortSignal): void {
    this.callbacks.onAgentText(text, epoch);
    this.speakChunks(text, epoch, signal);
  }

  /** Sentence-chunked speech: chunks synthesize in parallel, the first one is audible sooner. */
  private speakChunks(text: string, epoch: number, signal: AbortSignal): void {
    for (const chunk of splitForSpeech(text)) this.speak(chunk, epoch, signal);
  }

  /** Plays a pre-synthesized acknowledgement without waiting for TTS; skipped if not cached yet. */
  private speakAck(text: string, epoch: number, signal: AbortSignal): void {
    if (this.tts === 'none' || !this.isLive(epoch, signal)) return;
    if (this.tts === 'browser') {
      this.callbacks.onAgentText(text, epoch);
      this.speak(text, epoch, signal);
      return;
    }
    const wav = this.acks.get(text);
    if (!wav) return;
    const clipId = ++this.clipSeq;
    this.callbacks.onAgentText(text, epoch);
    this.speechChain = this.speechChain.then(() => {
      if (this.isLive(epoch, signal)) this.callbacks.onWavClip(text, wav, epoch, clipId);
    });
  }

  /** Synthesizes immediately (in parallel with later clips) but delivers clips strictly in order. */
  private speak(text: string, epoch: number, signal: AbortSignal): void {
    if (!text || this.tts === 'none' || !this.isLive(epoch, signal)) return;
    const clipId = ++this.clipSeq;

    if (this.tts === 'browser') {
      this.speechChain = this.speechChain.then(() => {
        if (this.isLive(epoch, signal)) this.callbacks.onBrowserSpeak(text, epoch, clipId);
      });
      return;
    }

    const synth = this.synthesizeGeminiTts(text, signal).catch(() => null);
    this.speechChain = this.speechChain.then(async () => {
      const wav = await synth;
      if (!this.isLive(epoch, signal)) return;
      if (wav) this.callbacks.onWavClip(text, wav, epoch, clipId);
      else this.callbacks.onBrowserSpeak(text, epoch, clipId);
    });
  }

  /**
   * Calls the preferred model; on a retryable error moves to the next model immediately, and if a
   * model is merely slow (no answer after `hedgeAfterMs`) races the next model in parallel. The first
   * successful response wins and the others are aborted. Model calls have no side effects (tools run
   * only after a response is accepted), so racing them is safe.
   */
  private generateWithFallback(signal: AbortSignal, allowTools: boolean): Promise<GenerateContentResponse> {
    const candidates = [...new Set([this.preferredModel, this.cfg.textModel, ...this.cfg.fallbackModels])];
    const config = {
      systemInstruction: SYSTEM_PROMPT,
      temperature: 0.25,
      tools: [{ functionDeclarations: GEMINI_FUNCTION_DECLARATIONS }],
      ...(allowTools ? {} : { toolConfig: { functionCallingConfig: { mode: FunctionCallingConfigMode.NONE } } }),
    };

    return new Promise<GenerateContentResponse>((resolve, reject) => {
      if (signal.aborted) return reject(new Error('Aborted'));
      const racers = new Map<string, AbortController>();
      let next = 0;
      let settled = false;
      let lastError: unknown = new Error('All Gemini models failed');
      let hedgeTimer: NodeJS.Timeout | null = null;

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        if (hedgeTimer) clearTimeout(hedgeTimer);
        signal.removeEventListener('abort', onAbort);
        fn();
      };
      const onAbort = () => {
        racers.forEach((c) => c.abort());
        finish(() => reject(new Error('Aborted')));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const launch = (reason: 'first' | 'error' | 'hedge') => {
        if (settled || next >= candidates.length) return;
        const model = candidates[next++];
        const ctrl = new AbortController();
        racers.set(model, ctrl);
        if (reason !== 'first') this.log.warn('Starting fallback model', { model, reason });
        const t0 = Date.now();

        this.model
          .generateContent({
            model,
            contents: this.history,
            config: {
              ...config,
              abortSignal: AbortSignal.any([ctrl.signal, AbortSignal.timeout(this.cfg.llmTimeoutMs)]),
            },
          })
          .then((res) => {
            racers.delete(model);
            if (settled) return;
            this.reportModelCall('chat', model, t0, true, res);
            this.preferredModel = model;
            racers.forEach((c) => c.abort());
            finish(() => resolve(res));
          })
          .catch((err) => {
            racers.delete(model);
            if (settled) return;
            this.reportModelCall('chat', model, t0, false, undefined, err);
            lastError = err;
            if (isRetryableError(err)) launch('error');
            if (racers.size === 0) finish(() => reject(lastError));
          });

        if (hedgeTimer) clearTimeout(hedgeTimer);
        if (next < candidates.length && this.cfg.hedgeAfterMs > 0) {
          hedgeTimer = setTimeout(() => launch('hedge'), this.cfg.hedgeAfterMs);
        }
      };

      launch('first');
    });
  }

  private async synthesizeGeminiTts(text: string, signal: AbortSignal): Promise<Buffer | null> {
    for (const model of this.cfg.ttsModels) {
      if (signal.aborted) return null;
      const t0 = Date.now();
      try {
        const res = await this.model.generateContent({
          model,
          contents: text,
          config: {
            abortSignal: AbortSignal.any([signal, AbortSignal.timeout(this.cfg.ttsTimeoutMs)]),
            responseModalities: [Modality.AUDIO],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.cfg.voiceName } } },
          },
        });
        const inline = res.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        this.reportModelCall('tts', model, t0, Boolean(inline?.data), res);
        if (!inline?.data) continue;
        const raw = Buffer.from(inline.data, 'base64');
        const mime = (inline.mimeType || '').toLowerCase();
        if (mime.includes('wav')) return raw;
        const rate = /rate=(\d+)/.exec(mime);
        return wrapPcmAsWav(raw, rate ? Number(rate[1]) : 24000);
      } catch (err) {
        this.reportModelCall('tts', model, t0, false, undefined, err);
        if (signal.aborted) return null;
        this.log.warn('TTS model failed', { model, error: (err as Error).message?.slice(0, 120) });
      }
    }
    return null;
  }
}
