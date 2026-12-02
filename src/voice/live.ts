import {
  GoogleGenAI,
  Modality,
  StartSensitivity,
  type Content,
  type FunctionCall,
  type FunctionResponse,
  type LiveConnectParameters,
  type LiveServerMessage,
} from '@google/genai';
import { envConfig } from '../common/config.js';
import { createLogger, type Logger } from '../common/logger.js';
import type { TtsProvider } from '../core/events.js';
import { LIVE_PROMPT_ADDENDUM, SYSTEM_PROMPT } from '../core/prompt.js';
import type { SessionState } from '../core/state.js';
import { GEMINI_FUNCTION_DECLARATIONS, toModelPayload } from '../core/tools.js';
import type { ToolCallExecutor, VoiceEngine, VoiceEngineCallbacks } from './engine.js';
import { claimsSaved } from './hybrid.js';

/** The slice of a Gemini Live session the engine uses (the SDK `Session` satisfies it). */
export interface LiveSessionLike {
  sendRealtimeInput(params: { audio?: { data: string; mimeType: string }; text?: string; audioStreamEnd?: boolean }): void;
  sendClientContent(params: { turns: Content[]; turnComplete: boolean }): void;
  sendToolResponse(params: { functionResponses: FunctionResponse[] }): void;
  close(): void;
}

export interface LiveConnector {
  connect(params: LiveConnectParameters): Promise<LiveSessionLike>;
}

export interface LiveEngineConfig {
  models: string[];
  voiceName: string;
  connectTimeoutMs: number;
  /** Consent tools wait until the user's transcript has been quiet this long... */
  consentSettleMs: number;
  /** ...but never longer than this. */
  consentSettleMaxMs: number;
  maxReconnects: number;
  /**
   * Server VAD: silence that ends a user turn. Undefined = the model's default, which in the live
   * voice test did not cut users off between sentences (800 ms did).
   */
  silenceDurationMs?: number;
  /** If the model owes a reply after a tool response but stays silent this long, close the turn. */
  followUpTimeoutMs: number;
}

/** Mic frames above this RMS (int16 scale) count as the user speaking (server-side energy check). */
const USER_VOICE_RMS = 600;

function pcmRms(pcm: Buffer): number {
  const samples = Math.floor(pcm.length / 2);
  if (samples === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const v = pcm.readInt16LE(i * 2);
    sum += v * v;
  }
  return Math.sqrt(sum / samples);
}

export function defaultLiveConfig(): LiveEngineConfig {
  return {
    models: [envConfig.LIVE_MODEL, envConfig.LIVE_FALLBACK_MODEL].filter(Boolean),
    voiceName: envConfig.VOICE_NAME,
    connectTimeoutMs: 10_000,
    consentSettleMs: 450,
    consentSettleMaxMs: 1500,
    maxReconnects: 3,
    followUpTimeoutMs: 5000,
  };
}

export interface LiveEngineDeps {
  getState: () => SessionState;
  executeTool: ToolCallExecutor;
  callbacks: VoiceEngineCallbacks;
  connector?: LiveConnector;
  config?: Partial<LiveEngineConfig>;
  logger?: Logger;
}

/** Tools whose correctness depends on the exact words of the current user turn. */
const CONSENT_TOOLS = new Set(['confirm_contact_details', 'save_contact']);

const LIVE_AUDIO_IN_MIME = 'audio/pcm;rate=16000';
const LIVE_AUDIO_OUT_RATE = 24_000;

