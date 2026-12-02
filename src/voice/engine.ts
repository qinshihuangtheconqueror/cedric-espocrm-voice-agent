import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import type { TtsProvider } from '../core/events.js';
import type { ToolResultPayload } from '../core/tools.js';

export interface ModelCallInfo {
  kind: 'chat' | 'stt' | 'tts' | 'live';
  model: string;
  latencyMs: number;
  ok: boolean;
  promptTokens?: number;
  outputTokens?: number;
  error?: string;
}

export interface VoiceEngineCallbacks {
  /**
   * A user turn begins being processed. `transcript` is the verbatim user text, or null when it is
   * not known yet (audio). Turn bookkeeping (turn counter, transcript used by the save gate) MUST
   * happen here, so it is ordered before any tool call of that turn.
   */
  onUserTurnStart: (
    input: {
      kind: 'text' | 'audio';
      transcript: string | null;
      /**
       * Words the user said OVER the agent while it kept talking (no interruption). Shown and given
       * to the model as context, but never part of `transcript`, which is what consent is judged on.
       */
      overheard?: string;
    },
    epoch: number
  ) => void;
  /** The transcript of the current user turn became known or grew (late transcription). */
  onUserTranscript: (text: string, epoch: number) => void;
  onAgentText: (text: string, epoch: number) => void;
  onWavClip: (text: string, wav: Buffer, epoch: number, clipId: number) => void;
  onBrowserSpeak: (text: string, epoch: number, clipId: number) => void;
  onModelCall: (info: ModelCallInfo) => void;
  onTurnEnd: (epoch: number) => void;

  // --- Realtime (streaming) engines only -------------------------------------------------
  /** Live caption of what the user is saying, before the turn is committed. */
  onUserPartial?: (text: string) => void;
  /** Streamed agent audio (PCM s16le mono). */
  onAudioChunk?: (pcm: Buffer, epoch: number, sampleRate: number) => void;
  /** Live caption of what the agent is saying. */
  onAgentPartial?: (delta: string, epoch: number) => void;
  /** The model's own voice-activity detection heard the user over the agent. */
  /**
   * `answerFinished`: the model had already finished that answer (only its audio was still playing
   * on the client), so no work was cut short and a question it asked stays asked.
   */
  onServerInterrupted?: (agentTextSoFar: string, opts?: { answerFinished?: boolean }) => void;
  /** The model cancelled tool calls it had requested (because the user interrupted). */
  onToolCallsCancelled?: (ids: string[]) => void;
  /** A server-side check caught the agent saying something the screen does not support. */
  onPolicyViolation?: (code: string, detail: string) => void;
  /** The engine cannot continue (e.g. the realtime connection is gone for good). */
  onFatal?: (reason: string) => void;
  /** Shape of realtime server events, for traces. */
  onLiveEvent?: (event: string, detail: Record<string, unknown>) => void;
}

export type ToolCallExecutor = (
  callId: string,
  name: string,
  args: Record<string, unknown>
) => Promise<ToolResultPayload>;

/** The slice of the Gemini SDK the turn-based engine needs; injectable for offline tests. */
export interface ModelClient {
  generateContent(params: GenerateContentParameters): Promise<GenerateContentResponse>;
}

export type VoiceEngineKind = 'live' | 'hybrid';

export interface VoiceEngine {
  readonly kind: VoiceEngineKind;
  /** Connects to the model (realtime engines); resolves once the engine can take input. */
  start?(): Promise<void>;
  /** True while the agent is working on or speaking a live (non-cancelled) turn. */
  isTurnActive(): boolean;
  submitText(text: string, epoch: number): Promise<void>;
  submitAudio(wav: Buffer, mimeType: string, epoch: number): Promise<void>;
  /** Streaming microphone input (16 kHz PCM s16le mono). Realtime engines only. */
  pushAudio?(pcm16k: Buffer): void;
  /** The microphone stream paused (mic off / push-to-talk released). Realtime engines only. */
  endAudio?(): void;
  injectContext(note: string): void;
  /**
   * Aborts the running turn and its speech. Returns labels of planned tool calls that will not run.
   * `serverDetected`: the model's own VAD already stopped generation (realtime barge-in).
   */
  cancelOutput(newEpoch: number, opts?: { serverDetected?: boolean }): string[];
  setTtsProvider(tts: TtsProvider): void;
  speakStandalone(text: string, epoch: number): void;
  seedTranscript(items: Array<{ role: 'user' | 'agent'; text: string }>): void;
  stop(): Promise<void>;
}
