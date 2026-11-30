/**
 * Streaming playback for realtime agent audio (PCM s16le mono at `inputRate`, default 24 kHz).
 * Resamples to the AudioContext rate with linear interpolation, and reports when playback starts
 * and stops so the page knows whether the agent is audibly speaking.
 *
 * Messages in:  { type: 'pcm', buffer: ArrayBuffer, inputRate?: number } | { type: 'flush' }
 * Messages out: { type: 'state', playing: boolean } | { type: 'level', rms: number }
 */
class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._chunks = [];
    this._chunkPos = 0;
    this._step = 24000 / sampleRate;
    this._frac = 0;
    this._playing = false;
    this._levelCounter = 0;
    this.port.onmessage = (event) => {
      const msg = event.data || {};
      if (msg.type === 'flush') {
        this._chunks = [];
        this._chunkPos = 0;
        this._frac = 0;
      } else if (msg.type === 'pcm' && msg.buffer) {
        if (msg.inputRate) this._step = msg.inputRate / sampleRate;
        const int16 = new Int16Array(msg.buffer);
        const f32 = new Float32Array(int16.length);
        for (let i = 0; i < int16.length; i++) f32[i] = int16[i] / 32768;
        this._chunks.push(f32);
      }
    };
  }

  _sampleAt(offset) {
    let pos = this._chunkPos + offset;
    for (let c = 0; c < this._chunks.length; c++) {
      const chunk = this._chunks[c];
      if (pos < chunk.length) return chunk[pos];
      pos -= chunk.length;
    }
    return null;
  }

  process(_inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    let sumSq = 0;
    let written = 0;

    for (let i = 0; i < out.length; i++) {
      const a = this._sampleAt(0);
      if (a === null) break;
      const b = this._sampleAt(1);
      const s = b === null ? a : a + (b - a) * this._frac;
      out[i] = s;
      sumSq += s * s;
      written++;

      this._frac += this._step;
      while (this._frac >= 1) {
        this._frac -= 1;
        this._chunkPos++;
        if (this._chunks.length && this._chunkPos >= this._chunks[0].length) {
          this._chunkPos -= this._chunks[0].length;
          this._chunks.shift();
        }
      }
    }
    for (let i = written; i < out.length; i++) out[i] = 0;

    const playing = written > 0;
    if (playing !== this._playing) {
      this._playing = playing;
      this.port.postMessage({ type: 'state', playing });
    }
    if (playing && ++this._levelCounter % 8 === 0) {
      this.port.postMessage({ type: 'level', rms: Math.sqrt(sumSq / out.length) });
    }
    return true;
  }
}

registerProcessor('playback-processor', PlaybackProcessor);
