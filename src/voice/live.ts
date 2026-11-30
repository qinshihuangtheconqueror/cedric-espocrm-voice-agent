import { GoogleGenAI, Modality, type LiveServerMessage, type Session } from '@google/genai';
import { envConfig } from '../common/config.js';
import { createLogger } from '../common/logger.js';
import type { TtsProvider, VoiceMode } from '../core/events.js';
import { SYSTEM_PROMPT } from '../core/prompt.js';
import { GEMINI_FUNCTION_DECLARATIONS } from '../core/tools.js';
import type { ToolCallExecutor, VoiceEngine, VoiceEngineCallbacks } from './engine.js';

const logger = createLogger('GeminiLiveEngine');

/**
 * Optional Gemini Live API (bidiGenerateContent) engine for keys that enable Live WebSockets.
 * Automatically emits onFatal if unsupported (404) so DemoSession falls back cleanly to HybridVoiceEngine.
 */
export class GeminiLiveEngine implements VoiceEngine {
  readonly mode: VoiceMode = 'live';
  private readonly ai: GoogleGenAI;
  private session: Session | null = null;
  private currentEpoch = 1;
  private spokenBuffer = '';
  private userBuffer = '';
  private closed = false;
  private setupDone = false;
  private turnActive = false;
  private cancelledIds = new Set<string>();

  constructor(
    private readonly executeTool: ToolCallExecutor,
    private readonly callbacks: VoiceEngineCallbacks
  ) {
    this.ai = new GoogleGenAI({
      apiKey: envConfig.GEMINI_API_KEY,
      httpOptions: { apiVersion: 'v1beta' },
    });
  }

  isTurnActive(): boolean {
    return this.turnActive;
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error('Gemini Live connection timed out'));
        }
      }, 8000);

      this.ai.live
        .connect({
          model: envConfig.LIVE_MODEL,
          config: {
            responseModalities: [Modality.AUDIO],
            systemInstruction: SYSTEM_PROMPT,
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: envConfig.VOICE_NAME },
              },
            },
            inputAudioTranscription: {},
            outputAudioTranscription: {},
            tools: [{ functionDeclarations: GEMINI_FUNCTION_DECLARATIONS }],
          },
          callbacks: {
            onopen: () => {
              logger.info('Gemini Live WS open');
            },
            onmessage: (msg) => {
              if (msg.setupComplete && !settled) {
                settled = true;
                this.setupDone = true;
                clearTimeout(timer);
                resolve();
              }
              this.handleMessage(msg).catch((err) => {
                logger.error('Error handling Live message', { error: (err as Error).message });
              });
            },
            onerror: (err) => {
              const reason = err?.message || 'Live WS error';
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(new Error(reason));
              } else if (!this.closed) {
                this.callbacks.onFatal(reason);
              }
            },
            onclose: (ev) => {
              const reason = `Live closed (${ev.code}): ${ev.reason || 'unsupported'}`;
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                reject(new Error(reason));
              } else if (!this.closed) {
                this.callbacks.onFatal(reason);
              }
            },
          },
        })
        .then((s) => {
          this.session = s;
        })
        .catch((err) => {
          if (!settled) {
            settled = true;
            clearTimeout(timer);
            reject(err);
          }
        });
    });
  }

  private async handleMessage(msg: LiveServerMessage): Promise<void> {
    const sc = msg.serverContent;
    if (sc) {
      if (sc.interrupted) {
        this.turnActive = false;
        const partial = this.spokenBuffer.trim();
        this.spokenBuffer = '';
        this.callbacks.onInterrupted(partial);
      }

      if (sc.inputTranscription?.text) {
        this.userBuffer += sc.inputTranscription.text;
        this.callbacks.onUserText(this.userBuffer, false);
      }

      if (sc.outputTranscription?.text) {
        this.turnActive = true;
        this.spokenBuffer += sc.outputTranscription.text;
        this.callbacks.onAgentChunk(sc.outputTranscription.text, this.currentEpoch);
      }

      if (sc.modelTurn?.parts) {
        this.turnActive = true;
        for (const part of sc.modelTurn.parts) {
          if (part.inlineData?.data) {
            const buf = Buffer.from(part.inlineData.data, 'base64');
            this.callbacks.onAudio24k(buf, this.currentEpoch);
          }
        }
      }

      if (sc.turnComplete) {
        this.turnActive = false;
        if (this.userBuffer.trim()) {
          this.callbacks.onUserText(this.userBuffer.trim(), true);
          this.userBuffer = '';
        }
        if (this.spokenBuffer.trim()) {
          this.callbacks.onAgentText(this.spokenBuffer.trim(), this.currentEpoch, false);
          this.spokenBuffer = '';
        }
        this.callbacks.onTurnEnd(this.currentEpoch);
      }
    }

    if (msg.toolCallCancellation?.ids) {
      for (const id of msg.toolCallCancellation.ids) {
        this.cancelledIds.add(id);
      }
    }

    if (msg.toolCall?.functionCalls?.length && this.session) {
      const responses = [];
      for (let i = 0; i < msg.toolCall.functionCalls.length; i++) {
        const fc = msg.toolCall.functionCalls[i];
        const callId = fc.id || `live_${this.currentEpoch}_${i}`;
        const name = fc.name || 'unknown';
        const args = (fc.args as Record<string, unknown>) || {};
        const output = this.cancelledIds.has(callId)
          ? { ok: false, status: 'cancelled_before_start' }
          : await this.executeTool(callId, name, args);

        responses.push({
          id: fc.id,
          name,
          response: { output },
        });
      }
      await this.session.sendToolResponse({ functionResponses: responses });
    }
  }

  sendAudio(pcm16k: Buffer): void {
    if (!this.session || !this.setupDone || this.closed) return;
    this.session.sendRealtimeInput({
      audio: {
        data: pcm16k.toString('base64'),
        mimeType: 'audio/pcm;rate=16000',
      },
    });
  }

  async sendAudioUtterance(_wavBuffer: Buffer, _mimeType: string, _epoch: number): Promise<void> {
    // Live mode uses continuous sendAudio stream
  }

  async sendText(text: string, epoch: number): Promise<void> {
    this.currentEpoch = epoch;
    this.turnActive = true;
    if (!this.session || !this.setupDone) return;
    this.session.sendClientContent({
      turns: [{ role: 'user', parts: [{ text }] }],
      turnComplete: true,
    });
  }

  injectContext(note: string): void {
    if (!this.session || !this.setupDone || !note.trim()) return;
    this.session.sendClientContent({
      turns: [{ role: 'user', parts: [{ text: note }] }],
      turnComplete: false,
    });
  }

  cancelOutput(newEpoch: number): void {
    this.currentEpoch = newEpoch;
    this.turnActive = false;
    this.spokenBuffer = '';
  }

  setTtsProvider(_tts: TtsProvider): void {
    // Native audio in Live mode
  }

  async stop(): Promise<void> {
    this.closed = true;
    try {
      this.session?.close();
    } catch {}
    this.session = null;
  }
}
