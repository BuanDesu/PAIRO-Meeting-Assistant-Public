const validId = value => typeof value === 'string' && /^[a-zA-Z0-9-]{8,64}$/.test(value);
const statuses = new Set(['queued', 'generating', 'complete', 'failed', 'cancelled']);
export function validSnapshot(value) {
  return value && validId(value.session) && Array.isArray(value.entries) && value.entries.length <= 8
    && new Set(value.entries.map(e => e?.id)).size === value.entries.length
    && value.entries.every(e => e && validId(e.id) && statuses.has(e.status)
      && typeof e.question === 'string' && e.question.length <= 12000
      && typeof e.text === 'string' && e.text.length <= 24000
      && typeof e.error === 'string' && e.error.length <= 1000
      && Array.isArray(e.sources) && e.sources.length <= 6 && e.sources.every(s => typeof s === 'string' && s.length <= 250));
}
// Coalesce cumulative snapshots: at most one send in flight and one pending state.
// DataChannelTransport supplies ordered chunks, queue limits and bufferedAmount backpressure.
export class PrompterPublisher {
  constructor({ send, snapshot, delay = 70, previewDelay = 250, onDelivery = () => {} }) {
    Object.assign(this, { send, snapshot, delay, previewDelay, onDelivery });
    this.revision = this.previewRevision = 0;
    this.nonce = ''; this.dirty = false; this.previewDirty = false;
    this.voice = { active: false, text: '' };
  }
  ready(message) {
    if (message.type !== 'prompter-ready' || !validId(message.nonce)) return;
    if (message.nonce !== this.nonce) this.clearDelivery();
    this.nonce = message.nonce; this.changed();
    if (this.voice.active) { this.previewDirty = true; this.schedulePreview(); }
    this.onDelivery();
  }
  clearDelivery() { this.sent = null; this.failed = false; }
  disconnected() {
    this.nonce = ''; clearTimeout(this.timer); this.timer = null;
    clearTimeout(this.previewTimer); this.previewTimer = null;
    this.previewDirty = false; this.voice = { active: false, text: '' };
    this.clearDelivery(); this.onDelivery();
  }
  delivery(session, entryId) {
    if (this.failed) return 'failed';
    return this.sent?.session === session && this.sent.entryId === entryId ? 'sent' : 'pending';
  }
  changed() {
    this.dirty = true;
    if (!this.nonce || this.sending || this.timer) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, this.delay);
  }
  async flush() {
    if (!this.nonce || this.sending || !this.dirty) return;
    const nonce = this.nonce; this.dirty = false; this.sending = true;
    const snapshot = this.snapshot();
    try {
      await this.send({ type: 'prompter-state', nonce, revision: ++this.revision, ...snapshot });
      // RTCDataChannel.send queues the bytes locally. There is no phone ACK.
      if (nonce === this.nonce) {
        const latest = snapshot.entries.at(-1);
        this.sent = latest?.status === 'complete' ? { session: snapshot.session, entryId: latest.id } : null;
        this.onDelivery();
      }
    } catch {
      if (nonce === this.nonce) {
        this.nonce = ''; this.sent = null; this.failed = true; this.onDelivery();
      }
    }
    finally { this.sending = false; if (this.dirty) this.changed(); }
  }
  preview(active, text = '') {
    text = active ? text.slice(-1000) : '';
    if (this.voice.active === active && this.voice.text === text) return;
    this.voice = { active, text }; this.previewDirty = true;
    if (!active) { clearTimeout(this.previewTimer); this.previewTimer = null; }
    this.schedulePreview();
  }
  schedulePreview() {
    if (!this.nonce || this.previewSending || this.previewTimer || !this.previewDirty) return;
    if (!this.voice.active) { void this.flushPreview(); return; }
    this.previewTimer = setTimeout(() => {
      this.previewTimer = null;
      void this.flushPreview();
    }, this.previewDelay);
  }
  async flushPreview() {
    if (!this.nonce || this.previewSending || !this.previewDirty) return;
    this.previewSending = true; this.previewDirty = false;
    try {
      await this.send({ type: 'voice-preview', nonce: this.nonce, revision: ++this.previewRevision, ...this.voice });
    } catch { /* A later preview or reconnection can retry independently of the history. */ }
    finally { this.previewSending = false; this.schedulePreview(); }
  }
}
export class PrompterReceiver {
  constructor({ render, renderPreview = () => {}, id = () => crypto.randomUUID() }) {
    Object.assign(this, { render, renderPreview, id });
    this.nonce = ''; this.revision = this.previewRevision = -1;
  }
  connect() {
    this.disconnect();
    this.nonce = this.id(); this.revision = this.previewRevision = -1;
    return { type: 'prompter-ready', nonce: this.nonce };
  }
  disconnect() { this.nonce = ''; this.renderPreview({ active: false, text: '' }); }
  receive(message) {
    if (!this.nonce || message?.nonce !== this.nonce || !Number.isSafeInteger(message.revision)) return false;
    if (message.type === 'voice-preview') {
      if (message.revision <= this.previewRevision || typeof message.active !== 'boolean' ||
          typeof message.text !== 'string' || message.text.length > 1000 || (!message.active && message.text)) return false;
      this.previewRevision = message.revision;
      this.renderPreview(message);
      return true;
    }
    if (message.type !== 'prompter-state' || message.revision <= this.revision || !validSnapshot(message)) return false;
    this.revision = message.revision; this.render(message); return true;
  }
}
