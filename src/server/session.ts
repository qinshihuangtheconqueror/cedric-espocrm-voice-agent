import crypto from 'node:crypto';
import type { Page } from 'playwright';
import { ScreencastBridge } from '../browser/screencast.js';
import { envConfig } from '../common/config.js';
import { createLogger, type Logger } from '../common/logger.js';
import { metricsRegistry, TurnMetricsTracker, type MetricsRegistry } from '../common/metrics.js';
import { NOOP_TRACE, type TraceSink } from '../common/trace.js';
import { ActionQueue } from '../core/actions.js';
import {
  BINARY_FRAME,
  MAX_MIC_FRAME_BYTES,
  parseClientEvent,
  PCM_HEADER_BYTES,
  WAV_HEADER_BYTES,
  type ClientEvent,
  type ServerEventPayload,
  type TtsProvider,
  type VoiceMode,
} from '../core/events.js';
import { buildReadBackSummary, invalidateConfirmation, StuckDetector } from '../core/guard.js';
import { buildInterruptContextNote } from '../core/prompt.js';
import { computeFormHash, createInitialSessionState, type SessionState, type TraceEntry } from '../core/state.js';
import { ToolRouter, type IBrowserDriver, type ToolEvent } from '../core/tools.js';
import type { ToolCallExecutor, VoiceEngine, VoiceEngineCallbacks } from '../voice/engine.js';
import { HybridVoiceEngine } from '../voice/hybrid.js';
import { LiveVoiceEngine } from '../voice/live.js';

/** Minimal WebSocket surface the session needs (satisfied by `ws`, and by fakes in tests). */
export interface SessionSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
}

export interface SessionBrowserDriver extends IBrowserDriver {
  /** Opens the session's browser page; returns null when there is no real page (tests). */
  launch(): Promise<Page | null>;
  close(): Promise<void>;
  onPageReplaced?(listener: (page: Page) => void): void;
}

export interface EngineFactoryArgs {
  mode: VoiceMode;
  getState: () => SessionState;
  executeTool: ToolCallExecutor;
  callbacks: VoiceEngineCallbacks;
  tts: TtsProvider;
  logger: Logger;
}

/** Where manual mouse / wheel / keyboard input from the canvas is delivered. */
export interface ManualInputSink {
  dispatchMouse(action: 'down' | 'up' | 'click', x: number, y: number, button?: 'left' | 'right'): Promise<void>;
  dispatchWheel(deltaX: number, deltaY: number): Promise<void>;
  dispatchKey(action: 'down' | 'up', key: string, text?: string): Promise<void>;
}

export interface SessionDeps {
  driver: SessionBrowserDriver;
  createEngine?: (args: EngineFactoryArgs) => VoiceEngine;
  /** Creates the per-session trace sink (JSONL + failure screenshots). Defaults to no tracing. */
  createTrace?: (sessionId: string) => TraceSink;
  metrics?: MetricsRegistry;
  idleTimeoutMs?: number;
  initialTts?: TtsProvider;
  initialMode?: VoiceMode;
  greeting?: string | null;
  /** Debounce before re-reading the DOM after manual input on the canvas. */
  manualSyncDelayMs?: number;
  /** Receives manual canvas input when there is no real screencast (tests). */
  inputSink?: ManualInputSink;
}

const WS_OPEN = 1;
const SCREENCAST_BACKPRESSURE_BYTES = 512_000;
const INPUT_BLOCKED_NOTICE_MS = 1500;
const DEFAULT_GREETING =
  "Hi, I'm Cedric, your EspoCRM guide. Ask me to walk you through creating a contact, or just tell me the contact's details.";

/**
 * Did the user hear every value of the read-back AND the save question before cutting in?
 * Compared on alphanumeric tokens, because the agent's speech transcript spells values out
 * ("john at example dot com"); a value that cannot be matched counts as not heard.
 */
