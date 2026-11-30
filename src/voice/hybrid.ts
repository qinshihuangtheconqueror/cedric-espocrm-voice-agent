import {
  FunctionCallingConfigMode,
  GoogleGenAI,
  Modality,
  type Content,
  type Part,
} from '@google/genai';
import { envConfig } from '../common/config.js';
import { createLogger } from '../common/logger.js';
import type { TtsProvider, VoiceMode } from '../core/events.js';
import { SYSTEM_PROMPT } from '../core/prompt.js';
import type { SessionState } from '../core/state.js';
import { GEMINI_FUNCTION_DECLARATIONS } from '../core/tools.js';
import type { ToolCallExecutor, VoiceEngine, VoiceEngineCallbacks } from './engine.js';

const logger = createLogger('HybridVoiceEngine');

function wrapPcm24kAsWav(pcmBytes: Buffer, sampleRate = 24000): Buffer {
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcmBytes.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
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

export function sanitizePrematureSaveClaim(text: string, phase: string): string {
  if (phase === 'VERIFIED') return text;
  const mentionsSaved = /\b(saved|created|added)\b/i.test(text);
  const hasNegation = /\b(not|haven'?t|hasn'?t|yet|before saving|without saving|would you like|shall i)\b/i.test(
    text
  );
  if (mentionsSaved && !hasNegation) {
    logger.warn('Blocked premature save claim in output text', { phase, original: text });
    return 'I updated the form on screen, but have not clicked Save yet. Could you confirm if you want me to save it?';
  }
  return text;
}

export function trimHistorySafely(history: Content[], maxItems = 24): Content[] {
  if (history.length <= maxItems) return history;
  let startIdx = history.length - maxItems;
  while (startIdx < history.length) {
    const item = history[startIdx];
    const hasFuncResp = Boolean(item.parts?.some((p) => 'functionResponse' in p && p.functionResponse));
    if (item.role === 'user' && !hasFuncResp) {
      return history.slice(startIdx);
    }
    startIdx += 1;
  }
  return [];
}

function isRetryableError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /\b(429|500|502|503|504|UNAVAILABLE|RESOURCE_EXHAUSTED|DEADLINE_EXCEEDED|timeout|aborted)\b/i.test(
    msg
  );
}

export class HybridVoiceEngine implements VoiceEngine {
  readonly mode: VoiceMode;
  private readonly ai: GoogleGenAI;
  private history: Content[] = [];
  private pendingContextNotes: string[] = [];
  private activeAbort: AbortController | null = null;
  private currentEpoch = 1;
  private activeTurns = 0;
  private ttsProvider: TtsProvider;
  private turnQueue: Promise<void> = Promise.resolve();
  private preferredModel: string = envConfig.TEXT_MODEL;

  constructor(
    mode: 'hybrid' | 'text',
    ttsProvider: TtsProvider,
    private readonly getState: () => SessionState,
    private readonly executeTool: ToolCallExecutor,
    private readonly callbacks: VoiceEngineCallbacks
  ) {
    this.mode = mode;
    this.ttsProvider = ttsProvider;
    this.ai = new GoogleGenAI({
      apiKey: envConfig.GEMINI_API_KEY,
      httpOptions: { apiVersion: 'v1beta' },
    });
  }

  async start(): Promise<void> {
    logger.info('HybridVoiceEngine ready', {
      mode: this.mode,
      tts: this.ttsProvider,
      models: [envConfig.TEXT_MODEL, ...envConfig.FALLBACK_MODELS],
    });
  }

  isTurnActive(): boolean {
    return this.activeTurns > 0;
  }

  setTtsProvider(tts: TtsProvider): void {
    this.ttsProvider = tts;
  }

  seedTranscript(items: Array<{ role: 'user' | 'agent'; text: string }>): void {
    const clean = items.slice(-12);
    const seeded: Content[] = [];
    if (clean.length > 0 && clean[0].role === 'agent') {
      seeded.push({ role: 'user', parts: [{ text: '[Session started]' }] });
    }
    for (const item of clean) {
      seeded.push({
        role: item.role === 'user' ? 'user' : 'model',
        parts: [{ text: item.text }],
      });
    }
    this.history = trimHistorySafely(seeded);
  }

