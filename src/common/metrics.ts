/**
 * Per-turn latency accounting. All stage values are milliseconds measured from the moment the
 * server accepted the user's turn (final transcript for text/SpeechRecognition input, or receipt of
 * the audio utterance). Client-reported playback start therefore also includes one network hop.
 */
export const LATENCY_STAGES = [
  /** Client-measured: end of the user's speech (local VAD) -> first agent audio audible. */
  'voiceToVoiceMs',
  'sttMs',
  'firstModelMs',
  'firstAgentTextMs',
  'firstAudioSentMs',
  'playbackStartMs',
  'endMs',
] as const;

export type LatencyStage = (typeof LATENCY_STAGES)[number];

export interface TurnTiming {
  sessionId: string;
  turnId: string;
  input: 'text' | 'audio';
  epoch: number;
  startedAt: number;
  stages: Partial<Record<LatencyStage, number>>;
  modelCalls: number;
  toolCalls: number;
  toolMs: number;
  promptTokens: number;
  outputTokens: number;
  interrupted: boolean;
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))];
}

export interface StageSummary {
  n: number;
  p50: number | null;
  p95: number | null;
}

export class MetricsRegistry {
  private readonly turns: TurnTiming[] = [];

  constructor(private readonly capacity = 500) {}

  record(turn: TurnTiming): void {
    this.turns.push(turn);
    if (this.turns.length > this.capacity) this.turns.shift();
  }

  summary(): { turns: number; interrupted: number; stages: Record<LatencyStage, StageSummary> } {
    const stages = {} as Record<LatencyStage, StageSummary>;
    for (const stage of LATENCY_STAGES) {
      const values = this.turns
        .filter((t) => !t.interrupted)
        .map((t) => t.stages[stage])
        .filter((v): v is number => typeof v === 'number');
      stages[stage] = { n: values.length, p50: percentile(values, 50), p95: percentile(values, 95) };
    }
    return {
      turns: this.turns.length,
      interrupted: this.turns.filter((t) => t.interrupted).length,
      stages,
    };
  }

  clear(): void {
    this.turns.length = 0;
  }
}

export const metricsRegistry = new MetricsRegistry();

/** Tracks the timing of the turns of a single session. */
export class TurnMetricsTracker {
  private current: TurnTiming | null = null;
  private readonly byEpoch = new Map<number, TurnTiming>();

  constructor(
    private readonly sessionId: string,
    private readonly registry: MetricsRegistry = metricsRegistry,
    private readonly now: () => number = Date.now
  ) {}

  start(turnId: string, input: 'text' | 'audio', epoch: number): TurnTiming {
    if (this.current && this.current.stages.endMs === undefined) {
      this.current.interrupted = true;
    }
    const turn: TurnTiming = {
      sessionId: this.sessionId,
      turnId,
      input,
      epoch,
      startedAt: this.now(),
      stages: {},
      modelCalls: 0,
      toolCalls: 0,
      toolMs: 0,
      promptTokens: 0,
      outputTokens: 0,
      interrupted: false,
    };
    this.current = turn;
    this.byEpoch.set(epoch, turn);
    if (this.byEpoch.size > 32) {
      const oldest = this.byEpoch.keys().next().value;
      if (oldest !== undefined) this.byEpoch.delete(oldest);
    }
    this.registry.record(turn);
    return turn;
  }

  get active(): TurnTiming | null {
    return this.current;
  }

  /** Records a stage once (first occurrence wins). */
  mark(stage: LatencyStage, epoch?: number): void {
    const turn = epoch !== undefined ? this.byEpoch.get(epoch) ?? null : this.current;
    if (!turn || turn.stages[stage] !== undefined) return;
    turn.stages[stage] = this.now() - turn.startedAt;
  }

  /** Records a value measured elsewhere (e.g. by the client) for the turn of that epoch. */
  record(stage: LatencyStage, valueMs: number, epoch?: number): void {
    const turn = epoch !== undefined ? this.byEpoch.get(epoch) ?? this.current : this.current;
    if (!turn || turn.stages[stage] !== undefined) return;
    turn.stages[stage] = Math.round(valueMs);
  }

  addModelCall(promptTokens = 0, outputTokens = 0): void {
    if (!this.current) return;
    this.current.modelCalls += 1;
    this.current.promptTokens += promptTokens;
    this.current.outputTokens += outputTokens;
  }

  addTool(latencyMs: number): void {
    if (!this.current) return;
    this.current.toolCalls += 1;
    this.current.toolMs += latencyMs;
  }

  markInterrupted(): void {
    if (this.current && this.current.stages.endMs === undefined) this.current.interrupted = true;
  }
}
