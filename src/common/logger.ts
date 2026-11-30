export type LogLevel = 'info' | 'warn' | 'error' | 'debug';

export interface Logger {
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
  debug(msg: string, meta?: Record<string, unknown>): void;
  /** Returns a logger that stamps every line with the given correlation fields (sessionId, turnId, ...). */
  child(bindings: Record<string, unknown>): Logger;
}

const DEBUG_ENABLED = /^(1|true|yes)$/i.test(process.env.LOG_DEBUG ?? '');

export function createLogger(scope: string, bindings: Record<string, unknown> = {}): Logger {
  const emit = (level: LogLevel, message: string, meta?: Record<string, unknown>) => {
    if (level === 'debug' && !DEBUG_ENABLED) return;
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      scope,
      ...bindings,
      message,
      ...(meta ? { meta } : {}),
    });
    if (level === 'error') console.error(line);
    else if (level === 'warn') console.warn(line);
    else console.log(line);
  };

  return {
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
    debug: (msg, meta) => emit('debug', msg, meta),
    child: (extra) => createLogger(scope, { ...bindings, ...extra }),
  };
}