/** One user utterance and the agent's response to it. */
interface Exchange {
  /**
   * Who started it: the user by voice or text, the engine itself (greeting, correction), or nobody
   * new — the model continuing its previous answer (e.g. a tool call after a narration turn).
   */
  origin: 'audio' | 'text' | 'internal' | 'continuation' | null;
  userText: string;
  committed: boolean;
  agentText: string;
  /** Agent audio/text has started for this exchange. */
  hadOutput: boolean;
  toolResponses: number;
  /** Tool responses were sent and the model has not spoken since: it owes a follow-up. */
  awaitingFollowUp: boolean;
  /**
   * The model's turnComplete for this exchange was already consumed while it still owed a reply to
   * tool results. Gemini Live may then send the spoken follow-up with only a generationComplete.
   */
  turnCompleteSeen: boolean;
  /** Duration of the agent audio sent for this exchange. */
  audioMs: number;
  /** When the agent's first audio/text of this exchange arrived (0 = not yet). */
  outputStartedAt: number;
  /** Speech the user overlapped with the agent's previous answer (context only, never consent). */
  overheard: string;
}

const freshExchange = (): Exchange => ({
  origin: null,
  userText: '',
  committed: false,
  agentText: '',
  hadOutput: false,
  toolResponses: 0,
  awaitingFollowUp: false,
  turnCompleteSeen: false,
  audioMs: 0,
  outputStartedAt: 0,
  overheard: '',
});

/**
 * Mic energy this long after the agent started answering means the user started a NEW utterance
 * (a barge-in). Transcript chunks without such energy are the late tail of the turn being answered.
 */
const BARGE_IN_GRACE_MS = 250;
/** Network and jitter-buffer delay between sending agent audio and the client playing it. */
const PLAYBACK_SLACK_MS = 400;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Realtime full-duplex voice engine on the Gemini Live API.
 *
 * Mic audio streams in continuously; the model's own voice-activity detection decides when the
 * user has finished or is barging in; agent audio streams out as it is generated; tools are called
 * mid-conversation over the same socket.
 *
 * The save gate's guarantees are preserved:
 * - The user's turn is committed (turn counter + transcript) the moment the model starts
 *   responding — before any tool of that turn runs.
 * - Consent tools (confirm/save) wait for the user's transcript to settle, so "Yes, but change
 *   the email" cannot be judged on its first word.
 * - Transcript chunks that arrive while the agent is already speaking are treated as the NEXT
 *   utterance (a barge-in), never appended to the turn whose consent was already judged.
 * - If the agent says the contact is saved when it is not, it is made to correct itself.
 */
export class LiveVoiceEngine implements VoiceEngine {
  readonly kind = 'live' as const;
  private readonly cfg: LiveEngineConfig;
  private readonly log: Logger;
  private readonly connector: LiveConnector;
  private session: LiveSessionLike | null = null;
  private ready = false;
  private closed = false;
  private resumeHandle: string | undefined;
  private reconnects = 0;
  private modelIndex = 0;
  private currentEpoch = 1;

  private ex: Exchange = freshExchange();
  /** User speech heard while the agent was still talking: it starts the next exchange. */
  private carryUserText = '';
  private lastUserSpeechAt = 0;
  private generationOpen = false;
  private dropOutput = false;
  private toolsRunning = 0;
  private toolChain: Promise<void> = Promise.resolve();
  private plannedCalls: string[] = [];
  private readonly cancelledIds = new Set<string>();
  /** A turnComplete arrived while tools were running; it is replayed once they finish. */
  private turnCompleteDeferred = false;
  /** Gemini sends a turnComplete for the generation it just interrupted; it closes nothing new. */
  private swallowNextTurnComplete = false;
  /**
   * The last exchange was closed by generationComplete, so Gemini still considers that generation
   * open: its late turnComplete, or the `interrupted` it sends when the next input arrives, belongs
   * to an answer that already ended and must not cancel or close the new exchange.
   */
  private staleGenerationOpen = false;
  /** Estimated end of client playback of the answer that generationComplete closed. */
  private closedAnswerPlaybackEndsAt = 0;
  /** Did the user speak or type since the last exchange ended? Only then can a new turn start. */
  private userInputSinceTurnEnd = false;
  private lastUserVoiceAt = 0;
  private followUpTimer: NodeJS.Timeout | null = null;
  private turnWaiters: Array<() => void> = [];
  private connectedAt = 0;

