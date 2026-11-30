import { z } from 'zod';
import type { ScreenSnapshot, TraceEntry, WorkflowPhase } from './state.js';

/**
 * Binary WebSocket frame tags (first byte of a binary message):
 * 0x01 server->client  JPEG frame from the Playwright CDP screencast.
 * 0x02 server->client  Realtime agent audio: [1..4] uint32BE epoch, then PCM s16le 24 kHz mono.
 * 0x03 client->server  Realtime microphone audio: PCM s16le 16 kHz mono.
 * 0x04 server->client  Turn-based TTS clip: [1..4] uint32BE epoch, [5..8] uint32BE clipId, then WAV.
 *                      The clip's text is announced first with a `voice.clip` JSON event so the
 *                      client can report exactly what had been heard when the user barges in.
 */
export const BINARY_FRAME = {
  SCREENCAST_JPEG: 0x01,
  PCM_24K_OUT: 0x02,
  PCM_16K_IN: 0x03,
  WAV_TTS_OUT: 0x04,
} as const;

export const WAV_HEADER_BYTES = 9;
export const PCM_HEADER_BYTES = 5;
/** Largest accepted microphone frame: 2 s of 16 kHz s16le audio. */
export const MAX_MIC_FRAME_BYTES = 16_000 * 2 * 2;

export const VOICE_MODES = ['live', 'hybrid'] as const;
/** live = Gemini Live full-duplex audio; hybrid = turn-based (browser STT -> LLM -> TTS clips). */
export type VoiceMode = (typeof VOICE_MODES)[number];

export const TTS_PROVIDERS = ['gemini', 'browser', 'none'] as const;
export type TtsProvider = (typeof TTS_PROVIDERS)[number];

export interface EventBase {
  type: string;
  run_id: string;
  seq: number;
  ts: string;
}

export type ToolEventStatus = 'running' | 'ok' | 'blocked' | 'cancelled' | 'error';

export type ServerEventPayload =
  | { type: 'session.ready'; tts: TtsProvider; mode: VoiceMode; liveAvailable: boolean; espoUrl: string }
  | { type: 'mode.changed'; mode: VoiceMode; reason?: string }
  | {
      type: 'state.changed';
      phase: WorkflowPhase;
      epoch: number;
      confirmedHash: string | null;
      awaitingSaveAnswer: boolean;
      statusLabel: string;
    }
  | { type: 'dom.snapshot'; snapshot: ScreenSnapshot }
  | {
      type: 'transcript';
      role: 'user' | 'agent' | 'system';
      text: string;
      final: boolean;
      epoch: number;
      /** Replace the text of the last final user bubble (late transcription of the same turn). */
      replaceLast?: boolean;
    }
  | {
      type: 'tool.event';
      callId: string;
      tool: string;
      args: Record<string, unknown>;
      status: ToolEventStatus;
      latencyMs?: number;
      note?: string;
    }
  | { type: 'voice.interrupted'; epoch: number; droppedActions: string[]; spokenSoFar: string }
  | { type: 'voice.speak'; text: string; epoch: number; clipId: number }
  | { type: 'voice.clip'; text: string; epoch: number; clipId: number }
  | { type: 'tts.changed'; tts: TtsProvider }
  | { type: 'input.blocked'; reason: string }
  | { type: 'turn.metrics'; turnId: string; stages: Record<string, number>; toolCalls: number; modelCalls: number }
  | { type: 'trace.entry'; entry: TraceEntry }
  | { type: 'error'; code: string; message: string };

export type ServerEvent = EventBase & ServerEventPayload;

/** Keys the canvas may forward to the remote browser (besides single printable characters). */
export const FORWARDABLE_KEYS = new Set([
  'Backspace',
  'Delete',
  'Enter',
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'Shift',
]);

const MAX_AUDIO_SECONDS = 30;
/** 16 kHz * 16-bit mono * 30 s, base64-expanded, plus WAV header slack. */
export const MAX_AUDIO_BASE64_CHARS = Math.ceil((16000 * 2 * MAX_AUDIO_SECONDS * 4) / 3) + 1024;

/** Canvas coordinates in viewport pixels; small overshoot is tolerated and clamped server-side. */
const coord = (max: number) => z.number().finite().min(-64).max(max + 64);

/**
 * Every client message is validated before it can reach the agent or the remote browser.
 * Unknown types, oversized payloads and non-allowlisted keys are rejected.
 */
export const ClientEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().trim().min(1).max(2000) }),
  z.object({
    type: z.literal('audio_utterance'),
    mimeType: z.enum(['audio/wav', 'audio/webm', 'audio/ogg']).default('audio/wav'),
    dataBase64: z.string().min(200).max(MAX_AUDIO_BASE64_CHARS),
  }),
  z.object({
    type: z.literal('interrupt'),
    spokenSoFar: z.string().max(4000).optional(),
    reason: z.string().max(64).optional(),
  }),
  z.object({ type: z.literal('set_tts'), tts: z.enum(TTS_PROVIDERS) }),
  z.object({ type: z.literal('set_mode'), mode: z.enum(VOICE_MODES) }),
  z.object({ type: z.literal('audio_stream_end') }),
  z.object({
    type: z.literal('latency_report'),
    epoch: z.number().int().nonnegative(),
    voiceToVoiceMs: z.number().finite().min(0).max(120_000),
  }),
  z.object({ type: z.literal('reset') }),
  z.object({
    type: z.literal('mouse'),
    action: z.enum(['down', 'up', 'click']),
    x: coord(1280),
    y: coord(720),
    button: z.enum(['left', 'right']).optional(),
  }),
  z.object({
    type: z.literal('wheel'),
    deltaX: z.number().finite().min(-5000).max(5000),
    deltaY: z.number().finite().min(-5000).max(5000),
  }),
  z
    .object({
      type: z.literal('key'),
      action: z.enum(['down', 'up']),
      key: z.string().min(1).max(16),
      text: z.string().length(1).optional(),
    })
    .refine((ev) => ev.key.length === 1 || FORWARDABLE_KEYS.has(ev.key), {
      message: 'Key is not forwardable',
      path: ['key'],
    }),
  z.object({
    type: z.literal('playback_started'),
    epoch: z.number().int().nonnegative(),
    clipId: z.number().int().nonnegative(),
  }),
]);

export type ClientEvent = z.infer<typeof ClientEventSchema>;

export function parseClientEvent(raw: string): { ok: true; event: ClientEvent } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Malformed JSON' };
  }
  const res = ClientEventSchema.safeParse(json);
  if (!res.success) {
    return {
      ok: false,
      error: res.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.') || 'event'}: ${i.message}`)
        .join('; '),
    };
  }
  return { ok: true, event: res.data };
}