  sendAudio(_pcm16k: Buffer): void {
    // Raw 16k PCM continuous stream unused in hybrid mode; client sends VAD-segmented WAV utterances
  }

  injectContext(note: string): void {
    if (!note.trim()) return;
    this.pendingContextNotes.push(note.trim());
    if (this.pendingContextNotes.length > 4) {
      this.pendingContextNotes.shift();
    }
  }

  cancelOutput(newEpoch: number): void {
    this.currentEpoch = newEpoch;
    if (this.activeAbort) {
      this.activeAbort.abort();
      this.activeAbort = null;
    }
  }

  async synthesizeGreeting(text: string, epoch: number): Promise<void> {
    if (this.mode !== 'hybrid' || this.ttsProvider !== 'gemini') return;
    try {
      const wav = await this.synthesizeGeminiTts(text, AbortSignal.timeout(7000));
      if (wav && epoch === this.currentEpoch) {
        this.callbacks.onWavAudio(wav, epoch);
      } else if (epoch === this.currentEpoch) {
        this.callbacks.onSpeakFallback(text, epoch);
      }
    } catch {
      if (epoch === this.currentEpoch) {
        this.callbacks.onSpeakFallback(text, epoch);
      }
    }
  }

  sendText(text: string, epoch: number): Promise<void> {
    this.currentEpoch = epoch;
    this.turnQueue = this.turnQueue
      .then(() => this.processUserParts([{ text }], epoch))
      .catch((err) => {
        logger.error('sendText turnQueue error recovered', { error: (err as Error).message });
      });
    return this.turnQueue;
  }

  sendAudioUtterance(wavBuffer: Buffer, mimeType: string, epoch: number): Promise<void> {
    this.currentEpoch = epoch;
    this.turnQueue = this.turnQueue
      .then(async () => {
        if (epoch !== this.currentEpoch) return;
        const abort = new AbortController();
        this.activeAbort = abort;
        let transcript = '';
        try {
          transcript = await this.transcribeAudio(wavBuffer, mimeType, abort.signal);
        } catch (err) {
          if (abort.signal.aborted) return;
          logger.warn('Audio transcription failed; falling back to direct multimodal input', {
            error: (err as Error).message,
          });
        }

        if (epoch !== this.currentEpoch || abort.signal.aborted) return;

        if (transcript) {
          this.getState().lastUserTranscript = transcript;
          this.callbacks.onUserText(transcript, true);
          await this.processUserParts([{ text: transcript }], epoch);
        } else {
          const audioPart: Part = {
            inlineData: { mimeType, data: wavBuffer.toString('base64') },
          };
          await this.processUserParts(
            [
              audioPart,
              {
                text: 'Listen to the user voice audio and respond concisely in context of the current EspoCRM screen.',
              },
            ],
            epoch
          );
        }
      })
      .catch((err) => {
        logger.error('sendAudioUtterance turnQueue error recovered', {
          error: (err as Error).message,
        });
      });
    return this.turnQueue;
  }

  private async transcribeAudio(
    wavBuffer: Buffer,
    mimeType: string,
    signal: AbortSignal
  ): Promise<string> {
    const res = await this.ai.models.generateContent({
      model: envConfig.FALLBACK_MODELS[0] || this.preferredModel,
      contents: [
        {
          role: 'user',
          parts: [
            { inlineData: { mimeType, data: wavBuffer.toString('base64') } },
            {
              text: 'Transcribe the spoken English or Vietnamese words in this audio verbatim. Return ONLY the transcript text, or an empty string if unintelligible/silence.',
            },
          ],
        },
      ],
      config: {
        abortSignal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        temperature: 0,
      },
    });
    return (res.text || '').trim();
  }

