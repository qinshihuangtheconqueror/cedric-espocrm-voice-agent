import { describe, expect, it } from 'vitest';
import { MetricsRegistry, percentile, TurnMetricsTracker } from '../src/common/metrics.js';
import { classifyRoute, normalizeSalutation, valuesMatch } from '../src/browser/espo.js';
import { MAX_AUDIO_BASE64_CHARS, parseClientEvent } from '../src/core/events.js';
import { computeFormHash, createEmptyFields } from '../src/core/state.js';
import { isOriginAllowed } from '../src/server/origin.js';

describe('client protocol validation', () => {
  it('accepts well-formed events', () => {
    for (const ev of [
      { type: 'text', text: 'hi' },
      { type: 'interrupt', spokenSoFar: 'I was say', reason: 'mic_vad' },
      { type: 'set_tts', tts: 'browser' },
      { type: 'mouse', action: 'click', x: 100, y: 200 },
      { type: 'key', action: 'down', key: 'a', text: 'a' },
      { type: 'key', action: 'down', key: 'Backspace' },
      { type: 'playback_started', epoch: 3, clipId: 7 },
    ]) {
      expect(parseClientEvent(JSON.stringify(ev)).ok).toBe(true);
    }
  });

  it.each([
    ['not json', '{'],
    ['unknown type', JSON.stringify({ type: 'exec', cmd: 'rm' })],
    ['empty text', JSON.stringify({ type: 'text', text: '   ' })],
    ['huge text', JSON.stringify({ type: 'text', text: 'x'.repeat(2001) })],
    ['non-allowlisted key', JSON.stringify({ type: 'key', action: 'down', key: 'F12' })],
    ['NaN coords', '{"type":"mouse","action":"click","x":"a","y":1}'],
    ['bad tts', JSON.stringify({ type: 'set_tts', tts: 'loud' })],
    ['oversized audio', JSON.stringify({ type: 'audio_utterance', dataBase64: 'A'.repeat(MAX_AUDIO_BASE64_CHARS + 1) })],
  ])('rejects %s', (_label, raw) => {
    expect(parseClientEvent(raw).ok).toBe(false);
  });
});

describe('WebSocket origin policy', () => {
  it.each([
    [undefined, 'localhost:3100', true],
    ['http://localhost:3100', 'localhost:3100', true],
    ['http://localhost:5173', 'localhost:3100', true],
    ['https://demo.example.com', 'demo.example.com', true],
    ['https://evil.example', 'localhost:3100', false],
    ['https://evil.example', 'demo.example.com', false],
    ['null', 'localhost:3100', false],
  ])('origin %s on host %s -> %s', (origin, host, expected) => {
    expect(isOriginAllowed(origin, host, [])).toBe(expected);
  });

  it('honours the configured allowlist', () => {
    expect(isOriginAllowed('https://review.example', 'api.example', ['https://review.example'])).toBe(true);
  });
});

describe('latency metrics', () => {
  it('computes nearest-rank percentiles', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5], 95)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10);
  });

  it('tracks stages per turn, first mark wins, interrupted turns are excluded', () => {
    let now = 1000;
    const registry = new MetricsRegistry();
    const tracker = new TurnMetricsTracker('s', registry, () => now);
    tracker.start('t1', 'text', 1);
    now = 1400;
    tracker.mark('firstModelMs');
    now = 1500;
    tracker.mark('firstModelMs');
    now = 2000;
    tracker.mark('endMs');
    now = 2100;
    tracker.mark('playbackStartMs', 1);

    tracker.start('t2', 'audio', 2);
    now = 9000;
    tracker.markInterrupted();

    const summary = registry.summary();
    expect(summary.turns).toBe(2);
    expect(summary.interrupted).toBe(1);
    expect(summary.stages.firstModelMs).toEqual({ n: 1, p50: 400, p95: 400 });
    expect(summary.stages.playbackStartMs.p50).toBe(1100);
  });
});

describe('EspoCRM driver helpers', () => {
  it('classifies routes from the SPA hash', () => {
    expect(classifyRoute('https://x/#Contact/create', false)).toBe('contact_create');
    expect(classifyRoute('https://x/#Contact/view/abc123', false)).toBe('contact_view');
    expect(classifyRoute('https://x/#Contact', false)).toBe('contact_list');
    expect(classifyRoute('https://x/', false)).toBe('dashboard');
    expect(classifyRoute('https://x/#Contact', true)).toBe('login');
  });

  it('only accepts allowlisted salutations', () => {
    expect(normalizeSalutation('doctor')).toBe('Dr.');
    expect(normalizeSalutation('Ms')).toBe('Ms.');
    expect(normalizeSalutation('"] , body')).toBeNull();
  });

  it('compares read-back values field-aware', () => {
    expect(valuesMatch('email', 'A@B.com', 'a@b.com')).toBe(true);
    expect(valuesMatch('phone', '+1 (555) 0101', '+15550101')).toBe(true);
    expect(valuesMatch('lastName', 'Smith', 'Smyth')).toBe(false);
  });

  it('hashes trimmed form values so whitespace-only differences do not matter', () => {
    const a = { ...createEmptyFields(), lastName: 'Smith' };
    const b = { ...createEmptyFields(), lastName: ' Smith ' };
    expect(computeFormHash(a)).toBe(computeFormHash(b));
    expect(computeFormHash(a)).not.toBe(computeFormHash({ ...a, email: 'x@y.z' }));
  });
});
