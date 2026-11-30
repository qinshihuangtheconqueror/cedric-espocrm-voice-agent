import type { TtsProvider, VoiceMode } from '../core/events.js';
import type { ToolResultPayload } from '../core/tools.js';

export interface VoiceEngineCallbacks {
  onUserText: (text: string, final: boolean) => void;
  onAgentChunk: (delta: string, epoch: number) => void;
  onAgentText: (text: string, epoch: number, speakViaBrowser: boolean) => void;
  onSpeakFallback: (text: string, epoch: number) => void;
  onAudio24k: (pcmBuffer: Buffer, epoch: number) => void;
  onWavAudio: (wavBuffer: Buffer, epoch: number) => void;
  onInterrupted: (spokenSoFar: string) => void;
  onTurnEnd: (epoch: number) => void;
  onFatal: (reason: string) => void;
}

export type ToolCallExecutor = (
  callId: string,
  name: string,
  args: Record<string, unknown>
) => Promise<ToolResultPayload>;

export interface VoiceEngine {
  readonly mode: VoiceMode;
  start(): Promise<void>;
  isTurnActive(): boolean;
  sendText(text: string, epoch: number): Promise<void>;
  sendAudio(pcm16k: Buffer): void;
  sendAudioUtterance(wavBuffer: Buffer, mimeType: string, epoch: number): Promise<void>;
  injectContext(note: string): void;
  cancelOutput(newEpoch: number): void;
  setTtsProvider(tts: TtsProvider): void;
  synthesizeGreeting?(text: string, epoch: number): Promise<void>;
  stop(): Promise<void>;
}
