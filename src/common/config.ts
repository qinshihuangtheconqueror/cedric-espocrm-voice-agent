import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROJECT_ROOT = path.resolve(__dirname, '../..');

function loadEnvFiles(): void {
  const explicitPort = process.env.PORT;
  const localEnv = path.join(PROJECT_ROOT, '.env');
  const fallbackEnv = path.resolve(PROJECT_ROOT, '..', 'noname', 'tools', '.env');

  if (fs.existsSync(localEnv)) {
    // Override stale shell/OS GEMINI_API_KEY if local .env is configured
    dotenv.config({ path: localEnv, override: true });
  } else if (fs.existsSync(fallbackEnv)) {
    dotenv.config({ path: fallbackEnv, override: true });
  }

  if (explicitPort) {
    process.env.PORT = explicitPort;
  }
}

loadEnvFiles();

const fallbackModelsRaw =
  process.env.FALLBACK_MODELS || 'gemini-flash-lite-latest,gemini-3.1-flash-lite-preview';

export const envConfig = {
  PORT: parseInt(process.env.PORT || '3100', 10),
  GEMINI_API_KEY: (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '').trim(),
  TEXT_MODEL: (process.env.TEXT_MODEL || 'gemini-3-flash-preview').trim(),
  FALLBACK_MODELS: fallbackModelsRaw
    .split(',')
    .map((m) => m.trim())
    .filter(Boolean),
  TTS_MODEL: (process.env.TTS_MODEL || 'gemini-3.8-flash-lite-tts').trim(),
  TTS_FALLBACK_MODEL: (process.env.TTS_FALLBACK_MODEL || 'gemini-2.5-flash-preview-tts').trim(),
  LIVE_MODEL: (process.env.LIVE_MODEL || 'gemini-2.5-flash-native-audio-preview-12-2025').trim(),
  VOICE_NAME: (process.env.VOICE_NAME || 'Aoede').trim(),
  DEFAULT_VOICE_MODE: (process.env.DEFAULT_VOICE_MODE || 'hybrid') as 'hybrid' | 'live' | 'text',
  ESPO_URL: (process.env.ESPO_URL || 'https://demo.us.espocrm.com/').trim(),
  HEADLESS: (process.env.HEADLESS || 'true').toLowerCase() !== 'false',
  MAX_CONCURRENT_SESSIONS: parseInt(process.env.MAX_CONCURRENT_SESSIONS || '2', 10),
  PUBLIC_DIR: path.join(PROJECT_ROOT, 'dist', 'public'),
} as const;
