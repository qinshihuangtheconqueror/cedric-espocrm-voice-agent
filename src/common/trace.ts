import fs from 'node:fs';
import path from 'node:path';
import { createLogger } from './logger.js';

const logger = createLogger('TraceRecorder');

export type TraceRecord = Record<string, unknown> & { kind: string };

/**
 * Append-only JSONL trace of one session: user turns, model calls, tool calls (args, status,
 * latency, DOM evidence), interrupts and guard decisions. Failure screenshots are stored next to it.
 * This is what makes a failed interaction diagnosable after the fact (STT vs model vs tool vs DOM).
 */
export interface TraceSink {
  write(record: TraceRecord): void;
  saveArtifact(name: string, data: Buffer): string | null;
  close(): Promise<void>;
  readonly filePath: string | null;
}

export const NOOP_TRACE: TraceSink = {
  write: () => {},
  saveArtifact: () => null,
  close: async () => {},
  filePath: null,
};

export class FileTraceRecorder implements TraceSink {
  readonly filePath: string;
  private readonly artifactDir: string;
  private readonly stream: fs.WriteStream;
  private failed = false;

  constructor(dir: string, sessionId: string) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.mkdirSync(dir, { recursive: true });
    this.filePath = path.join(dir, `${stamp}_${sessionId}.jsonl`);
    this.artifactDir = path.join(dir, `${stamp}_${sessionId}`);
    this.stream = fs.createWriteStream(this.filePath, { flags: 'a' });
    this.stream.on('error', (err) => this.fail(err));
  }

  private fail(err: unknown): void {
    if (this.failed) return;
    this.failed = true;
    logger.warn('Trace recording disabled after write error', { error: (err as Error).message });
  }

  write(record: TraceRecord): void {
    if (this.failed) return;
    this.stream.write(JSON.stringify({ ts: new Date().toISOString(), ...record }) + '\n');
  }

  saveArtifact(name: string, data: Buffer): string | null {
    if (this.failed) return null;
    try {
      fs.mkdirSync(this.artifactDir, { recursive: true });
      const safe = name.replace(/[^a-zA-Z0-9._-]/g, '_');
      const target = path.join(this.artifactDir, safe);
      fs.writeFileSync(target, data);
      return target;
    } catch (err) {
      this.fail(err);
      return null;
    }
  }

  close(): Promise<void> {
    return new Promise((resolve) => this.stream.end(() => resolve()));
  }
}
