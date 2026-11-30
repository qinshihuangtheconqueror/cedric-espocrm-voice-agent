/**
 * Microphone capture: reports RMS energy per render quantum (for the VAD in main.ts) and produces
 * 16 kHz mono Int16 PCM for the server-side transcription fallback.
 *
 * Downsampling averages each group of input samples (a box low-pass filter) instead of picking
 * every Nth sample, which would alias high frequencies into the speech band.
 */
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._ratio = sampleRate / 16000;
    this._acc = 0;
    this._accCount = 0;
    this._phase = 0;
    this._out = new Int16Array(1600);
    this._outLen = 0;
  }

  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;

    let sumSq = 0;
    for (let i = 0; i < channel.length; i++) {
      const s = channel[i];
      sumSq += s * s;

      this._acc += s;
      this._accCount += 1;
      this._phase += 1;
      if (this._phase >= this._ratio) {
        this._phase -= this._ratio;
        const avg = Math.max(-1, Math.min(1, this._acc / this._accCount));
        this._out[this._outLen++] = avg < 0 ? avg * 0x8000 : avg * 0x7fff;
        this._acc = 0;
        this._accCount = 0;
        if (this._outLen === this._out.length) {
          const pcm = this._out.slice(0);
          this.port.postMessage({ rms: 0, frames: 0, pcm: pcm.buffer }, [pcm.buffer]);
          this._outLen = 0;
        }
      }
    }

    this.port.postMessage({ rms: Math.sqrt(sumSq / channel.length), frames: channel.length });
    return true;
  }
}

registerProcessor('capture-processor', CaptureProcessor);
