/* global AudioWorkletProcessor, registerProcessor, sampleRate */

// Runs on the audio thread so a busy UI cannot put gaps in a long recording.
// The context resamples to 16 kHz and the node mixes down to mono. Its output
// stays silent. Only completed segments cross to the UI, never the whole hour.
class YapProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm = new DataView(new ArrayBuffer(30 * sampleRate * 2));
    this.samples = 0;
    this.quiet = 0;
    this.audible = false;
    this.done = false;
    this.port.onmessage = () => {
      this.done = true;
      this.flush();
      // The port delivers this after the final PCM, even if Stop came mid-sentence.
      this.port.postMessage(null);
    };
  }

  flush() {
    // Match short dictation's peak threshold and the native 100 ms minimum.
    if (this.audible && this.samples >= sampleRate / 10) {
      const bytes = this.pcm.buffer.slice(0, this.samples * 2);
      this.port.postMessage(new Uint8Array(bytes), [bytes]);
    }
    this.samples = 0;
    this.quiet = 0;
    this.audible = false;
  }

  process(inputs) {
    if (this.done) return false;
    const channel = inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      const sample = channel[i];
      const peak = Math.abs(sample);
      if (peak >= 0.001) this.audible = true;
      this.quiet = peak < 0.01 ? this.quiet + 1 : 0;
      this.pcm.setInt16(this.samples * 2, Math.max(-32768, Math.min(32767, sample * 32768)), true);
      this.samples++;
      // Prefer a 200 ms pause after 20 s, with a hard cut at 30 s for continuous speech.
      if (
        this.samples * 2 === this.pcm.byteLength ||
        (this.samples >= 20 * sampleRate && this.quiet >= sampleRate / 5)
      )
        this.flush();
    }
    return true;
  }
}

registerProcessor('yap-recorder', YapProcessor);
