const label = source => source === 'microphone' ? '麦克风' : '系统声音';
const normalizedText = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

// Require a matching transcript and a quieter microphone waveform that is
// almost an exact delayed copy. Uncertain acoustic echoes remain with AEC.
export function mirroredAudio(first, second) {
  if (first.source === second.source) return false;
  const mic = first.source === 'microphone' ? first : second;
  const system = first.source === 'system' ? first : second;
  const a = new Int16Array(mic.pcm), b = new Int16Array(system.pcm);
  const offset = mic.startSample - system.startSample;
  if (mic.endSample < system.startSample - 4000 || system.endSample < mic.startSample - 4000) return false;
  function correlation(lag, stride) {
    const from = Math.max(0, -offset - lag), to = Math.min(a.length, b.length - offset - lag);
    if (to - from < 10400 || to - from < a.length * 0.85) return 0;
    let aa = 0, bb = 0, ab = 0, audible = 0;
    for (let i = from; i < to; i += stride) {
      const x = a[i], y = b[i + offset + lag];
      aa += x * x; bb += y * y; ab += x * y;
      if (Math.abs(x) > 32 && Math.abs(y) > 32) audible++;
    }
    return audible * stride >= 5600 && aa < bb * 0.64 ? Math.abs(ab) / Math.sqrt(aa * bb) : 0;
  }
  const stride = Math.max(32, Math.floor(a.length / 512));
  for (let lag = -4000; lag <= 4000; lag++) {
    if (correlation(lag, stride) >= 0.98 && correlation(lag, 8) >= 0.98) return true;
  }
  return false;
}

function closeTranscript(first, second) {
  const length = Math.min(first.length, second.length);
  const difference = Math.abs(first.length - second.length);
  const maximum = length >= 40 ? 2 : 1;
  if (length < 28 || difference > maximum) return false;
  const replaceable = char => /\p{Script=Han}/u.test(char) && !'不没无未非别莫零一二两三四五六七八九十百千万亿'.includes(char);
  if (difference) {
    const [shorter, longer] = first.length < second.length ? [first, second] : [second, first];
    let index = 0;
    while (index < length && shorter[index] === longer[index]) index++;
    const omitted = longer.slice(index, index + difference);
    return [...omitted].every(replaceable) && shorter.slice(index) === longer.slice(index + difference);
  }
  let changes = 0;
  for (let i = 0; i < first.length; i++) {
    if (first[i] === second[i]) continue;
    if (++changes > maximum || !replaceable(first[i]) || !replaceable(second[i])) return false;
  }
  return changes > 0;
}

export class VoiceQueue {
  constructor({ send, commit, drain, onText, onPreview, onStatus, onError, onFull, onDrained, maxFrames = 32 }) {
    Object.assign(this, { send, commit, drain, onText, onPreview, onStatus, onError, onFull, onDrained, maxFrames });
    this.pending = [];
    this.recent = [];
    this.inFlight = 0;
    this.running = false;
    this.closed = false;
    this.full = false;
  }
  push(frame) {
    if (this.closed || this.full) return false;
    if (this.pending.length + this.inFlight >= this.maxFrames) {
      this.pause();
      return false;
    }
    this.pending.push(frame);
    void this.flush();
    return true;
  }
  finishSentence() {
    if (this.closed || this.full || this.pending.includes('commit')) return;
    this.pending.push('commit');
    void this.flush();
  }
  pause() {
    if (this.closed || this.full) return;
    this.full = true;
    this.onFull();
    this.onStatus('转写积压，已暂停收听，正在处理已接收的语音');
    this.pending.push('drain');
    void this.flush();
  }
  async flush() {
    if (this.running || this.closed) return;
    this.running = true;
    try {
      while (!this.closed && this.pending.length) {
        const next = this.pending.shift();
        if (next === 'commit') await this.commit();
        else if (next === 'drain') await this.drain();
        else {
          const batch = [next];
          while (batch.length < 8 && typeof this.pending[0] === 'object') batch.push(this.pending.shift());
          this.inFlight = batch.length;
          const accepted = await this.send(batch);
          this.inFlight = 0;
          if (accepted === false) this.pause();
        }
      }
    } catch (error) {
      if (!this.closed) { this.cancel(); this.onError(error); }
    } finally {
      this.running = false;
      this.inFlight = 0;
    }
  }
  receive(event) {
    if (this.closed) return;
    if (event.type === 'partial') this.onPreview(event);
    else if (event.type === 'final') {
      if (!event.text) {
        this.status(label(event.source) + '本段转写不够清楚，未自动提问');
        return;
      }
      const text = normalizedText(event.text);
      const duplicate = this.recent.some(previous => (previous.text === text ||
        Math.abs(previous.startSample - event.startSample) <= 3200 && Math.abs(previous.endSample - event.endSample) <= 3200
          && closeTranscript(previous.text, text)) && mirroredAudio(previous, event));
      if (!duplicate) {
        this.recent = this.recent.filter(previous => previous.source !== event.source);
        this.recent.push({ ...event, text });
        this.onText(event.text, { source: event.source, startSample: event.startSample, endSample: event.endSample });
      }
      this.status(duplicate ? '已合并同时收录的相同声音' : label(event.source) + '转写已提交');
    } else if (event.type === 'silence') {
      this.status(label(event.source) + '未检测到人声');
    } else if (event.type === 'capacity') {
      this.pause();
    } else if (event.type === 'drained') {
      this.cancel(); this.onDrained();
    } else if (event.type === 'error') {
      this.cancel(); this.onError(new Error(event.message));
    }
  }
  status(message) { this.onStatus(this.full ? '收听已暂停，正在处理积压：' + message : message); }
  cancel() { this.closed = true; this.pending = []; this.recent = []; }
}
