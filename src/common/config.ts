import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '../..');

/**
 * Runtime knobs that a parent process (test harness, CI, container) may override.
 * Everything else — notably GEMINI_API_KEY and model names — is taken from the project's
 * own .env when present, because developer machines frequently carry a stale global
 * GEMINI_API_KEY that would otherwise silently win.
 */
const RUNTIME_OVERRIDABLE_KEYS = [
  'PORT',
  'HEADLESS',
  'DEFAULT_TTS',
  'DEFAULT_VOICE_MODE',
  'TRACES_ENABLED',
  'TRACE_DIR',
  'MAX_CONCURRENT_SESSIONS',
  'SESSION_IDLE_TIMEOUT_MS',
] as const;

function loadEnvFile(): void {
  const localEnv = path.join(PROJECT_ROOT, '.env');
  if (!fs.existsSync(localEnv)) return;

  const runtime = Object.fromEntries(
    RUNTIME_OVERRIDABLE_KEYS.filter((k) => process.env[k] !== undefined).map((k) => [k, process.env[k]])
  );
  dotenv.config({ path: localEnv, override: true, quiet: true });
  Object.assign(process.env, runtime);
}

loadEnvFile();

const boolFlag = z
  .string()
  .trim()
  .toLowerCase()
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const csvList = z
  .string()
  .transform((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  );

const EnvSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3100),
  GEMINI_API_KEY: z.string().trim().default(''),
  TEXT_MODEL: z.string().trim().min(1).default('gemini-3-flash-preview'),
  FALLBACK_MODELS: csvList.default(['gemini-flash-lite-latest', 'gemini-3.1-flash-lite-preview']),
  STT_MODEL: z.string().trim().default(''),
  TTS_MODEL: z.string().trim().min(1).default('gemini-3.8-flash-lite-tts'),
  TTS_FALLBACK_MODEL: z.string().trim().default('gemini-2.5-flash-preview-tts'),
  VOICE_NAME: z.string().trim().min(1).default('Aoede'),
  DEFAULT_TTS: z.enum(['gemini', 'browser', 'none']).default('gemini'),
  /** live = Gemini Live full-duplex audio; hybrid = turn-based (browser STT -> LLM -> TTS). */
  DEFAULT_VOICE_MODE: z.enum(['live', 'hybrid']).default('live'),
  LIVE_MODEL: z.string().trim().default('gemini-3.8-live'),
  LIVE_FALLBACK_MODEL: z.string().trim().default('gemini-3.1-flash-live-preview'),
  ESPO_URL: z.string().trim().url().default('https://demo.us.espocrm.com/'),
  HEADLESS: boolFlag.default(true),
  /** Disables TLS verification in Chromium. Only for corporate proxies that re-sign TLS. */
  INSECURE_TLS: boolFlag.default(false),
  /** Required when Chromium runs as root inside a container. */
  CHROMIUM_NO_SANDBOX: boolFlag.default(false),
  MAX_CONCURRENT_SESSIONS: z.coerce.number().int().min(1).max(32).default(2),
  SESSION_IDLE_TIMEOUT_MS: z.coerce.number().int().min(10_000).default(10 * 60_000),
  WS_MAX_PAYLOAD_BYTES: z.coerce.number().int().min(64_000).default(4 * 1024 * 1024),
  /** Extra browser origins allowed to open /ws (same-host origins are always allowed). */
  WS_ALLOWED_ORIGINS: csvList.default([]),
  TRACES_ENABLED: boolFlag.default(true),
  TRACE_DIR: z.string().trim().default('traces'),
});

const parsed = EnvSchema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
  throw new Error(`Invalid environment configuration: ${issues}`);
}

const env = parsed.data;

export const envConfig = {
  ...env,
  STT_MODEL: env.STT_MODEL || env.FALLBACK_MODELS[0] || env.TEXT_MODEL,
  TRACE_DIR: path.resolve(PROJECT_ROOT, env.TRACE_DIR),
  PUBLIC_DIR: path.join(PROJECT_ROOT, 'dist', 'public'),
} as const;

export type EnvConfig = typeof envConfig;