export function readBackWasHeard(summary: string, heard: string): boolean {
  if (!/\bsave\b[^.!?]*\?/i.test(heard)) return false;
  const tokens = (s: string) => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const heardTokens = new Set(tokens(heard));
  const values = summary
    .split(';')
    .map((part) => part.slice(part.indexOf(':') + 1))
    .filter((v) => v.trim());
  return values.length > 0 && values.every((v) => tokens(v).every((t) => heardTokens.has(t)));
}

export function defaultEngineFactory(args: EngineFactoryArgs): VoiceEngine {
  return args.mode === 'live' ? new LiveVoiceEngine(args) : new HybridVoiceEngine(args);
}

export class DemoSession {
  readonly id = crypto.randomUUID().slice(0, 8);
  private seq = 1;
  private readonly state: SessionState;
  private readonly queue = new ActionQueue();
  private readonly stuck = new StuckDetector();
  private readonly driver: SessionBrowserDriver;
  private readonly toolRouter: ToolRouter;
  private readonly trace: TraceSink;
  private readonly metrics: TurnMetricsTracker;
  private readonly log: Logger;
  private screencast: ScreencastBridge | null = null;
  private engine: VoiceEngine | null = null;
  private mode: VoiceMode;
  private tts: TtsProvider;
  private transcriptLog: Array<{ role: 'user' | 'agent'; text: string }> = [];
  private manualCheckTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private interruptChain: Promise<void> = Promise.resolve();
  private lastInputBlockedAt = 0;
  private turnLog: Logger;
  private ready = false;
  private closed = false;

  constructor(
    private readonly ws: SessionSocket,
    private readonly deps: SessionDeps
  ) {
    this.log = createLogger('DemoSession', { sessionId: this.id });
    this.turnLog = this.log;
    this.driver = deps.driver;
    this.trace = deps.createTrace?.(this.id) ?? NOOP_TRACE;
    this.metrics = new TurnMetricsTracker(this.id, deps.metrics ?? metricsRegistry);
    this.tts = deps.initialTts ?? envConfig.DEFAULT_TTS;
    this.mode = deps.initialMode ?? envConfig.DEFAULT_VOICE_MODE;
    this.state = createInitialSessionState(this.id, envConfig.ESPO_URL);
    this.toolRouter = new ToolRouter(this.driver, this.state, this.queue, this.stuck, {
      onStateChange: (_s, label) => this.emitState(label),
      onDomSnapshot: (snapshot) => this.sendJson({ type: 'dom.snapshot', snapshot }),
      onToolEvent: (ev) => this.onToolEvent(ev),
    });
  }

  // ------------------------------------------------------------------------------------------
  // Outbound
  // ------------------------------------------------------------------------------------------

  private sendJson(payload: ServerEventPayload): void {
    if (this.closed || this.ws.readyState !== WS_OPEN) return;
    this.ws.send(JSON.stringify({ ...payload, run_id: this.id, seq: this.seq++, ts: new Date().toISOString() }));
  }

  private emitState(statusLabel: string): void {
    this.sendJson({
      type: 'state.changed',
      phase: this.state.phase,
      epoch: this.state.epoch,
      confirmedHash: this.state.confirmedHash,
      awaitingSaveAnswer: Boolean(this.state.saveQuestion),
      statusLabel,
    });
  }

  private pushTrace(partial: Omit<TraceEntry, 'seq' | 'ts'>): void {
    const entry: TraceEntry = { seq: this.seq, ts: new Date().toISOString(), ...partial };
    this.state.traces.push(entry);
    if (this.state.traces.length > 60) this.state.traces.shift();
    this.sendJson({ type: 'trace.entry', entry });
  }

