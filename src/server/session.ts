import crypto from 'node:crypto';
import type { WebSocket } from 'ws';
import { EspoBrowserDriver } from '../browser/espo.js';
import { ScreencastBridge } from '../browser/screencast.js';
import { envConfig } from '../common/config.js';
import { createLogger } from '../common/logger.js';
import { ActionQueue } from '../core/actions.js';
import {
  BINARY_FRAME,
  type ClientEvent,
  type ServerEvent,
  type TtsProvider,
  type VoiceMode,
} from '../core/events.js';
import { invalidateConfirmation, StuckDetector } from '../core/guard.js';
import { buildInterruptContextNote } from '../core/prompt.js';
import { createInitialSessionState, type SessionState, type TraceEntry } from '../core/state.js';
import { ToolRouter } from '../core/tools.js';
import type { VoiceEngine } from '../voice/engine.js';
import { HybridVoiceEngine } from '../voice/hybrid.js';
import { GeminiLiveEngine } from '../voice/live.js';

const logger = createLogger('DemoSession');

export class DemoSession {
  readonly id = crypto.randomUUID().slice(0, 8);
  private seq = 1;
  private readonly state: SessionState;
  private readonly queue = new ActionQueue();
  private readonly stuck = new StuckDetector(3, 12, 4);
  private readonly browser = new EspoBrowserDriver();
  private screencast: ScreencastBridge | null = null;
  private readonly toolRouter: ToolRouter;
  private engine!: VoiceEngine;
  private mode: VoiceMode = envConfig.DEFAULT_VOICE_MODE === 'text' ? 'text' : 'hybrid';
  private ttsProvider: TtsProvider = 'gemini';
  private transcriptLog: Array<{ role: 'user' | 'agent'; text: string }> = [];
  private manualCheckTimer: NodeJS.Timeout | null = null;
  private interruptChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly ws: WebSocket) {
    this.state = createInitialSessionState(this.id, envConfig.ESPO_URL);
    this.toolRouter = new ToolRouter(this.browser, this.state, this.queue, this.stuck, {
      onStateChange: (s, label) => {
        this.sendJson({
          type: 'state.changed',
          phase: s.phase,
          epoch: s.epoch,
          confirmedHash: s.confirmedHash,
          statusLabel: label,
        });
      },
      onDomSnapshot: (snapshot) => {
        this.sendJson({ type: 'dom.snapshot', snapshot });
      },
      onToolEvent: (ev) => {
        this.sendJson({ type: 'tool.event', ...ev });
        if (ev.status !== 'running') {
          this.pushTrace({
            kind: ev.status === 'blocked' ? 'guard' : 'tool',
            name: ev.tool,
            detail: ev.note || ev.status,
            latencyMs: ev.latencyMs,
            ok: ev.status === 'ok',
          });
        }
      },
    });
  }

  private sendJson(payload: Omit<ServerEvent, 'run_id' | 'seq' | 'ts'> | Record<string, unknown>): void {
    if (this.closed || this.ws.readyState !== 1) return;
    const msg = {
      ...payload,
      run_id: this.id,
      seq: this.seq++,
      ts: new Date().toISOString(),
    };
    this.ws.send(JSON.stringify(msg));
  }

  private sendBinary(tag: number, data: Buffer, epoch?: number): void {
    if (this.closed || this.ws.readyState !== 1) return;
    if (epoch !== undefined) {
      const packet = Buffer.allocUnsafe(5 + data.length);
      packet[0] = tag;
      packet.writeUInt32BE(epoch >>> 0, 1);
      data.copy(packet, 5);
      this.ws.send(packet);
    } else {
      const packet = Buffer.allocUnsafe(1 + data.length);
      packet[0] = tag;
      data.copy(packet, 1);
      this.ws.send(packet);
    }
  }

  private pushTrace(partial: Omit<TraceEntry, 'seq' | 'ts'>): void {
    const entry: TraceEntry = {
      seq: this.seq,
      ts: new Date().toISOString(),
      ...partial,
    };
    this.state.traces.push(entry);
    if (this.state.traces.length > 60) {
      this.state.traces.shift();
    }
    this.sendJson({ type: 'trace.entry', entry });
  }

  async init(): Promise<void> {
    this.sendJson({
      type: 'state.changed',
      phase: this.state.phase,
      epoch: this.state.epoch,
      confirmedHash: null,
      statusLabel: 'Launching EspoCRM Browser...',
    });

    const page = await this.browser.launch();
    this.screencast = new ScreencastBridge(
      page,
      (jpegPacket) => {
        if (!this.closed && this.ws.readyState === 1) {
          this.ws.send(jpegPacket);
        }
      },
      () => this.ws.bufferedAmount > 512_000
    );
    await this.screencast.start();

    const snap = await this.browser.readScreenSnapshot();
    this.state.domSnapshot = snap;
    this.sendJson({ type: 'dom.snapshot', snapshot: snap });

    await this.startVoiceEngine(this.mode);

    this.sendJson({
      type: 'session.ready',
      mode: this.mode,
      tts: this.ttsProvider,
      espoUrl: envConfig.ESPO_URL,
      liveSupported: Boolean(process.env.LIVE_ENABLED === 'true'),
    });
    this.sendJson({
      type: 'state.changed',
      phase: this.state.phase,
      epoch: this.state.epoch,
      confirmedHash: null,
      statusLabel: 'Ready - Speak or type to start',
    });

    const greeting =
      'Hi! I am Cedric, your EspoCRM walkthrough assistant. Ask me to guide you through creating a contact, or give me the contact details directly.';
    this.transcriptLog.push({ role: 'agent', text: greeting });
    this.state.agentSpokenSoFar = greeting;
    this.sendJson({
      type: 'transcript',
      role: 'agent',
      text: greeting,
      final: true,
      epoch: this.state.epoch,
    });
    if (this.ttsProvider === 'gemini' && this.engine.synthesizeGreeting) {
      this.engine.synthesizeGreeting(greeting, this.state.epoch).catch(() => {});
    } else if (this.ttsProvider === 'browser') {
      this.sendJson({
        type: 'voice.speak',
        text: greeting,
        epoch: this.state.epoch,
        useBrowserTts: true,
      });
    }
  }

  private createEngineCallbacks() {
    return {
      onUserText: (text: string, final: boolean) => {
        if (final) {
          this.stuck.resetTurn();
          this.state.userTurnSeq += 1;
          this.state.lastUserTranscript = text;
          this.transcriptLog.push({ role: 'user', text });
          this.pushTrace({ kind: 'user', name: 'user', detail: text, ok: true });
        }
        this.sendJson({
          type: 'transcript',
          role: 'user',
          text,
          final,
          epoch: this.state.epoch,
        });
      },
      onAgentChunk: (delta: string, epoch: number) => {
        if (epoch !== this.state.epoch) return;
        this.state.agentSpokenSoFar += delta;
        this.sendJson({
          type: 'transcript',
          role: 'agent',
          text: delta,
          final: false,
          epoch,
        });
      },
      onAgentText: (text: string, epoch: number, speakViaBrowser: boolean) => {
        if (epoch !== this.state.epoch) return;
        this.state.agentSpokenSoFar = text;
        this.transcriptLog.push({ role: 'agent', text });
        this.pushTrace({ kind: 'agent', name: 'cedric', detail: text, ok: true });
        this.sendJson({
          type: 'transcript',
          role: 'agent',
          text,
          final: true,
          epoch,
        });
        if (speakViaBrowser) {
          this.sendJson({
            type: 'voice.speak',
            text,
            epoch,
            useBrowserTts: true,
          });
        }
      },
      onSpeakFallback: (text: string, epoch: number) => {
        if (epoch !== this.state.epoch) return;
        this.sendJson({
          type: 'voice.speak',
          text,
          epoch,
          useBrowserTts: true,
        });
      },
      onAudio24k: (pcmBuffer: Buffer, epoch: number) => {
        if (epoch !== this.state.epoch) return;
        this.sendBinary(BINARY_FRAME.PCM_24K_OUT, pcmBuffer);
      },
      onWavAudio: (wavBuffer: Buffer, epoch: number) => {
        if (epoch !== this.state.epoch) return;
        this.sendBinary(BINARY_FRAME.WAV_TTS_OUT, wavBuffer, epoch);
      },
      onInterrupted: (spokenSoFar: string) => {
        this.handleInterruptionSerialized(spokenSoFar, 'live_vad').catch((err) => {
          logger.error('Live interrupt handler error', { error: (err as Error).message });
        });
      },
      onTurnEnd: (epoch: number) => {
        if (epoch !== this.state.epoch) return;
        this.sendJson({
          type: 'state.changed',
          phase: this.state.phase,
          epoch: this.state.epoch,
          confirmedHash: this.state.confirmedHash,
          statusLabel:
            this.state.phase === 'AWAIT_CONFIRM'
              ? 'Waiting Confirmation'
              : this.state.phase === 'VERIFIED'
              ? 'Contact Saved'
              : 'Listening',
        });
      },
      onFatal: (reason: string) => {
        logger.warn('VoiceEngine fatal error; degrading to Hybrid mode', { reason });
        if (this.mode === 'live') {
          this.switchMode(
            'hybrid',
            this.ttsProvider,
            `Live API unavailable (${reason}); switched to Hybrid Voice`
          );
        } else {
          this.sendJson({ type: 'error', code: 'VOICE_FATAL', message: reason });
        }
      },
    };
  }

  private async startVoiceEngine(mode: VoiceMode): Promise<void> {
    if (this.engine) {
      await this.engine.stop();
    }

    const cb = this.createEngineCallbacks();
    if (mode === 'live') {
      const live = new GeminiLiveEngine(
        (id, name, args) => this.toolRouter.execute(id, name, args),
        cb
      );
      try {
        await live.start();
        this.engine = live;
        this.mode = 'live';
        return;
      } catch (err) {
        logger.warn('Gemini Live connect failed; falling back to HybridVoiceEngine', {
          error: (err as Error).message,
        });
        this.mode = 'hybrid';
      }
    }

    const hybrid = new HybridVoiceEngine(
      this.mode === 'text' ? 'text' : 'hybrid',
      this.ttsProvider,
      () => this.state,
      (id, name, args) => this.toolRouter.execute(id, name, args),
      cb
    );
    hybrid.seedTranscript(this.transcriptLog);
    await hybrid.start();
    this.engine = hybrid;
  }

  private async switchMode(mode?: VoiceMode, tts?: TtsProvider, reason?: string): Promise<void> {
    if (tts) {
      this.ttsProvider = tts;
      this.engine?.setTtsProvider(tts);
    }
    if (mode && mode !== this.mode) {
      this.mode = mode;
      await this.startVoiceEngine(mode);
    }
    this.sendJson({
      type: 'mode.changed',
      mode: this.mode,
      tts: this.ttsProvider,
      reason,
    });
  }

  private handleInterruptionSerialized(spokenSoFar?: string, source = 'client'): Promise<void> {
    this.interruptChain = this.interruptChain
      .then(() => this.handleInterruption(spokenSoFar, source))
      .catch((err) => {
        logger.error('Interrupt chain failure recovered', { error: (err as Error).message });
      });
    return this.interruptChain;
  }

  private async handleInterruption(spokenSoFar?: string, source = 'client'): Promise<void> {
    const droppedActions = this.queue.interrupt();
    const newEpoch = this.queue.getEpoch();
    this.state.epoch = newEpoch;
    this.state.droppedActions = droppedActions;
    invalidateConfirmation(this.state, 'INTERRUPTED');
    this.engine?.cancelOutput(newEpoch);

    const heard = spokenSoFar?.trim() || this.state.agentSpokenSoFar;
    this.sendJson({
      type: 'voice.interrupted',
      epoch: newEpoch,
      droppedActions,
      spokenSoFar: heard,
    });

    this.pushTrace({
      kind: 'interrupt',
      name: `barge_in(${source})`,
      detail: droppedActions.length
        ? `Cancelled queued: ${droppedActions.join(', ')}`
        : 'Interrupted mid-turn',
      ok: true,
    });

    // Wait for any atomic Playwright typing/click currently mid-flight to settle before reading DOM
    await this.queue.whenIdle();
    const freshDom = await this.browser.readScreenSnapshot().catch(() => this.state.domSnapshot);
    this.state.domSnapshot = freshDom;
    this.sendJson({ type: 'dom.snapshot', snapshot: freshDom });

    const note = buildInterruptContextNote({
      state: this.state,
      spokenSoFar: heard,
      droppedActions,
    });
    this.engine?.injectContext(note);

    this.sendJson({
      type: 'state.changed',
      phase: this.state.phase,
      epoch: this.state.epoch,
      confirmedHash: null,
      statusLabel: 'Interrupted - Listening',
    });
  }

  async handleRawMessage(raw: Buffer | string, isBinary: boolean): Promise<void> {
    if (this.closed) return;

    if (isBinary) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
      if (buf.length > 1 && buf[0] === BINARY_FRAME.PCM_16K_IN) {
        this.engine?.sendAudio(buf.subarray(1));
      }
      return;
    }

    let ev: ClientEvent;
    try {
      ev = JSON.parse(raw.toString()) as ClientEvent;
    } catch {
      return;
    }

    switch (ev.type) {
      case 'interrupt': {
        await this.handleInterruptionSerialized(ev.spokenSoFar, ev.reason || 'vad');
        break;
      }

      case 'text': {
        const text = (ev.text || '').trim();
        if (!text) return;
        if (this.queue.isBusy() || this.engine?.isTurnActive()) {
          await this.handleInterruptionSerialized(undefined, 'text_barge_in');
        }
        this.stuck.resetTurn();
        this.state.userTurnSeq += 1;
        this.state.lastUserTranscript = text;
        this.transcriptLog.push({ role: 'user', text });
        this.pushTrace({ kind: 'user', name: 'user', detail: text, ok: true });
        this.sendJson({
          type: 'transcript',
          role: 'user',
          text,
          final: true,
          epoch: this.state.epoch,
        });
        this.sendJson({
          type: 'state.changed',
          phase: this.state.phase,
          epoch: this.state.epoch,
          confirmedHash: this.state.confirmedHash,
          statusLabel: 'Thinking & Acting...',
        });
        await this.engine.sendText(text, this.state.epoch);
        break;
      }

      case 'audio_utterance': {
        const wav = Buffer.from(ev.dataBase64 || '', 'base64');
        if (wav.length < 100) return;
        if (this.queue.isBusy() || this.engine?.isTurnActive()) {
          await this.handleInterruptionSerialized(undefined, 'audio_barge_in');
        }
        this.stuck.resetTurn();
        this.state.userTurnSeq += 1;
        this.sendJson({
          type: 'state.changed',
          phase: this.state.phase,
          epoch: this.state.epoch,
          confirmedHash: this.state.confirmedHash,
          statusLabel: 'Processing Speech...',
        });
        await this.engine.sendAudioUtterance(wav, ev.mimeType || 'audio/wav', this.state.epoch);
        break;
      }

      case 'set_mode': {
        await this.switchMode(ev.mode, ev.tts);
        break;
      }

      case 'reset': {
        await this.handleInterruptionSerialized(undefined, 'reset');
        this.stuck.resetTurn();
        await this.toolRouter.execute(`reset_${this.state.epoch}`, 'reset_workflow', {});
        this.transcriptLog = [];
        break;
      }

      case 'mouse': {
        if (!this.screencast || this.queue.isBusy()) return;
        await this.screencast.dispatchMouse(ev.action, ev.x, ev.y, ev.button);
        if (ev.action === 'click' || ev.action === 'up') {
          this.scheduleManualDomSync();
        }
        break;
      }

      case 'wheel': {
        if (!this.screencast || this.queue.isBusy()) return;
        await this.screencast.dispatchWheel(ev.deltaX, ev.deltaY);
        break;
      }

      case 'key': {
        if (!this.screencast || this.queue.isBusy()) return;
        await this.screencast.dispatchKey(ev.action, ev.key, ev.text);
        if (ev.action === 'up') {
          this.scheduleManualDomSync();
        }
        break;
      }
    }
  }

  private scheduleManualDomSync(): void {
    if (this.manualCheckTimer) clearTimeout(this.manualCheckTimer);
    this.manualCheckTimer = setTimeout(async () => {
      if (this.closed || this.queue.isBusy()) return;
      await this.queue.whenIdle();
      const beforeJson = JSON.stringify(this.state.domSnapshot.fields) + this.state.domSnapshot.route;
      const fresh = await this.browser.readScreenSnapshot().catch(() => null);
      if (!fresh) return;
      const afterJson = JSON.stringify(fresh.fields) + fresh.route;
      if (beforeJson !== afterJson) {
        invalidateConfirmation(this.state);
        this.state.lastMutationTurnSeq = this.state.userTurnSeq;
        this.state.domSnapshot = fresh;
        this.sendJson({ type: 'dom.snapshot', snapshot: fresh });
        this.engine?.injectContext(
          `[USER MANUALLY CHANGED SCREEN] Route=${fresh.route}, Fields=${JSON.stringify(fresh.fields)}`
        );
      }
    }, 350);
  }

  async destroy(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.manualCheckTimer) clearTimeout(this.manualCheckTimer);
    await this.engine?.stop().catch(() => {});
    await this.screencast?.stop().catch(() => {});
    await this.browser.close().catch(() => {});
    logger.info('DemoSession destroyed', { sessionId: this.id });
  }
}
