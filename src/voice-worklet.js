const OUTPUT_RATE = 16000;
const FRAME = 1536;
const CREDITS = 8;

// The worker keeps the pre-roll and decides where speech begins and ends.
// This processor preserves the sample clock across render quanta and frames.
class VoiceChunks extends AudioWorkletProcessor {
  constructor() {
    super();
    this.pcm = new Int16Array(FRAME);
    this.used = this.phase = this.sum = 0;
    this.credits = CREDITS;
    this.endSample = null;
    this.stopped = false;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'credit') this.credits = Math.min(CREDITS, this.credits + 1);
      if (data.type === 'flush') {
        if (this.used && !this.stopped) this.emit();
        this.port.postMessage({ type: 'flushed', id: data.id });
      }
    };
  }
  emit() {
    if (!this.credits) {
      this.stopped = true;
      this.port.postMessage({ type: 'overflow' });
      return;
    }
    this.credits--;
    const pcm = this.used === FRAME ? this.pcm : this.pcm.slice(0, this.used);
    this.port.postMessage({
      type: 'frame', pcm: pcm.buffer, startSample: this.endSample - this.used, endSample: this.endSample,
    }, [pcm.buffer]);
    this.pcm = new Int16Array(FRAME);
    this.used = 0;
  }
  process(inputs, outputs) {
    if (this.stopped) return true;
    const samples = inputs[0]?.[0];
    const count = samples?.length || outputs[0]?.[0]?.length || 128;
    this.endSample ??= Math.ceil(currentFrame * OUTPUT_RATE / sampleRate);
    for (let i = 0; i < count && !this.stopped; i++) {
      const sample = samples?.[i] || 0;
      let time = OUTPUT_RATE;
      while (time > 0) {
        const weight = Math.min(time, sampleRate - this.phase);
        this.sum += sample * weight;
        this.phase += weight;
        time -= weight;
        if (this.phase !== sampleRate) continue;
        this.pcm[this.used++] = Math.round(Math.max(-1, Math.min(1, this.sum / sampleRate)) * 32767);
        this.phase = this.sum = 0;
        this.endSample++;
        if (this.used === FRAME) this.emit();
        if (this.stopped) break;
      }
    }
    return true;
  }
}
registerProcessor('pairo-voice-chunks', VoiceChunks);
