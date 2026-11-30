import type { ScreenSnapshot, TraceEntry, WorkflowPhase } from './state.js';

/**
 * Binary WebSocket frame tags (first byte of binary Buffer):
 * 0x01 = Server -> Client: JPEG frame from Playwright CDP Screencast
 * 0x02 = Server -> Client: 24kHz Int16 PCM audio chunk (Gemini Live mode)
 * 0x03 = Client -> Server: 16kHz Int16 PCM mic audio chunk (Gemini Live mode)
 * 0x04 = Server -> Client: WAV TTS audio clip (Hybrid mode), bytes [1..4] = uint32BE epoch
 */
export const BINARY_FRAME = {
  SCREENCAST_JPEG: 0x01,
  PCM_24K_OUT: 0x02,
  PCM_16K_IN: 0x03,
  WAV_TTS_OUT: 0x04,
} as const;

export type VoiceMode = 'hybrid' | 'live' | 'text';
export type TtsProvider = 'gemini' | 'browser' | 'none';

export interface EventBase {
  type: string;
  run_id: string;
  seq: number;
  ts: string;
}

export type ServerEvent =
  | (EventBase & {
      type: 'session.ready';
      mode: VoiceMode;
      tts: TtsProvider;
      espoUrl: string;
      liveSupported: boolean;
    })
  | (EventBase & {
      type: 'state.changed';
      phase: WorkflowPhase;
      epoch: number;
      confirmedHash: string | null;
      statusLabel: string;
    })
  | (EventBase & {
      type: 'dom.snapshot';
      snapshot: ScreenSnapshot;
    })
  | (EventBase & {
      type: 'transcript';
      role: 'user' | 'agent' | 'system';
      text: string;
      final: boolean;
      interrupted?: boolean;
      epoch: number;
    })
  | (EventBase & {
      type: 'tool.event';
      callId: string;
      tool: string;
      args: Record<string, unknown>;
      status: 'running' | 'ok' | 'blocked' | 'cancelled' | 'error';
      latencyMs?: number;
      note?: string;
    })
  | (EventBase & {
      type: 'voice.interrupted';
      epoch: number;
      droppedActions: string[];
      spokenSoFar: string;
    })
  | (EventBase & {
      type: 'voice.speak';
      text: string;
      epoch: number;
      useBrowserTts: boolean;
    })
  | (EventBase & {
      type: 'mode.changed';
      mode: VoiceMode;
      tts: TtsProvider;
      reason?: string;
    })
  | (EventBase & {
      type: 'trace.entry';
      entry: TraceEntry;
    })
  | (EventBase & {
      type: 'error';
      code: string;
      message: string;
    });

export type ClientEvent =
  | { type: 'text'; text: string }
  | { type: 'audio_utterance'; mimeType: string; dataBase64: string }
  | { type: 'interrupt'; spokenSoFar?: string; reason?: string }
  | { type: 'set_mode'; mode?: VoiceMode; tts?: TtsProvider }
  | { type: 'reset' }
  | { type: 'mouse'; action: 'move' | 'down' | 'up' | 'click'; x: number; y: number; button?: 'left' | 'right' }
  | { type: 'wheel'; deltaX: number; deltaY: number }
  | { type: 'key'; action: 'down' | 'up'; key: string; text?: string };
