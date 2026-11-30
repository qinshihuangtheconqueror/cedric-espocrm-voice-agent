import type { GenerateContentParameters, GenerateContentResponse } from '@google/genai';
import type { TtsProvider } from '../core/events.js';
import type { ToolResultPayload } from '../core/tools.js';

export interface ModelCallInfo {
  kind: 'chat' | 'stt' | 'tts';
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
   * not known yet (audio). Turn bookkeeping (turn counter, transcript used by the save guard) MUST
   * happen here, so it is ordered with the engine's own turn queue.
   */
  onUserTurnStart: (input: { kind: 'text' | 'audio'; transcript: string | null }, epoch: number) => void;
  /** Audio turn: the server-side transcription finished. */
  onUserTranscript: (text: string, epoch: number) => void;
  onAgentText: (text: string, epoch: number) => void;
  onWavClip: (text: string, wav: Buffer, epoch: number, clipId: number) => void;
  onBrowserSpeak: (text: string, epoch: number, clipId: number) => void;
  onModelCall: (info: ModelCallInfo) => void;
  onTurnEnd: (epoch: number) => void;
}

export type ToolCallExecutor = (
  callId: string,
  name: string,
  args: Record<string, unknown>
) => Promise<ToolResultPayload>;

/** The slice of the Gemini SDK the engine needs; injectable so the agent loop is testable offline. */
export interface ModelClient {
  generateContent(params: GenerateContentParameters): Promise<GenerateContentResponse>;
}

export interface VoiceEngine {
  /** True from the moment a user turn is submitted until its reply has been fully emitted. */
  isTurnActive(): boolean;
  submitText(text: string, epoch: number): Promise<void>;
  submitAudio(wav: Buffer, mimeType: string, epoch: number): Promise<void>;
  injectContext(note: string): void;
  /** Aborts the running turn and its speech. Returns labels of planned tool calls that will not run. */
  cancelOutput(newEpoch: number): string[];
  setTtsProvider(tts: TtsProvider): void;
  speakStandalone(text: string, epoch: number): void;
  seedTranscript(items: Array<{ role: 'user' | 'agent'; text: string }>): void;
  stop(): Promise<void>;
}