  private onToolEvent(ev: ToolEvent): void {
    this.sendJson({
      type: 'tool.event',
      callId: ev.callId,
      tool: ev.tool,
      args: ev.args,
      status: ev.status,
      latencyMs: ev.latencyMs,
      note: ev.note,
    });
    if (ev.status === 'running') {
      this.metrics.mark('firstModelMs');
      return;
    }

    this.metrics.addTool(ev.latencyMs ?? 0);
    this.pushTrace({
      kind: ev.status === 'blocked' ? 'guard' : 'tool',
      name: ev.tool,
      detail: ev.note || ev.resultStatus || ev.status,
      latencyMs: ev.latencyMs,
      ok: ev.status === 'ok',
    });
    this.trace.write({
      kind: 'tool',
      turnId: this.metrics.active?.turnId,
      callId: ev.callId,
      tool: ev.tool,
      args: ev.args,
      status: ev.status,
      resultStatus: ev.resultStatus,
      latencyMs: ev.latencyMs,
      note: ev.note,
      phase: this.state.phase,
      route: this.state.domSnapshot.route,
      fields: this.state.domSnapshot.fields,
    });

    if (ev.status === 'error') {
      this.turnLog.warn('Tool failed', { tool: ev.tool, callId: ev.callId, resultStatus: ev.resultStatus, note: ev.note });
      void this.captureFailureScreenshot(ev.callId, ev.tool);
    }
  }

  private async captureFailureScreenshot(callId: string, tool: string): Promise<void> {
    const shot = await this.driver.captureScreenshot?.().catch(() => null);
    if (!shot) return;
    const file = this.trace.saveArtifact(`${callId}_${tool}.jpg`, shot);
    if (file) this.trace.write({ kind: 'artifact', callId, tool, screenshot: file });
  }

  // ------------------------------------------------------------------------------------------
  // Lifecycle
  // ------------------------------------------------------------------------------------------

  async init(): Promise<void> {
    this.emitState('Launching EspoCRM browser...');
    this.trace.write({ kind: 'session.start', sessionId: this.id, espoUrl: envConfig.ESPO_URL, mode: this.mode });

    const page = await this.driver.launch();
    if (this.closed) return;
    if (page) await this.attachScreencast(page);
    this.driver.onPageReplaced?.((replacement) => {
      void this.attachScreencast(replacement).catch((err) =>
        this.log.error('Screencast re-attach failed', { error: (err as Error).message })
      );
    });

    const snap = await this.driver.readScreenSnapshot();
    this.state.domSnapshot = snap;
    this.sendJson({ type: 'dom.snapshot', snapshot: snap });

    await this.startEngine(this.mode);
    if (this.closed) return;
    this.ready = true;
    this.armIdleTimer();

    this.sendJson({
      type: 'session.ready',
      tts: this.tts,
      mode: this.mode,
      liveAvailable: Boolean(envConfig.LIVE_MODEL),
      espoUrl: envConfig.ESPO_URL,
    });
    this.emitState('Ready - speak or type to start');

    const greeting = this.deps.greeting === undefined ? DEFAULT_GREETING : this.deps.greeting;
    if (greeting) this.engine?.speakStandalone(greeting, this.state.epoch);
  }

  private async attachScreencast(page: Page): Promise<void> {
    await this.screencast?.stop().catch(() => {});
    this.screencast = new ScreencastBridge(
      page,
      (packet) => {
        if (!this.closed && this.ws.readyState === WS_OPEN) this.ws.send(packet);
      },
      () => this.ws.bufferedAmount > SCREENCAST_BACKPRESSURE_BYTES
    );
    await this.screencast.start();
  }

  async destroy(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.manualCheckTimer) clearTimeout(this.manualCheckTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    await this.engine?.stop().catch(() => {});
    await this.screencast?.stop().catch(() => {});
    await this.driver.close().catch(() => {});
    this.trace.write({ kind: 'session.end', sessionId: this.id });
    await this.trace.close().catch(() => {});
    this.log.info('Session destroyed');
  }

