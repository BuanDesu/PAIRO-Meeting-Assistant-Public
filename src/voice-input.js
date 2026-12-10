import { VoiceQueue } from './voice-queue.js';

// Tracks are independently downmixed and filtered. Zero gain keeps worklets
// running without playing captured audio on the PC.
export class OfflineVoiceInput {
  constructor({ bridge, onText, onPreview, onStatus, onError, onDrained }) {
    Object.assign(this, { bridge, onText, onPreview, onStatus, onError, onDrained });
    this.key = crypto.randomUUID();
    this.sources = [];
    this.running = false;
  }
  async start(inputs) {
    this.running = true;
    try {
      this.context = new AudioContext({ sampleRate: 16000 });
      await this.context.audioWorklet.addModule(new URL('./voice-worklet.js', import.meta.url));
      if (!this.running) return false;
      this.queue = new VoiceQueue({
        send: frames => this.bridge.pushSpeechFrames(this.key, frames),
        commit: () => this.bridge.commitSpeech(this.key),
        drain: () => this.bridge.drainSpeech(this.key),
        onText: this.onText, onPreview: this.onPreview, onStatus: this.onStatus, onError: this.onError,
        onFull: () => this.disconnectInputs(),
        onDrained: this.onDrained,
      });
      this.unsubscribe = this.bridge.onSpeechEvent(event => {
        if (this.running && event.session === this.key) this.queue.receive(event);
      });
      const backend = await this.bridge.startSpeech(this.key, inputs.map(input => input.source));
      if (!this.running || !backend) return false;
      this.silent = this.context.createGain();
      this.silent.gain.value = 0;
      this.silent.connect(this.context.destination);
      for (const input of inputs) this.addSource(input);
      await this.context.resume();
      return this.running && backend;
    } catch (error) { await this.stop(); throw error; }
  }
  addSource({ track, source: name }) {
    const source = this.context.createMediaStreamSource(new MediaStream([track]));
    const highpass = this.context.createBiquadFilter();
    highpass.type = 'highpass'; highpass.frequency.value = 75;
    // Biquad highpass Q in dB for a Butterworth response.
    highpass.Q.value = -3.0103;
    const processor = new AudioWorkletNode(this.context, 'pairo-voice-chunks', {
      numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: 'explicit',
    });
    const connection = { source, highpass, processor, flushed: null };
    this.sources.push(connection);
    source.connect(highpass); highpass.connect(processor); processor.connect(this.silent);
    processor.port.onmessage = ({ data }) => {
      if (!this.running) return;
      if (data.type === 'frame') {
        const { pcm, startSample, endSample } = data;
        if (this.queue.push({ pcm, startSample, endSample, source: name })) processor.port.postMessage({ type: 'credit' });
      } else if (data.type === 'overflow') {
        this.queue.pause();
      } else if (data.type === 'flushed' && connection.flushed?.id === data.id) {
        connection.flushed.resolve();
      }
    };
  }
  async commit() {
    if (!this.running || this.committing || !this.sources.length) return;
    this.committing = true;
    try {
      const id = crypto.randomUUID();
      await Promise.all(this.sources.map(connection => new Promise(resolve => {
        const timeout = setTimeout(() => flushed.resolve(), 150);
        const flushed = { id, resolve() {
          clearTimeout(timeout); connection.flushed = null; resolve();
        } };
        connection.flushed = flushed;
        connection.processor.port.postMessage({ type: 'flush', id });
      })));
      if (this.running) this.queue.finishSentence();
    } finally { this.committing = false; }
  }
  disconnectInputs() {
    for (const { source, highpass, processor, flushed } of this.sources) {
      flushed?.resolve();
      processor.port.onmessage = null;
      source.disconnect(); highpass.disconnect(); processor.disconnect();
      processor.port.close();
    }
    this.sources = [];
  }
  async stop() {
    if (!this.running) return;
    this.running = false;
    this.unsubscribe?.();
    this.queue?.cancel();
    this.disconnectInputs();
    this.silent?.disconnect();
    const context = this.context; this.context = null;
    const cancel = this.bridge.cancelSpeech(this.key).catch(() => {});
    if (context && context.state !== 'closed') await context.close();
    await cancel;
  }
}
