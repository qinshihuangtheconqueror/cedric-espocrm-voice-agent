import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { closeSharedBrowser, EspoBrowserDriver } from '../browser/espo.js';
import { envConfig } from '../common/config.js';
import { createLogger } from '../common/logger.js';
import { metricsRegistry } from '../common/metrics.js';
import { FileTraceRecorder, NOOP_TRACE } from '../common/trace.js';
import { isOriginAllowed } from './origin.js';
import { DemoSession } from './session.js';

const logger = createLogger('Server');

const app = express();
app.disable('x-powered-by');
const activeSessions = new Set<DemoSession>();

app.get('/health', (_req, res) => {
  res.json({
    ok: true,
    activeSessions: activeSessions.size,
    maxSessions: envConfig.MAX_CONCURRENT_SESSIONS,
    textModel: envConfig.TEXT_MODEL,
    ttsModel: envConfig.TTS_MODEL,
    hasApiKey: Boolean(envConfig.GEMINI_API_KEY),
  });
});

app.get('/api/metrics', (_req, res) => {
  res.json({ ok: true, ...metricsRegistry.summary() });
});

if (fs.existsSync(envConfig.PUBLIC_DIR)) {
  app.use(express.static(envConfig.PUBLIC_DIR));
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(envConfig.PUBLIC_DIR, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.send('Frontend bundle not built yet. Run "pnpm run build" or use the Vite dev server on port 5173.');
  });
}

const server = http.createServer(app);
const wss = new WebSocketServer({
  server,
  path: '/ws',
  maxPayload: envConfig.WS_MAX_PAYLOAD_BYTES,
  verifyClient: ({ origin, req }, done) => {
    const ok = isOriginAllowed(origin, req.headers.host, envConfig.WS_ALLOWED_ORIGINS);
    if (!ok) logger.warn('Rejected WebSocket from disallowed origin', { origin });
    done(ok, 403, 'Origin not allowed');
  },
});

wss.on('connection', async (ws) => {
  if (activeSessions.size >= envConfig.MAX_CONCURRENT_SESSIONS) {
    ws.send(JSON.stringify({ type: 'error', code: 'MAX_SESSIONS', message: 'Demo capacity reached. Please retry shortly.' }));
    ws.close(1013, 'Busy');
    return;
  }

  const session = new DemoSession(ws, {
    driver: new EspoBrowserDriver(),
    createTrace: (sessionId) =>
      envConfig.TRACES_ENABLED ? new FileTraceRecorder(envConfig.TRACE_DIR, sessionId) : NOOP_TRACE,
  });
  // Reserve the slot before the slow browser launch so concurrent connects cannot exceed capacity.
  activeSessions.add(session);
  logger.info('Client connected', { sessionId: session.id, active: activeSessions.size });

  const release = () => {
    activeSessions.delete(session);
    void session.destroy().catch(() => {});
  };
  ws.on('message', (data, isBinary) => {
    session.handleRawMessage(data as Buffer, isBinary).catch((err) => {
      logger.error('WS message handling failed', { sessionId: session.id, error: (err as Error).message });
    });
  });
  ws.on('close', release);
  ws.on('error', release);

  try {
    await session.init();
  } catch (err) {
    logger.error('Session init failed', { sessionId: session.id, error: (err as Error).message });
    if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: 'error', code: 'INIT_FAILED', message: 'Could not start the EspoCRM browser session.' }));
      ws.close();
    }
    release();
  }
});

server.listen(envConfig.PORT, () => {
  logger.info(`Cedric EspoCRM Voice Agent listening on http://localhost:${envConfig.PORT}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('Shutting down');
  setTimeout(() => process.exit(0), 5000).unref();
  await Promise.allSettled([...activeSessions].map((s) => s.destroy()));
  await closeSharedBrowser();
  wss.close();
  server.close(() => process.exit(0));
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