  private armIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const ms = this.deps.idleTimeoutMs ?? envConfig.SESSION_IDLE_TIMEOUT_MS;
    this.idleTimer = setTimeout(() => {
      this.log.info('Closing idle session', { idleMs: ms });
      this.sendJson({
        type: 'error',
        code: 'IDLE_TIMEOUT',
        message: 'Session closed after inactivity to free the demo browser. Click Reset to start again.',
      });
      this.ws.close(4000, 'idle timeout');
    }, ms);
    this.idleTimer.unref?.();
  }

  // ------------------------------------------------------------------------------------------
  // Voice engines
  // ------------------------------------------------------------------------------------------

  /** Starts the requested engine; a realtime engine that cannot connect falls back to turn-based. */
  private async startEngine(mode: VoiceMode, reason?: string): Promise<void> {
    const previous = this.engine;
    this.engine = null;
    await previous?.stop().catch(() => {});

    const factory = this.deps.createEngine ?? defaultEngineFactory;
    const create = (m: VoiceMode) =>
      factory({
        mode: m,
        getState: () => this.state,
        executeTool: (id, name, toolArgs) => this.toolRouter.execute(id, name, toolArgs),
        callbacks: this.engineCallbacks(),
        tts: this.tts,
        logger: this.log.child({ engine: m }),
      });

    let engine = create(mode);
    try {
      await engine.start?.();
      this.mode = mode;
    } catch (err) {
      if (mode !== 'live') throw err;
      const why = `Realtime voice unavailable (${(err as Error).message}); using turn-based voice.`;
      this.log.warn(why);
      this.trace.write({ kind: 'mode.fallback', reason: (err as Error).message });
      engine = create('hybrid');
      await engine.start?.();
      this.mode = 'hybrid';
      reason = why;
    }
    this.engine = engine;
    if (this.transcriptLog.length) engine.seedTranscript(this.transcriptLog);
    if (this.ready || previous) this.sendJson({ type: 'mode.changed', mode: this.mode, reason });
  }

  private recordUserText(text: string, replaceLast = false): void {
    if (!replaceLast) {
      this.transcriptLog.push({ role: 'user', text });
      this.pushTrace({ kind: 'user', name: 'user', detail: text, ok: true });
    } else if (this.transcriptLog.at(-1)?.role === 'user') {
      this.transcriptLog[this.transcriptLog.length - 1].text = text;
    }
    this.trace.write({ kind: 'user', turnId: this.metrics.active?.turnId, text, replaceLast });
    this.sendJson({ type: 'transcript', role: 'user', text, final: true, epoch: this.state.epoch, replaceLast });
  }

  private engineCallbacks(): VoiceEngineCallbacks {
    let userTurnHasText = false;
    return {
      onUserTurnStart: ({ kind, transcript, overheard }, epoch) => {
        // The single place where a user turn begins: ordered before any tool of that turn, so the
        // save gate always judges the words of the turn it is acting in.
        this.stuck.resetTurn();
        this.state.userTurnSeq += 1;
        this.state.lastUserTranscript = transcript ?? '';
        const turnId = `${this.id}-t${this.state.userTurnSeq}`;
        this.turnLog = this.log.child({ turnId });
        this.metrics.start(turnId, kind, epoch);
        this.trace.write({ kind: 'turn.start', turnId, input: kind, epoch, phase: this.state.phase, mode: this.mode });
        userTurnHasText = Boolean(transcript || overheard);
        if (overheard) this.trace.write({ kind: 'overheard', turnId, text: overheard });
        const shown = [overheard, transcript].filter(Boolean).join(' ');
        if (shown) this.recordUserText(shown);
        this.emitState(kind === 'audio' && !transcript ? 'Processing speech...' : 'Thinking...');
      },
      onUserTranscript: (text) => {
        // Only the words of this turn: overheard speech never reaches the consent check.
        this.state.lastUserTranscript = text;
        this.metrics.mark('sttMs');
        this.recordUserText(text, userTurnHasText);
        userTurnHasText = true;
      },
      onUserPartial: (text) => {
        this.sendJson({ type: 'transcript', role: 'user', text, final: false, epoch: this.state.epoch });
      },
      onAgentText: (text, epoch) => {
        if (epoch !== this.state.epoch) return;
        this.metrics.mark('firstAgentTextMs');
        this.state.agentSpokenSoFar = text;
        this.transcriptLog.push({ role: 'agent', text });
        this.pushTrace({ kind: 'agent', name: 'cedric', detail: text, ok: true });
        this.trace.write({ kind: 'agent', turnId: this.metrics.active?.turnId, text });
        this.sendJson({ type: 'transcript', role: 'agent', text, final: true, epoch });
        this.refreshSaveQuestionIfSpoken(text);
      },
      onAgentPartial: (delta, epoch) => {
        if (epoch !== this.state.epoch) return;
        this.metrics.mark('firstAgentTextMs');
        this.sendJson({ type: 'transcript', role: 'agent', text: delta, final: false, epoch });
      },
      onWavClip: (text, wav, epoch, clipId) => {
        if (epoch !== this.state.epoch || this.closed || this.ws.readyState !== WS_OPEN) return;
        this.sendJson({ type: 'voice.clip', text, epoch, clipId });
        const packet = Buffer.allocUnsafe(WAV_HEADER_BYTES + wav.length);
        packet[0] = BINARY_FRAME.WAV_TTS_OUT;
        packet.writeUInt32BE(epoch >>> 0, 1);
        packet.writeUInt32BE(clipId >>> 0, 5);
        wav.copy(packet, WAV_HEADER_BYTES);
        this.ws.send(packet);
        this.metrics.mark('firstAudioSentMs');
      },
      onAudioChunk: (pcm, epoch) => {
        if (epoch !== this.state.epoch || this.closed || this.ws.readyState !== WS_OPEN) return;
        const packet = Buffer.allocUnsafe(PCM_HEADER_BYTES + pcm.length);
        packet[0] = BINARY_FRAME.PCM_24K_OUT;
        packet.writeUInt32BE(epoch >>> 0, 1);
        pcm.copy(packet, PCM_HEADER_BYTES);
        this.ws.send(packet);
        this.metrics.mark('firstModelMs');
        this.metrics.mark('firstAudioSentMs');
      },
      onBrowserSpeak: (text, epoch, clipId) => {
        if (epoch !== this.state.epoch) return;
        this.sendJson({ type: 'voice.speak', text, epoch, clipId });
        this.metrics.mark('firstAudioSentMs');
      },
      onModelCall: (info) => {
        if (info.kind === 'chat') {
          this.metrics.addModelCall(info.promptTokens, info.outputTokens);
          if (info.ok) this.metrics.mark('firstModelMs');
        }
        const { kind: callKind, ...rest } = info;
        this.trace.write({ kind: 'model', callKind, turnId: this.metrics.active?.turnId, ...rest });
        if (!info.ok) {
          this.turnLog.warn('Model call failed', { ...info });
          this.pushTrace({ kind: 'model', name: `${info.kind}:${info.model}`, detail: info.error || 'failed', latencyMs: info.latencyMs, ok: false });
        }
      },
      onServerInterrupted: (heard, opts) => {
        // Synchronous: the epoch bump and gate invalidation must land before the next Live message
        // (the barge-in turn's own tool calls) is processed.
        void this.handleInterruptionSerialized(heard, opts?.answerFinished ? 'live_vad_after_answer' : 'live_vad');
      },
      onToolCallsCancelled: (ids) => {
        this.queue.cancelCallIds(ids);
        this.trace.write({ kind: 'tool.cancelled_by_model', ids });
      },
      onPolicyViolation: (code, detail) => {
        this.turnLog.warn('Agent speech violated a policy; correcting', { code });
        this.pushTrace({ kind: 'guard', name: code, detail, ok: false });
        this.trace.write({ kind: 'policy_violation', code, detail });
      },
      onLiveEvent: (event, detail) => {
        this.trace.write({ kind: 'live.event', event, ...detail });
      },
      onFatal: (reason) => {
        this.log.error('Voice engine failed', { reason });
        if (this.mode === 'live' && !this.closed) {
          void this.startEngine('hybrid', `${reason}; switched to turn-based voice.`).catch((err) =>
            this.sendJson({ type: 'error', code: 'VOICE_FATAL', message: (err as Error).message })
          );
        } else {
          this.sendJson({ type: 'error', code: 'VOICE_FATAL', message: reason });
        }
      },
      onTurnEnd: (epoch) => {
        if (epoch !== this.state.epoch) return;
        this.metrics.mark('endMs');
        const turn = this.metrics.active;
        if (turn) {
          this.sendJson({
            type: 'turn.metrics',
            turnId: turn.turnId,
            stages: turn.stages as Record<string, number>,
            toolCalls: turn.toolCalls,
            modelCalls: turn.modelCalls,
          });
          this.trace.write({ kind: 'turn.end', ...turn });
        }
        this.emitState(
          this.state.phase === 'VERIFIED'
            ? 'Contact Saved'
            : this.state.saveQuestion
              ? 'Waiting for your answer'
              : 'Listening'
        );
      },
    };
  }

  /**
   * The gate binds consent to "the user heard the read-back and the question in the turn right
   * before". If the agent speaks the full read-back (every value) plus the question again in a later
   * turn — common after a barge-in — that IS the question the user is now answering, so it is
   * re-dated to this turn. Only while the values on screen are still the ones that were read back.
   */
  private refreshSaveQuestionIfSpoken(agentText: string): void {
    // The read-back is rebuilt from the screen, not taken from the model: the question counts only
    // if what the agent actually said contains every value currently on the form.
    const dom = this.state.domSnapshot;
    if (dom.route !== 'contact_create' || !dom.fields.lastName.trim()) return;
    const summary = buildReadBackSummary(dom);
    if (!readBackWasHeard(summary, agentText)) return;
    const hash = computeFormHash(dom.fields);
    const q = this.state.saveQuestion;
    if (q && q.turnSeq === this.state.userTurnSeq && q.hash === hash) return;
    this.state.saveQuestion = { turnSeq: this.state.userTurnSeq, hash, summary };
    this.trace.write({ kind: 'guard', event: q ? 'save_question_reasked' : 'save_question_spoken', turnSeq: this.state.userTurnSeq });
  }

  // ------------------------------------------------------------------------------------------
  // Interruptions
  // ------------------------------------------------------------------------------------------

  /**
   * The state-changing half of an interruption runs synchronously at the moment it is reported
   * (epoch bump, cancelled actions, gate invalidation), so nothing that arrives afterwards — such
   * as the barge-in turn's own tool calls — can be cancelled or overwritten by it. Only the
   * re-reading of the screen and the context note are serialized and async.
   */
  private handleInterruptionSerialized(spokenSoFar?: string, source = 'client'): Promise<void> {
    const ctx = this.beginInterruption(spokenSoFar, source);
    this.interruptChain = this.interruptChain
      .then(() => this.finishInterruption(ctx))
      .catch((err) => this.log.error('Interrupt handling failed', { error: (err as Error).message }));
    return this.interruptChain;
  }

  private beginInterruption(
    spokenSoFar: string | undefined,
    source: string
  ): { heard: string; droppedActions: string[]; agentWasWorking: boolean } {
    // Was the agent still working on its turn? If it had finished and only audio playback was
    // cut, the save question it asked remains valid (the values are still hash-bound).
    const agentWasWorking = source === 'live_vad' || Boolean(this.engine?.isTurnActive());

    const droppedQueued = this.queue.interrupt();
    const newEpoch = this.queue.getEpoch();
    this.state.epoch = newEpoch;
    const droppedPlanned = this.engine?.cancelOutput(newEpoch, { serverDetected: source.startsWith('live_vad') }) ?? [];
    const droppedActions = [...droppedQueued, ...droppedPlanned];
    this.state.droppedActions = droppedActions;
    this.metrics.markInterrupted();

    const heard = spokenSoFar?.trim() ?? '';
    const savedQuestion = this.state.saveQuestion;
    invalidateConfirmation(this.state, 'INTERRUPTED');
    // Keep the save question if the agent had finished working, or if what the user heard before
    // cutting in already contained the read-back and the question itself (common in live voice:
    // the user answers "yes" over the last syllables). The values stay hash-bound either way.
    const questionHeard = Boolean(savedQuestion) && readBackWasHeard(savedQuestion!.summary, heard);
    if (savedQuestion && (!agentWasWorking || questionHeard)) this.state.saveQuestion = savedQuestion;

    this.sendJson({ type: 'voice.interrupted', epoch: newEpoch, droppedActions, spokenSoFar: heard });
    this.pushTrace({
      kind: 'interrupt',
      name: `barge_in(${source})`,
      detail: droppedActions.length ? `Cancelled: ${droppedActions.join(', ')}` : 'Interrupted',
      ok: true,
    });
    this.trace.write({
      kind: 'interrupt',
      source,
      epoch: newEpoch,
      droppedActions,
      heard,
      agentWasWorking,
      saveQuestionKept: Boolean(this.state.saveQuestion),
    });
    return { heard, droppedActions, agentWasWorking };
  }

  private async finishInterruption(ctx: { heard: string; droppedActions: string[]; agentWasWorking: boolean }): Promise<void> {
    const { heard, droppedActions, agentWasWorking } = ctx;
    // Let an atomic browser step that was mid-flight finish, then re-read the real screen.
    await this.queue.whenIdle();
    const freshDom = await this.driver.readScreenSnapshot().catch(() => this.state.domSnapshot);
    this.state.domSnapshot = freshDom;
    this.sendJson({ type: 'dom.snapshot', snapshot: freshDom });

    if (agentWasWorking || droppedActions.length > 0) {
      this.engine?.injectContext(buildInterruptContextNote({ state: this.state, spokenSoFar: heard, droppedActions }));
    }
    this.emitState('Interrupted - listening');
  }

  // ------------------------------------------------------------------------------------------
  // Inbound
  // ------------------------------------------------------------------------------------------

  async handleRawMessage(raw: Buffer | string, isBinary: boolean): Promise<void> {
    if (this.closed) return;

    if (isBinary) {
      this.handleBinary(Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
      return;
    }
    this.armIdleTimer();

    const parsed = parseClientEvent(raw.toString());
    if (!parsed.ok) {
      this.log.warn('Rejected client event', { error: parsed.error });
      this.sendJson({ type: 'error', code: 'BAD_EVENT', message: parsed.error });
      return;
    }
    const ev = parsed.event;

    if (!this.ready || !this.engine) {
      if (ev.type !== 'interrupt' && ev.type !== 'playback_started' && ev.type !== 'latency_report') {
        this.sendJson({ type: 'error', code: 'NOT_READY', message: 'The browser session is still starting.' });
      }
      return;
    }

    await this.dispatch(ev, this.engine);
  }

  /** Microphone frames for the realtime engine: [0x03][PCM s16le 16 kHz mono]. */
  private handleBinary(buf: Buffer): void {
    const payloadBytes = buf.length - 1;
    if (buf[0] !== BINARY_FRAME.PCM_16K_IN || payloadBytes <= 0 || payloadBytes % 2 !== 0 || payloadBytes > MAX_MIC_FRAME_BYTES) {
      this.sendJson({ type: 'error', code: 'BAD_EVENT', message: 'Invalid binary frame.' });
      return;
    }
    if (!this.ready || !this.engine?.pushAudio) return;
    this.engine.pushAudio(buf.subarray(1));
  }

  private async dispatch(ev: ClientEvent, engine: VoiceEngine): Promise<void> {
    switch (ev.type) {
      case 'interrupt':
        await this.handleInterruptionSerialized(ev.spokenSoFar, ev.reason || 'client');
        return;

      case 'text':
        await this.submitUserTurn(engine, () => engine.submitText(ev.text, this.state.epoch), 'text');
        return;

      case 'audio_utterance': {
        const wav = Buffer.from(ev.dataBase64, 'base64');
        await this.submitUserTurn(engine, () => engine.submitAudio(wav, ev.mimeType, this.state.epoch), 'audio');
        return;
      }

      case 'audio_stream_end':
        engine.endAudio?.();
        return;

      case 'set_tts':
        this.tts = ev.tts;
        engine.setTtsProvider(ev.tts);
        this.sendJson({ type: 'tts.changed', tts: ev.tts });
        return;

      case 'set_mode':
        if (ev.mode !== this.mode) {
          await this.handleInterruptionSerialized(undefined, 'mode_switch');
          await this.startEngine(ev.mode);
        }
        return;

      case 'reset':
        await this.handleInterruptionSerialized(undefined, 'reset');
        this.stuck.resetTurn();
        await this.toolRouter.execute(`reset_${this.state.epoch}`, 'reset_workflow', {});
        this.transcriptLog = [];
        engine.seedTranscript([]);
        return;

      case 'mouse':
        await this.manualInput(
          (sink) => sink.dispatchMouse(ev.action, ev.x, ev.y, ev.button),
          ev.action === 'click' || ev.action === 'up'
        );
        return;

      case 'wheel':
        await this.manualInput((sink) => sink.dispatchWheel(ev.deltaX, ev.deltaY), false);
        return;

      case 'key':
        await this.manualInput((sink) => sink.dispatchKey(ev.action, ev.key, ev.text), ev.action === 'up');
        return;

      case 'playback_started':
        this.metrics.mark('playbackStartMs', ev.epoch);
        return;

      case 'latency_report':
        this.metrics.record('voiceToVoiceMs', ev.voiceToVoiceMs, ev.epoch);
        this.trace.write({ kind: 'latency_report', voiceToVoiceMs: ev.voiceToVoiceMs, epoch: ev.epoch });
        return;
    }
  }

  private async submitUserTurn(engine: VoiceEngine, submit: () => Promise<void>, kind: string): Promise<void> {
    // Only a live turn needs interrupting; a turn that was already cancelled is just draining its
    // last in-flight browser step, which the new turn will queue behind anyway.
    if (engine.isTurnActive()) {
      await this.handleInterruptionSerialized(undefined, `${kind}_barge_in`);
    } else {
      await this.interruptChain;
    }
    await submit();
  }

  /**
   * Manual canvas input goes through the same single-writer queue as the agent, but only when the
   * agent is not acting; otherwise the user is told their input was paused.
   */
  private async manualInput(dispatch: (sink: ManualInputSink) => Promise<void>, syncAfter: boolean): Promise<void> {
    const sink: ManualInputSink | null = this.screencast ?? this.deps.inputSink ?? null;
    if (!sink) return;
    const res = await this.queue.runIfIdle(() => dispatch(sink)).catch((err) => {
      this.log.warn('Manual input dispatch failed', { error: (err as Error).message });
      return { ran: true as const, value: undefined };
    });
    if (!res.ran) {
      const now = Date.now();
      if (now - this.lastInputBlockedAt > INPUT_BLOCKED_NOTICE_MS) {
        this.lastInputBlockedAt = now;
        this.sendJson({ type: 'input.blocked', reason: 'Cedric is operating the browser right now; your input was not applied.' });
      }
      return;
    }
    if (syncAfter) this.scheduleManualDomSync();
  }

  private scheduleManualDomSync(): void {
    if (this.manualCheckTimer) clearTimeout(this.manualCheckTimer);
    this.manualCheckTimer = setTimeout(async () => {
      if (this.closed || this.queue.isBusy()) return;
      await this.queue.whenIdle();
      const before = JSON.stringify(this.state.domSnapshot.fields) + this.state.domSnapshot.route;
      const fresh = await this.driver.readScreenSnapshot().catch(() => null);
      if (!fresh || this.closed) return;
      if (before === JSON.stringify(fresh.fields) + fresh.route) return;

      invalidateConfirmation(this.state);
      this.state.lastMutationTurnSeq = this.state.userTurnSeq;
      this.state.domSnapshot = fresh;
      this.sendJson({ type: 'dom.snapshot', snapshot: fresh });
      this.trace.write({ kind: 'manual_edit', route: fresh.route, fields: fresh.fields });
      this.engine?.injectContext(
        `[USER CHANGED THE SCREEN DIRECTLY] route=${fresh.route} fields=${JSON.stringify(fresh.fields)}. Any pending save question was cancelled.`
      );
      this.emitState('Screen changed by you');
    }, this.deps.manualSyncDelayMs ?? 350);
  }

  /** Test hooks. */
  getStateForTest(): SessionState {
    return this.state;
  }
  getModeForTest(): VoiceMode {
    return this.mode;
  }
}