  private async processUserParts(userParts: Part[], epoch: number): Promise<void> {
    if (epoch !== this.currentEpoch) return;

    this.activeTurns += 1;
    const abort = new AbortController();
    this.activeAbort = abort;

    const stateSnapshot = this.getState();
    const dom = stateSnapshot.domSnapshot;
    const contextHeader = [
      `[LIVE SCREEN CONTEXT] Route=${dom.route}, URL=${dom.url}, Phase=${stateSnapshot.phase}, Fields=${JSON.stringify(dom.fields)}`,
      ...this.pendingContextNotes.splice(0),
    ].join('\n');

    const turnParts: Part[] = [{ text: contextHeader }, ...userParts];
    this.history.push({ role: 'user', parts: turnParts });
    this.history = trimHistorySafely(this.history, 24);

    const MAX_TOOL_STEPS = 10;
    let finalReplyText = '';
    const narratedParts: string[] = [];

    try {
      for (let step = 0; step < MAX_TOOL_STEPS; step++) {
        if (abort.signal.aborted || epoch !== this.currentEpoch) {
          return;
        }

        const response = await this.generateWithFallback(abort.signal, true);
        if (abort.signal.aborted || epoch !== this.currentEpoch) {
          return;
        }

        const candidateContent = response.candidates?.[0]?.content;
        const functionCalls = response.functionCalls ?? [];

        if (candidateContent) {
          this.history.push(candidateContent);
        }

        const stepText = stripSpeechFormatting(response.text || '');

        if (functionCalls.length === 0) {
          finalReplyText = stepText;
          break;
        }

        // Voice-Screen Sync: if model emitted a narration sentence before calling tools,
        // emit & speak it immediately BEFORE executing Playwright steps.
        if (stepText && narratedParts.length < 3) {
          const safeNarration = sanitizePrematureSaveClaim(stepText, this.getState().phase);
          narratedParts.push(safeNarration);
          this.emitAndSpeak(safeNarration, epoch, abort.signal).catch(() => {});
        }

        // Execute every tool call strictly sequentially, and ALWAYS append matching functionResponse parts
        const responseParts: Part[] = [];
        for (let i = 0; i < functionCalls.length; i++) {
          const fc = functionCalls[i];
          const callId = fc.id || `call_${epoch}_${step}_${i}`;
          const name = fc.name || 'unknown';
          const args = (fc.args as Record<string, unknown>) || {};

          let output: Record<string, unknown>;
          if (abort.signal.aborted || epoch !== this.currentEpoch) {
            output = {
              ok: false,
              status: 'cancelled_before_start',
              llm_instruction: 'Cancelled because the user interrupted.',
            };
          } else {
            output = await this.executeTool(callId, name, args);
          }

          responseParts.push({
            functionResponse: {
              id: fc.id,
              name,
              response: { output },
            },
          });
        }

        this.history.push({ role: 'user', parts: responseParts });
      }

      // If loop hit step cap while still calling tools, force one final spoken summary without tools
      if (!finalReplyText && !abort.signal.aborted && epoch === this.currentEpoch) {
        const summaryResp = await this.generateWithFallback(abort.signal, false);
        finalReplyText = stripSpeechFormatting(summaryResp.text || '');
      }
    } catch (err) {
      if (abort.signal.aborted || epoch !== this.currentEpoch) {
        return;
      }
      logger.error('HybridVoiceEngine turn failed', { error: (err as Error).message });
      const errMsg = 'I ran into a temporary connection hiccup. Could you repeat that last request?';
      this.callbacks.onAgentText(errMsg, epoch, this.ttsProvider === 'browser');
      this.callbacks.onTurnEnd(epoch);
      return;
    } finally {
      this.activeTurns = Math.max(0, this.activeTurns - 1);
      if (this.activeAbort === abort) {
        this.activeAbort = null;
      }
    }

    if (abort.signal.aborted || epoch !== this.currentEpoch) {
      return;
    }

    if (!finalReplyText) {
      finalReplyText = 'I updated the screen. How would you like to proceed?';
    }

    finalReplyText = sanitizePrematureSaveClaim(finalReplyText, this.getState().phase);
    await this.emitAndSpeak(finalReplyText, epoch, abort.signal);

    if (!abort.signal.aborted && epoch === this.currentEpoch) {
      this.callbacks.onTurnEnd(epoch);
    }
  }

