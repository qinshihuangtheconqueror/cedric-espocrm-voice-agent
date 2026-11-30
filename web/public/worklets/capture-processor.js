class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = [];
    this._targetRate = 16000;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;
    const channel = input[0];

    let sumSq = 0;
    for (let i = 0; i < channel.length; i++) {
      sumSq += channel[i] * channel[i];
    }
    const rms = Math.sqrt(sumSq / channel.length);

    // Downsample from AudioContext sampleRate (typically 48kHz) to 16kHz Int16 PCM
    const ratio = sampleRate / this._targetRate;
    for (let i = 0; i < channel.length; i += ratio) {
      const idx = Math.floor(i);
      const sample = Math.max(-1, Math.min(1, channel[idx] || 0));
      this._buffer.push(sample < 0 ? sample * 0x8000 : sample * 0x7fff);
    }

    if (this._buffer.length >= 1600) {
      const out = new Int16Array(this._buffer.splice(0, 1600));
      this.port.postMessage({ type: 'pcm', pcm: out.buffer, rms }, [out.buffer]);
    } else {
      this.port.postMessage({ type: 'level', rms });
    }

    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