  constructor(private readonly deps: LiveEngineDeps) {
    this.cfg = { ...defaultLiveConfig(), ...deps.config };
    this.log = deps.logger ?? createLogger('LiveVoiceEngine');
    this.connector =
      deps.connector ??
      (() => {
        const ai = new GoogleGenAI({ apiKey: envConfig.GEMINI_API_KEY, httpOptions: { apiVersion: 'v1beta' } });
        return { connect: (p: LiveConnectParameters) => ai.live.connect(p) };
      })();
  }

  private get cb(): VoiceEngineCallbacks {
    return this.deps.callbacks;
  }

  get model(): string {
    return this.cfg.models[this.modelIndex] ?? this.cfg.models[0];
  }

  // ------------------------------------------------------------------------------------------
  // Connection
  // ------------------------------------------------------------------------------------------

  async start(): Promise<void> {
    let lastError: unknown;
    for (this.modelIndex = 0; this.modelIndex < this.cfg.models.length; this.modelIndex++) {
      try {
        await this.connect();
        return;
      } catch (err) {
        lastError = err;
        this.log.warn('Live model unavailable; trying next', { model: this.model, error: (err as Error).message });
      }
    }
    throw lastError instanceof Error ? lastError : new Error('No Live model available');
  }

  private connect(): Promise<void> {
    const model = this.model;
    const t0 = Date.now();
    this.ready = false;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let setupDone = false;
      let session: LiveSessionLike | null = null;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cb.onModelCall({ kind: 'live', model, latencyMs: Date.now() - t0, ok: !err, error: err?.message });
        if (err) {
          try {
            session?.close();
          } catch {}
          reject(err);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(() => settle(new Error(`Live connect timed out (${model})`)), this.cfg.connectTimeoutMs);
      // The SDK can deliver setupComplete before connect() resolves: wait for both.
      const maybeReady = () => {
        if (!setupDone || !session || settled) return;
        this.session = session;
        this.ready = true;
        this.connectedAt = Date.now();
        settle();
      };

      this.connector
        .connect({
          model,
          config: {
            responseModalities: [Modality.AUDIO],
            systemInstruction: SYSTEM_PROMPT + LIVE_PROMPT_ADDENDUM,
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: this.cfg.voiceName } } },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            tools: [{ functionDeclarations: GEMINI_FUNCTION_DECLARATIONS }],
            realtimeInputConfig: {
              automaticActivityDetection: {
                // Fast to notice the user starting to talk (barge-in). End-of-turn timing keeps the
                // model's defaults: tighter settings cut users off at the pause between sentences.
                startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
                ...(this.cfg.silenceDurationMs ? { silenceDurationMs: this.cfg.silenceDurationMs } : {}),
              },
            },
            sessionResumption: this.resumeHandle ? { handle: this.resumeHandle } : {},
            contextWindowCompression: { slidingWindow: {} },
          },
          callbacks: {
            onmessage: (msg: LiveServerMessage) => {
              if (msg.setupComplete) {
                setupDone = true;
                maybeReady();
              }
              if (settled && this.session === session) this.handleMessage(msg);
            },
            onerror: (e: ErrorEvent) => {
              if (!settled) settle(new Error(e?.message || 'Live socket error'));
              else this.log.warn('Live socket error', { error: e?.message });
            },
            onclose: (e: CloseEvent) => {
              if (!settled) settle(new Error(`Live closed during setup (${e.code}): ${e.reason}`));
              else if (this.session === session) void this.onUnexpectedClose(e.code, e.reason);
            },
          },
        })
        .then((s) => {
          session = s;
          maybeReady();
        })
        .catch((err) => settle(err instanceof Error ? err : new Error(String(err))));
    });
  }

  private async onUnexpectedClose(code: number, reason: string): Promise<void> {
    this.ready = false;
    this.session = null;
    if (this.closed) return;
    this.log.warn('Live session closed; reconnecting', { code, reason, resumable: Boolean(this.resumeHandle) });
    this.releaseTurnWaiters();
    this.generationOpen = false;
    // Nothing from the dead socket carries over: open exchange, buffered speech, pending replies.
    // In-flight tool batches see the session change and do not answer into the new one.
    this.clearFollowUpWait();
    this.ex = freshExchange();
    this.carryUserText = '';
    this.swallowNextTurnComplete = false;
    this.turnCompleteDeferred = false;
    this.staleGenerationOpen = false;
    this.dropOutput = false;

    while (this.reconnects < this.cfg.maxReconnects && !this.closed) {
      this.reconnects += 1;
      await sleep(250 * this.reconnects);
      try {
        await this.connect();
        this.log.info('Live session resumed', { attempt: this.reconnects, resumed: Boolean(this.resumeHandle) });
        if (!this.resumeHandle) {
          this.injectContext('[SESSION RECONNECTED] The voice connection was re-established; earlier conversation may be missing. Call read_screen_state before acting.');
        }
        this.reconnects = 0;
        return;
      } catch (err) {
        this.log.warn('Live reconnect failed', { attempt: this.reconnects, error: (err as Error).message });
      }
    }
    if (!this.closed) this.cb.onFatal?.(`Realtime voice connection lost (${code} ${reason})`);
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.ready = false;
    this.releaseTurnWaiters();
    try {
      this.session?.close();
    } catch {}
    this.session = null;
  }

  // ------------------------------------------------------------------------------------------
  // Input
  // ------------------------------------------------------------------------------------------

  isTurnActive(): boolean {
    return this.generationOpen || this.toolsRunning > 0;
  }

  pushAudio(pcm16k: Buffer): void {
    if (!this.ready || !this.session || pcm16k.length === 0) return;
    if (pcmRms(pcm16k) > USER_VOICE_RMS) {
      this.userInputSinceTurnEnd = true;
      this.lastUserVoiceAt = Date.now();
    }
    this.session.sendRealtimeInput({ audio: { data: pcm16k.toString('base64'), mimeType: LIVE_AUDIO_IN_MIME } });
  }

  endAudio(): void {
    if (!this.ready || !this.session) return;
    this.session.sendRealtimeInput({ audioStreamEnd: true });
  }

  submitText(text: string, epoch: number): Promise<void> {
    this.currentEpoch = epoch;
    if (!this.generationOpen) this.dropOutput = false;
    this.clearFollowUpWait();
    this.swallowNextTurnComplete = false;
    this.carryUserText = '';
    this.ex = freshExchange();
    this.ex.origin = 'text';
    this.ex.userText = text;
    this.userInputSinceTurnEnd = true;
    this.commitUserTurn();
    const done = this.nextTurnEnd();
    if (this.ready && this.session) this.session.sendRealtimeInput({ text });
    else this.releaseTurnWaiters();
    return done;
  }

  submitAudio(): Promise<void> {
    // Realtime mode streams microphone audio through pushAudio(); utterance uploads are not used.
    return Promise.resolve();
  }

  /** Context the model must know before the user's next words (interruptions, manual edits). */
  injectContext(note: string): void {
    if (!note.trim() || !this.ready || !this.session) return;
    this.session.sendClientContent({ turns: [{ role: 'user', parts: [{ text: note }] }], turnComplete: false });
  }

  speakStandalone(text: string, epoch: number): void {
    this.sendInternalPrompt(`(System note, not from the user) Greet the user now by saying exactly: "${text}"`, epoch);
  }

  private sendInternalPrompt(text: string, epoch: number): void {
    this.currentEpoch = epoch;
    // User speech not yet answered must survive the engine's own prompt (it starts the next turn).
    if (!this.ex.committed && this.ex.origin === 'audio' && (this.ex.userText || this.ex.overheard)) {
      this.carryUserText = this.ex.overheard + this.ex.userText + this.carryUserText;
    }
    this.ex = freshExchange();
    this.ex.origin = 'internal';
    if (this.ready && this.session) this.session.sendRealtimeInput({ text });
  }

  setTtsProvider(_tts: TtsProvider): void {
    // The realtime model speaks natively; muting is handled by the client.
  }

  seedTranscript(items: Array<{ role: 'user' | 'agent'; text: string }>): void {
    if (items.length === 0) return;
    const summary = items
      .slice(-8)
      .map((i) => `${i.role === 'user' ? 'User' : 'Cedric'}: ${i.text}`)
      .join('\n');
    this.injectContext(`[CONVERSATION SO FAR]\n${summary}`);
  }

  cancelOutput(newEpoch: number, opts: { serverDetected?: boolean } = {}): string[] {
    this.currentEpoch = newEpoch;
    const planned = this.plannedCalls;
    this.plannedCalls = [];
    // A manual stop cannot halt server-side generation: drop the rest of it until the model
    // finishes or is interrupted. A server-detected barge-in has already stopped generation, and
    // the model's answer to the barge-in must not be dropped.
    if (!opts.serverDetected && (this.generationOpen || this.toolsRunning > 0)) {
      this.dropOutput = true;
      this.clearFollowUpWait();
    }
    this.releaseTurnWaiters();
    return planned;
  }

  // ------------------------------------------------------------------------------------------
  // Server messages
  // ------------------------------------------------------------------------------------------

  /** Test hook: feeds a server message as if it came from the socket. */
  handleMessage(msg: LiveServerMessage): void {
    this.traceServerMessage(msg);
    const update = msg.sessionResumptionUpdate;
    if (update?.resumable && update.newHandle) this.resumeHandle = update.newHandle;
    if (msg.goAway) this.log.info('Live server will close soon', { timeLeft: msg.goAway.timeLeft });

    const sc = msg.serverContent;
    if (sc?.inputTranscription?.text) this.onUserSpeech(sc.inputTranscription.text);
    if (sc?.interrupted) this.onInterrupted();
    for (const part of sc?.modelTurn?.parts ?? []) {
      if (part.inlineData?.data) this.onModelAudio(Buffer.from(part.inlineData.data, 'base64'));
    }
    if (sc?.outputTranscription?.text) this.onAgentSpeech(sc.outputTranscription.text);
    if (msg.toolCallCancellation?.ids?.length) {
      for (const id of msg.toolCallCancellation.ids) this.cancelledIds.add(id);
      this.cb.onToolCallsCancelled?.(msg.toolCallCancellation.ids);
    }
    if (msg.toolCall?.functionCalls?.length) {
      const calls = msg.toolCall.functionCalls;
      this.beginOutput();
      this.toolsRunning += 1;
      this.toolChain = this.toolChain
        .then(() => this.runTools(calls))
        .catch((err) => this.log.error('Live tool batch failed', { error: (err as Error).message }))
        .finally(() => {
          this.toolsRunning = Math.max(0, this.toolsRunning - 1);
          if (this.toolsRunning === 0 && this.turnCompleteDeferred) {
            this.turnCompleteDeferred = false;
            this.onTurnComplete();
          }
        });
    }
    if (sc?.generationComplete) this.onGenerationComplete();
    if (sc?.turnComplete) this.onTurnComplete();
  }

  /**
   * Seen on the live API: tool call -> turnComplete -> tool response -> spoken follow-up ->
   * generationComplete, and no second turnComplete. Without closing here the turn stays "active"
   * forever, so the user's next words are treated as a barge-in and cancel the save question.
   */
  private onGenerationComplete(): void {
    const ex = this.ex;
    if (!ex.turnCompleteSeen || !ex.hadOutput || ex.awaitingFollowUp) return;
    if (this.toolsRunning > 0 || this.dropOutput) return;
    this.closedAnswerPlaybackEndsAt = ex.outputStartedAt + ex.audioMs + PLAYBACK_SLACK_MS;
    this.finishExchange();
    this.staleGenerationOpen = true;
  }

  private onUserSpeech(text: string): void {
    this.lastUserSpeechAt = Date.now();
    this.userInputSinceTurnEnd = true;
    if (this.ex.hadOutput) {
      // Transcription lags the audio. Only fresh mic energy after the agent started answering
      // makes this a new utterance (barge-in); otherwise it is the tail of the turn being answered
      // and must reach the transcript the save gate judges ("Yes," ... "wait, don't save").
      const bargeIn = this.lastUserVoiceAt > this.ex.outputStartedAt + BARGE_IN_GRACE_MS;
      if (bargeIn || this.ex.origin !== 'audio') {
        this.carryUserText += text;
        this.cb.onUserPartial?.(this.carryUserText.trim());
        return;
      }
      this.ex.userText += text;
      if (this.ex.committed) this.cb.onUserTranscript(this.ex.userText.trim(), this.currentEpoch);
      return;
    }
    if (!this.ex.origin) this.ex.origin = 'audio';
    if (this.ex.origin !== 'audio') {
      this.carryUserText += text;
      return;
    }
    this.ex.userText += text;
    if (this.ex.committed) this.cb.onUserTranscript(this.ex.userText.trim(), this.currentEpoch);
    else this.cb.onUserPartial?.(this.ex.userText.trim());
  }

  /** Commits the user's turn exactly once, before the agent's first output or tool of the exchange. */
  private commitUserTurn(): void {
    if (this.ex.committed || this.ex.origin === 'internal' || this.ex.origin === 'continuation') return;
    if (!this.ex.origin && !this.userInputSinceTurnEnd) {
      // The model is continuing its previous answer (e.g. a tool call after a narration turn):
      // nobody new spoke, so this must not open a user turn.
      this.ex.origin = 'continuation';
      return;
    }
    this.ex.committed = true;
    const kind = this.ex.origin === 'text' ? 'text' : 'audio';
    this.ex.origin = kind;
    const overheard = this.ex.overheard.trim();
    this.cb.onUserTurnStart(
      { kind, transcript: this.ex.userText.trim() || null, ...(overheard ? { overheard } : {}) },
      this.currentEpoch
    );
  }

  private beginOutput(): void {
    // Output of a new generation: any marker of the previous one would have arrived by now.
    this.staleGenerationOpen = false;
    this.commitUserTurn();
    this.generationOpen = true;
  }

  private onModelAudio(pcm: Buffer): void {
    if (this.dropOutput) return;
    this.beginOutput();
    this.markOutputStarted();
    this.clearFollowUpWait();
    this.ex.audioMs += (pcm.length / 2 / LIVE_AUDIO_OUT_RATE) * 1000;
    this.cb.onAudioChunk?.(pcm, this.currentEpoch, LIVE_AUDIO_OUT_RATE);
  }

  private onAgentSpeech(text: string): void {
    if (this.dropOutput) return;
    this.beginOutput();
    this.markOutputStarted();
    this.clearFollowUpWait();
    // Transcript segments of a narration and its post-tool follow-up arrive without a separator.
    const needsSpace = /[.!?,]$/.test(this.ex.agentText) && !/^\s/.test(text);
    this.ex.agentText += needsSpace ? ` ${text}` : text;
    this.cb.onAgentPartial?.(text, this.currentEpoch);
  }

  private markOutputStarted(): void {
    if (!this.ex.hadOutput) this.ex.outputStartedAt = Date.now();
    this.ex.hadOutput = true;
  }

  private onInterrupted(): void {
    if (this.staleGenerationOpen && !this.ex.hadOutput) {
      // Gemini "interrupts" the answer that already finished because the user spoke or typed next.
      // Nothing the user was hearing is cut, and the new exchange (with its words) stays as it is.
      this.staleGenerationOpen = false;
      this.swallowNextTurnComplete = true;
      // If its audio is still playing, the user talked over it: stop playback, keep what it asked.
      if (Date.now() < this.closedAnswerPlaybackEndsAt) this.cb.onServerInterrupted?.('', { answerFinished: true });
      return;
    }
    this.staleGenerationOpen = false;
    const heard = this.ex.agentText.trim();
    const wasDropping = this.dropOutput;
    this.dropOutput = false;
    this.generationOpen = false;
    this.swallowNextTurnComplete = true;
    this.ex = freshExchange();
    this.ex.origin = 'audio';
    this.ex.userText = this.carryUserText;
    this.carryUserText = '';
    this.clearFollowUpWait();
    this.turnCompleteDeferred = false;
    if (wasDropping) return; // the user had already stopped this generation manually
    this.cb.onServerInterrupted?.(heard);
  }

  private onTurnComplete(): void {
    if (this.staleGenerationOpen && !this.ex.hadOutput && this.ex.toolResponses === 0) {
      // The turnComplete of the generation that generationComplete already closed.
      this.staleGenerationOpen = false;
      return;
    }
    if (this.swallowNextTurnComplete && !this.ex.hadOutput && this.ex.toolResponses === 0) {
      // Closing marker of the interrupted generation: the barge-in exchange is still open.
      this.swallowNextTurnComplete = false;
      return;
    }
    this.swallowNextTurnComplete = false;
    // Tools of this generation are still running: handle the turnComplete once they finish.
    if (this.toolsRunning > 0) {
      this.turnCompleteDeferred = true;
      return;
    }
    if (this.dropOutput) {
      this.dropOutput = false;
      this.generationOpen = false;
      this.startNextExchange();
      return;
    }
    // The model owes a reply to tool results (some models end the tool-call turn first and speak
    // in a follow-up generation). Keep the exchange open; close it if the reply never comes.
    if (this.ex.awaitingFollowUp) {
      this.ex.turnCompleteSeen = true;
      if (!this.followUpTimer) {
        this.followUpTimer = setTimeout(() => {
          this.followUpTimer = null;
          if (this.ex.awaitingFollowUp && !this.closed) {
            this.ex.awaitingFollowUp = false;
            this.finishExchange();
          }
        }, this.cfg.followUpTimeoutMs);
        this.followUpTimer.unref?.();
      }
      return;
    }
    this.finishExchange();
  }

  private clearFollowUpWait(): void {
    this.ex.awaitingFollowUp = false;
    if (this.followUpTimer) clearTimeout(this.followUpTimer);
    this.followUpTimer = null;
  }

  private finishExchange(): void {
    const text = this.ex.agentText.trim();
    const origin = this.ex.origin;
    this.generationOpen = false;
    if (text) this.cb.onAgentText(text, this.currentEpoch);
    if (origin !== 'internal' || text) this.cb.onTurnEnd(this.currentEpoch);
    this.startNextExchange();
    this.releaseTurnWaiters();

    if (text && claimsSaved(text) && this.deps.getState().phase !== 'VERIFIED') {
      this.cb.onPolicyViolation?.('PREMATURE_SAVE_CLAIM', text);
      this.sendInternalPrompt(
        '(System correction, not from the user) You just said the contact was saved, but it is NOT saved: save_contact has not succeeded. Correct yourself to the user in one short sentence and continue.',
        this.currentEpoch
      );
    }
  }

  /**
   * Opens the next exchange after the agent finished its answer WITHOUT being interrupted. Speech
   * the user produced over that answer was not acted on by the model as a barge-in, and may have
   * been said before the user heard the end (e.g. "okay" over the read-back): it becomes context
   * for the next turn, but not part of the words consent is judged on.
   */
  private startNextExchange(): void {
    this.userInputSinceTurnEnd = Boolean(this.carryUserText) || Date.now() - this.lastUserVoiceAt < 300;
    this.ex = freshExchange();
    if (this.carryUserText) {
      this.ex.origin = 'audio';
      this.ex.overheard = this.carryUserText;
      this.carryUserText = '';
    }
  }

  // ------------------------------------------------------------------------------------------
  // Tools
  // ------------------------------------------------------------------------------------------

  /**
   * Waits until the user's words for this turn have arrived and gone quiet. Quiet is measured on
   * both transcript chunks and mic energy (transcription can lag the audio), and an empty
   * transcript never counts as settled before the deadline.
   */
  private async waitForTranscriptToSettle(): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < this.cfg.consentSettleMaxMs) {
      const lastActivity = Math.max(this.lastUserSpeechAt, this.lastUserVoiceAt);
      if (this.ex.userText.trim() && Date.now() - lastActivity >= this.cfg.consentSettleMs) return;
      await sleep(50);
    }
  }

  private async runTools(calls: FunctionCall[]): Promise<void> {
    const askedBy = this.session;
    const labels = calls.map((fc) => `${fc.name}(${JSON.stringify(fc.args ?? {}).slice(0, 60)})`);
    const responses: FunctionResponse[] = [];
    for (let i = 0; i < calls.length; i++) {
      const fc = calls[i];
      const name = fc.name || 'unknown';
      const callId = fc.id || `live_${Date.now()}_${i}`;
      let output: Record<string, unknown>;
      if (this.dropOutput || this.cancelledIds.has(callId)) {
        output = { ok: false, status: 'cancelled_before_start', llm_instruction: 'Not executed: the user interrupted.' };
      } else {
        this.plannedCalls = labels.slice(i + 1);
        if (CONSENT_TOOLS.has(name) && this.ex.origin === 'audio') await this.waitForTranscriptToSettle();
        const result = await this.deps.executeTool(callId, name, (fc.args as Record<string, unknown>) ?? {});
        output = toModelPayload(result);
      }
      responses.push({ id: fc.id, name, response: { output } });
    }
    this.plannedCalls = [];
    if (!this.ready || !this.session || this.session !== askedBy) {
      // The socket that requested these calls is gone; its call ids mean nothing to a new one.
      this.log.warn('Dropping tool responses for a closed Live session', { calls: labels });
      return;
    }
    this.ex.toolResponses += responses.length;
    this.ex.awaitingFollowUp = true;
    this.session.sendToolResponse({ functionResponses: responses });
  }

  // ------------------------------------------------------------------------------------------

  private nextTurnEnd(timeoutMs = 90_000): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
      this.turnWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  private releaseTurnWaiters(): void {
    const waiters = this.turnWaiters;
    this.turnWaiters = [];
    for (const w of waiters) w();
  }

  /** Records the shape of every server message (not audio bytes) for failure diagnosis. */
  private traceServerMessage(msg: LiveServerMessage): void {
    if (!this.cb.onLiveEvent) return;
    const sc = msg.serverContent;
    const events: string[] = [];
    if (msg.setupComplete) events.push('setupComplete');
    if (sc?.inputTranscription?.text) events.push('inputTranscription');
    if (sc?.outputTranscription?.text) events.push('outputTranscription');
    if (sc?.modelTurn?.parts?.some((p) => p.inlineData)) events.push('audio');
    if (sc?.interrupted) events.push('interrupted');
    if (sc?.generationComplete) events.push('generationComplete');
    if (sc?.turnComplete) events.push('turnComplete');
    if (msg.toolCall) events.push(`toolCall:${msg.toolCall.functionCalls?.map((f) => f.name).join(',')}`);
    if (msg.toolCallCancellation) events.push('toolCallCancellation');
    if (msg.goAway) events.push('goAway');
    if (msg.usageMetadata) events.push('usage');
    // Audio chunks are frequent; only their first occurrence per exchange is interesting.
    if (events.length === 1 && (events[0] === 'audio' || events[0] === 'outputTranscription') && this.ex.hadOutput) return;
    if (events.length) this.cb.onLiveEvent(events.join('+'), { origin: this.ex.origin, committed: this.ex.committed });
  }

  /** Diagnostics. */
  get uptimeMs(): number {
    return this.connectedAt ? Date.now() - this.connectedAt : 0;
  }
}