  private async emitAndSpeak(text: string, epoch: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted || epoch !== this.currentEpoch) return;
    const useGeminiTts = this.mode === 'hybrid' && this.ttsProvider === 'gemini';

    // Always emit the transcript bubble ONCE
    this.callbacks.onAgentText(text, epoch, !useGeminiTts && this.ttsProvider === 'browser');
    if (!useGeminiTts) return;

    try {
      const wav = await this.synthesizeGeminiTts(text, signal);
      if (signal.aborted || epoch !== this.currentEpoch) return;
      if (wav) {
        this.callbacks.onWavAudio(wav, epoch);
      } else {
        this.callbacks.onSpeakFallback(text, epoch);
      }
    } catch (err) {
      if (!signal.aborted && epoch === this.currentEpoch) {
        logger.warn('Gemini TTS failed, triggering browser TTS fallback', {
          error: (err as Error).message,
        });
        this.callbacks.onSpeakFallback(text, epoch);
      }
    }
  }

  private async generateWithFallback(signal: AbortSignal, allowTools: boolean) {
    const rawList = [this.preferredModel, envConfig.TEXT_MODEL, ...envConfig.FALLBACK_MODELS];
    const candidates = [...new Set(rawList)];
    let lastError: unknown;

    for (const model of candidates) {
      if (signal.aborted) throw new Error('Aborted');
      try {
        const res = await this.ai.models.generateContent({
          model,
          contents: this.history,
          config: {
            abortSignal: AbortSignal.any([signal, AbortSignal.timeout(14000)]),
            systemInstruction: SYSTEM_PROMPT,
            temperature: 0.25,
            tools: [{ functionDeclarations: GEMINI_FUNCTION_DECLARATIONS }],
            ...(allowTools
              ? {}
              : {
                  toolConfig: {
                    functionCallingConfig: { mode: FunctionCallingConfigMode.NONE },
                  },
                }),
          },
        });
        this.preferredModel = model;
        return res;
      } catch (err) {
        lastError = err;
        if (signal.aborted) throw err;
        if (!isRetryableError(err)) throw err;
        logger.warn(`Model ${model} failed (retryable), trying fallback`, {
          error: (err as Error).message.slice(0, 140),
        });
      }
    }

    throw lastError instanceof Error ? lastError : new Error('All Gemini models failed');
  }

  private async synthesizeGeminiTts(text: string, signal: AbortSignal): Promise<Buffer | null> {
    const models = [envConfig.TTS_MODEL, envConfig.TTS_FALLBACK_MODEL];
    for (const model of models) {
      if (signal.aborted) return null;
      try {
        const ttsRes = await this.ai.models.generateContent({
          model,
          contents: text,
          config: {
            abortSignal: AbortSignal.any([signal, AbortSignal.timeout(7000)]),
            responseModalities: [Modality.AUDIO],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: envConfig.VOICE_NAME },
              },
            },
          },
        });
        const inline = ttsRes.candidates?.[0]?.content?.parts?.[0]?.inlineData;
        if (!inline?.data) continue;
        const raw = Buffer.from(inline.data, 'base64');
        const mime = (inline.mimeType || '').toLowerCase();
        if (mime.includes('wav')) return raw;
        if (mime.includes('l16') || mime.includes('pcm')) {
          return wrapPcm24kAsWav(raw, 24000);
        }
        return raw;
      } catch (err) {
        if (signal.aborted) return null;
        logger.warn(`TTS model ${model} failed`, { error: (err as Error).message.slice(0, 120) });
      }
    }
    return null;
  }

  async stop(): Promise<void> {
    this.activeAbort?.abort();
    this.activeAbort = null;
  }
}
