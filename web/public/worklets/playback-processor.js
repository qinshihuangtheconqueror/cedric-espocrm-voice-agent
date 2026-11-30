class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._queue = [];
    this._offset = 0;
    this.port.onmessage = (event) => {
      if (event.data === 'flush' || event.data?.type === 'flush') {
        this._queue = [];
        this._offset = 0;
      } else if (event.data?.type === 'pcm' && event.data.buffer) {
        this._queue.push(new Int16Array(event.data.buffer));
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;

    let written = 0;
    let sumSq = 0;
    while (written < out.length && this._queue.length > 0) {
      const chunk = this._queue[0];
      const available = chunk.length - this._offset;
      const take = Math.min(available, out.length - written);
      for (let i = 0; i < take; i++) {
        const s = chunk[this._offset + i] / 32768;
        out[written + i] = s;
        sumSq += s * s;
      }
      written += take;
      this._offset += take;
      if (this._offset >= chunk.length) {
        this._queue.shift();
        this._offset = 0;
      }
    }

    for (let i = written; i < out.length; i++) {
      out[i] = 0;
    }

    if (written > 0) {
      this.port.postMessage({ type: 'level', rms: Math.sqrt(sumSq / out.length) });
    }
    return true;
  }
}

registerProcessor('playback-processor', PlaybackProcessor);
