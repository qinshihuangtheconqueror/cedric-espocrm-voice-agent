import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { envConfig } from '../common/config.js';
import { createLogger } from '../common/logger.js';
import { DemoSession } from './session.js';

const logger = createLogger('Server');

const app = express();
const activeSessions = new Set<DemoSession>();

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    activeSessions: activeSessions.size,
    maxSessions: envConfig.MAX_CONCURRENT_SESSIONS,
    textModel: envConfig.TEXT_MODEL,
    ttsModel: envConfig.TTS_MODEL,
    defaultMode: envConfig.DEFAULT_VOICE_MODE,
    hasApiKey: Boolean(envConfig.GEMINI_API_KEY),
  });
});

app.get('/api/status', (_req, res) => {
  res.json({
    ok: true,
    activeSessions: activeSessions.size,
    maxSessions: envConfig.MAX_CONCURRENT_SESSIONS,
    espoUrl: envConfig.ESPO_URL,
  });
});

if (fs.existsSync(envConfig.PUBLIC_DIR)) {
  app.use(express.static(envConfig.PUBLIC_DIR));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(envConfig.PUBLIC_DIR, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.send(
      'Frontend bundle not built yet. Run "pnpm run build" or use Vite dev server on port 5173.'
    );
  });
}

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

wss.on('connection', async (ws) => {
  if (activeSessions.size >= envConfig.MAX_CONCURRENT_SESSIONS) {
    ws.send(
      JSON.stringify({
        type: 'error',
        code: 'MAX_SESSIONS',
        message: 'Server demo capacity reached. Please retry in a moment.',
      })
    );
    ws.close(1013, 'Busy');
    return;
  }

  const session = new DemoSession(ws);
  activeSessions.add(session);
  logger.info('Client connected', { sessionId: session.id, active: activeSessions.size });

  ws.on('message', (data, isBinary) => {
    session.handleRawMessage(data as Buffer, isBinary).catch((err) => {
      logger.error('WS message error', { sessionId: session.id, error: (err as Error).message });
    });
  });

  ws.on('close', () => {
    activeSessions.delete(session);
    session.destroy().catch(() => {});
  });

  ws.on('error', () => {
    activeSessions.delete(session);
    session.destroy().catch(() => {});
  });

  try {
    await session.init();
  } catch (err) {
    logger.error('Session init failed', { sessionId: session.id, error: (err as Error).message });
    if (ws.readyState === 1) {
      ws.send(
        JSON.stringify({
          type: 'error',
          code: 'INIT_FAILED',
          message: (err as Error).message,
        })
      );
      ws.close();
    }
    activeSessions.delete(session);
    await session.destroy();
  }
});

server.listen(envConfig.PORT, () => {
  logger.info(`Cedric EspoCRM Voice Agent listening on http://localhost:${envConfig.PORT}`);
});

async function shutdown() {
  logger.info('Shutting down gracefully...');
  await Promise.allSettled([...activeSessions].map((s) => s.destroy()));
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
