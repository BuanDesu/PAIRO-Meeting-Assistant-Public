import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceQueue, mirroredAudio } from '../src/voice-queue.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
const chunk = (source, startSample = 0) => ({ source, startSample, endSample: startSample + 16000, pcm: new ArrayBuffer(32000) });
const handlers = { send: async () => true, commit: async () => true, drain: async () => true,
  onText() {}, onPreview() {}, onFull() {}, onStatus() {}, onDrained() {}, onError: error => { throw error; } };

test('bounded frame queue keeps two source clocks and drains all accepted frames on capacity', async () => {
  const accepted = [], submitted = [], statuses = [];
  let release, full = 0, drained = 0;
  const queue = new VoiceQueue({
    ...handlers, maxFrames: 3,
    send: async batch => { accepted.push(...batch); if (!release) await new Promise(resolve => { release = resolve; }); },
    drain: async () => {
      for (const [i, frame] of accepted.entries()) queue.receive({ ...frame, type: 'final', text: frame.source + i });
      queue.receive({ type: 'drained' });
    },
    onText: text => submitted.push(text), onStatus: text => statuses.push(text), onFull: () => full++, onDrained: () => drained++,
  });
  assert.equal(queue.push(chunk('system')), true);
  assert.equal(queue.push(chunk('system', 16000)), true);
  assert.equal(queue.push(chunk('microphone')), true);
  assert.equal(queue.push(chunk('system', 32000)), false);
  assert.equal(full, 1); assert.equal(drained, 0);
  release(); await tick();
  assert.deepEqual(accepted.map(f => [f.source, f.startSample]), [['system', 0], ['system', 16000], ['microphone', 0]]);
  assert.equal(submitted.length, 3); assert.equal(drained, 1);
  assert.match(statuses[0], /已暂停/u);
  assert.equal(queue.push(chunk('microphone', 64000)), false);
});

test('manual commit follows captured frames and precedes later frames; cancel drops late previews and text', async () => {
  let release; const submitted = [], previews = [], calls = [];
  const queue = new VoiceQueue({ ...handlers,
    send: async batch => {
      calls.push(batch[0].startSample);
      if (!release) await new Promise(resolve => { release = resolve; });
    },
    commit: async () => calls.push('commit'),
    onText: text => submitted.push(text), onPreview: event => previews.push(event.text),
  });
  queue.push(chunk('system'));
  queue.push(chunk('system', 16000));
  queue.finishSentence();
  queue.push(chunk('microphone', 32000));
  queue.receive({ type: 'partial', text: '仅预览' });
  assert.deepEqual(previews, ['仅预览']);
  assert.deepEqual(submitted, []);
  release(); await tick();
  assert.deepEqual(calls, [0, 16000, 'commit', 32000]);
  queue.cancel();
  queue.receive({ ...chunk('system'), type: 'final', text: 'late final' });
  queue.receive({ type: 'partial', text: 'late preview' });
  assert.deepEqual(submitted, []); assert.deepEqual(previews, ['仅预览']); assert.equal(queue.pending.length, 0);
});

test('only time-aligned waveform copies with the same decoded text merge; later and independent repeats remain', () => {
  let seed = 713;
  const random = () => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 4294967296 - 0.5);
  const system = { ...chunk('system'), pcm: Int16Array.from({ length: 16000 }, () => Math.round(10000 * random())).buffer };
  const microphone = { ...chunk('microphone'), pcm: Int16Array.from(new Int16Array(system.pcm), x => Math.round(x * 0.3)).buffer };
  assert.equal(mirroredAudio(system, microphone), true);
  assert.equal(mirroredAudio(system, { ...microphone, startSample: 32000, endSample: 48000 }), false);
  assert.equal(mirroredAudio(system, { ...chunk('microphone'), pcm: Int16Array.from({ length: 16000 }, () => Math.round(10000 * random())).buffer }), false);
  const submitted = [];
  const queue = new VoiceQueue({ ...handlers, onText: text => submitted.push(text) });
  queue.receive({ ...system, type: 'final', text: '再次确认。' });
  queue.receive({ ...microphone, type: 'final', text: '再次确认' });
  assert.equal(submitted.length, 1);
  queue.receive({ ...microphone, startSample: 32000, endSample: 48000, type: 'final', text: '再次确认。' });
  assert.equal(submitted.length, 2);
  const poem = '床前明月光疑是地上霜举头望明月低头思故乡请用两句话解释这首诗描写的场景';
  queue.receive({ ...system, type: 'final', text: poem });
  queue.receive({ ...microphone, type: 'final', text: poem.replace('地上', '底上') });
  assert.equal(submitted.length, 3, 'a long mirrored sentence can have one pronunciation error');
  queue.receive({ ...microphone, type: 'final', text: poem.slice(0, -1) });
  assert.equal(submitted.length, 3, 'a mirrored recording can miss a trailing character');
  queue.receive({ ...microphone, type: 'final', text: poem.replace('两句', '三句') });
  assert.equal(submitted.length, 4, 'numerical differences remain independent');
  queue.receive({ ...microphone, type: 'final', text: poem.replace('描写', '不描写') });
  assert.equal(submitted.length, 5, 'a negation remains independent');
});
