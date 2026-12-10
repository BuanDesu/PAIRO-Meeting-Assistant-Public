const waitingText = {
  queued: '等待电脑回答…', generating: '电脑正在回答…', cancelled: '已取消', failed: '回答失败',
};
const statusText = {
  queued: '已排队', generating: '回答中 · 尚未完成', complete: '回答完成',
  cancelled: '已取消 · 尚未完成', failed: '失败 · 尚未完成',
};
const finished = new Set(['complete', 'cancelled', 'failed']);

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}

export class PrompterView {
  constructor({ list, empty, follow }) {
    Object.assign(this, { list, empty, follow });
    this.rows = new Map();
    this.reset();
    list.addEventListener('scroll', () => this.readScroll());
    follow.addEventListener('click', () => {
      this.manual = false;
      this.showUnread(false);
      const latest = [...this.rows.values()].at(-1);
      if (latest) this.showStart(latest);
    });
  }

  reset() {
    for (const { node } of this.rows.values()) node.remove();
    this.rows.clear();
    this.session = '';
    this.manual = false;
    this.empty.hidden = false;
    this.follow.disabled = true;
    this.showUnread(false);
    this.setScroll(0);
  }

  showUnread(unread) {
    this.unread = unread;
    setText(this.follow, unread ? '有新消息' : '最新回复');
    this.follow.classList.toggle('prompter-unread', unread);
  }

  readScroll() {
    const top = this.list.scrollTop;
    if (!this.list.clientHeight || Math.abs(top - this.scrollTop) < 1) return;
    const end = Math.max(0, this.list.scrollHeight - this.list.clientHeight);
    const previous = this.scrollTop;
    this.scrollTop = top;
    // A shorter list or a taller viewport can clamp the old position.
    if (previous > end && Math.abs(top - end) < 1) return;
    this.manual = top < previous || end - top > 24;
    if (!this.manual && this.unread) this.showUnread(false);
  }

  scrollPage(direction) {
    if (direction < 0 && this.list.scrollHeight > this.list.clientHeight) this.manual = true;
    this.list.scrollTop += direction * this.list.clientHeight * 0.65;
    this.readScroll();
  }

  setScroll(top) {
    if (Math.abs(this.list.scrollTop - top) >= 1) this.list.scrollTop = top;
    this.scrollTop = this.list.scrollTop;
  }

  viewportTop() {
    return this.list.getBoundingClientRect().top + this.list.clientTop;
  }

  visibleAnchor(retained) {
    if (!this.list.clientHeight) return null;
    const top = this.viewportTop();
    for (const [id, { node }] of this.rows) {
      if (!retained.has(id)) continue;
      for (const part of node.children) {
        const rect = part.getBoundingClientRect();
        if (rect.bottom > top) return { part, offset: rect.top - top };
      }
    }
    return null;
  }

  showStart({ entry, node }) {
    const part = entry.text ? node.children[1] : node.children[0];
    this.setScroll(this.list.scrollTop + part.getBoundingClientRect().top - this.viewportTop() - 6);
  }

  createRow(id) {
    const document = this.list.ownerDocument;
    const node = document.createElement('div');
    node.dataset.requestId = id;
    node.className = 'prompter-entry';
    for (const className of ['chat-message incoming', 'chat-message answer', 'hint']) {
      const part = document.createElement('div');
      part.className = className;
      node.append(part);
    }
    this.list.append(node);
    return node;
  }

  render({ session, entries }) {
    if (session !== this.session) {
      this.reset();
      this.session = session;
    }
    this.readScroll();
    const retained = new Set(entries.map(({ id }) => id));
    const anchor = this.visibleAnchor(retained);
    const latest = entries.at(-1);
    const previous = this.rows.get(latest?.id)?.entry;
    let hasUpdates = false;
    for (const [id, { node }] of this.rows) if (!retained.has(id)) node.remove();
    const next = new Map();
    for (const entry of entries) {
      const existing = this.rows.get(entry.id);
      const node = existing?.node || this.createRow(entry.id);
      hasUpdates ||= !existing || entry.text !== existing.entry.text ||
        (entry.status !== existing.entry.status && finished.has(entry.status));
      const [question, answer, status] = node.children;
      setText(question, entry.question);
      setText(answer, entry.text || waitingText[entry.status] || '');
      if (answer.dataset.status !== entry.status) answer.dataset.status = entry.status;
      setText(status, (entry.error || statusText[entry.status]) + (entry.sources.length ? '\n参考：' + entry.sources.join('、') : ''));
      next.set(entry.id, { entry, node });
    }
    this.rows = next;
    this.empty.hidden = Boolean(latest);
    this.follow.disabled = !latest;
    if (latest && !this.manual && (!previous || !previous.text && latest.text)) {
      this.showStart(next.get(latest.id));
    } else if (anchor) {
      const top = anchor.part.getBoundingClientRect().top - this.viewportTop();
      this.setScroll(this.list.scrollTop + top - anchor.offset);
    } else {
      this.setScroll(this.list.scrollTop);
    }
    if (this.manual && hasUpdates && !this.unread) this.showUnread(true);
  }
}
