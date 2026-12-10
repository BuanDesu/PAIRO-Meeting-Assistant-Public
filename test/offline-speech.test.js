import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, mkdir, writeFile, rm, readFile, access } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const { createOfflineSpeech } = require('../electron/offline-speech.cjs');
const { downloadPinned, extractArchive, validateArchiveEntries } = require('../electron/speech-download.cjs');
const { MODELS, VAD, ENGINE, DEFAULT_SPEECH, validateSpeech, downloadSize } = require('../electron/speech-assets.cjs');
const { decodeResult } = require('../electron/speech-decision.cjs');
const { extractHotwords, wordSettings, spellingCorrector, promptHotwords } = require('../electron/speech-language.cjs');
const { WINDOW, RATE, TRAILING, initializeRecognizer } = require('../electron/sherpa-api.cjs');
const { createSpeechSession, serve, MAX_SAMPLES } = require('../electron/speech-worker.cjs');

async function temp(t) {
  const folder = await mkdtemp(path.join(tmpdir(), 'pairo-speech-test-'));
  t.after(async () => {
    assert.equal(path.dirname(folder), path.resolve(tmpdir()));
    assert.match(path.basename(folder), /^pairo-speech-test-/u);
    await rm(folder, { recursive: true, force: true });
  });
  return folder;
}

test('five bilingual profiles, pinned runtime, VAD and strict local settings', () => {
  assert.deepEqual(Object.keys(MODELS), ['streaming-fast', 'streaming-hotwords', 'balanced-sensevoice', 'quality-qwen3', 'ultra-funasr']);
  for (const component of [VAD, ENGINE, ...Object.values(MODELS)]) {
    assert.ok(downloadSize(component, 'global') > 0);
    for (const asset of [...component.files, ...component.mirrorFiles || [], ...component.archive ? [component.archive] : []]) {
      assert.ok(asset.file && Number.isSafeInteger(asset.size) && asset.size > 0);
      assert.match(asset.sha256, /^[a-f0-9]{64}$/u);
      if (asset.urls) for (const url of [...asset.urls.cn, ...asset.urls.global]) assert.equal(new URL(url).protocol, 'https:');
    }
  }
  assert.ok(ENGINE.files.some(file => file.file === 'onnxruntime.dll'));
  assert.equal(DEFAULT_SPEECH.profile, 'streaming-fast');
  assert.equal(DEFAULT_SPEECH.language, 'auto');
  assert.equal(DEFAULT_SPEECH.provider, 'cpu');
  for (const value of [{ profile: '../offline-speech' }, { provider: 'cuda' }, { language: 'ja' },
    { mirror: 'https://test.invalid' }, { useKnowledgeHotwords: 1 }, { customHotwords: 'http://foo' }, { enginePath: 'C:/temp' }]) {
    assert.throws(() => validateSpeech(value), /设置|热词/u);
  }
});

test('downloads resume with Range, restart when ignored and reject unsafe hosts, ranges and hashes', async t => {
  const folder = await temp(t), file = path.join(folder, 'asset');
  const bytes = '0123456789abc';
  const asset = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
    urls: { cn: ['https://hf-mirror.com/test'], global: ['https://github.com/test'] } };
  await writeFile(file + '.part', bytes.slice(0, 5));
  const seen = [], samples = [];
  await downloadPinned(asset, file, { mirror: 'cn', fetchImpl: async (url, options) => {
    seen.push(url);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers.Range, 'bytes=5-');
    if (url.includes('hf-mirror')) return Response.redirect('https://cdn.modelscope.cn/test');
    assert.equal(url, 'https://cdn.modelscope.cn/test');
    return new Response(bytes.slice(5), { status: 206, headers: { 'Content-Range': 'bytes 5-12/13' } });
  }, onProgress: count => samples.push(count) });
  assert.deepEqual(seen, ['https://hf-mirror.com/test', 'https://cdn.modelscope.cn/test']);
  assert.equal(await readFile(file, 'utf8'), bytes);
  assert.ok(samples.includes(5) && samples.at(-1) === bytes.length);
  await writeFile(file + '.part', 'old data');
  await downloadPinned(asset, file, { mirror: 'global', fetchImpl: async (url, options) => {
    assert.equal(url, 'https://github.com/test');
    assert.equal(options.headers.Range, 'bytes=8-');
    return new Response(bytes);
  } });
  assert.equal(await readFile(file, 'utf8'), bytes);
  await assert.rejects(access(file + '.part'));
  await assert.rejects(downloadPinned(asset, file, { fetchImpl: async () => new Response('x'.repeat(bytes.length)) }), /SHA-256/u);
  await assert.rejects(access(file + '.part'));
  await assert.rejects(downloadPinned(asset, file, { fetchImpl: async () => new Response(bytes + 'extra') }), /大小/u);
  await assert.rejects(access(file + '.part'));
  await assert.rejects(downloadPinned(asset, file, { fetchImpl: async () => new Response(bytes.slice(0, 3)) }), /中断/u);
  assert.equal(await readFile(file + '.part', 'utf8'), bytes.slice(0, 3));
  await assert.rejects(downloadPinned(asset, file, { fetchImpl: async () => new Response(
    bytes, { status: 206, headers: { 'Content-Range': 'bytes 0-12/13' } }) }), /范围/u);
  for (const location of ['https://hf-mirror.com.invalid/test', 'http://github.com/test', 'https://user@github.com/test', 'https://github.com:99/test']) {
    await assert.rejects(downloadPinned(asset, file, { fetchImpl: async () => Response.redirect(location) }), /不受支持/u);
  }
});

test('tar.bz2 and zip extraction validate Windows paths and entry types before writing', async t => {
  const folder = await temp(t);
  const safe = 'root/\nroot/file.onnx\n';
  const detail = 'drwxr-xr-x  0 0 0 0 Jan 1 00:00 root/\n-rw-r--r--  0 0 0 7 Jan 1 00:00 root/file.onnx\n';
  for (const name of ['good.tar.bz2', 'good.zip']) {
    const archive = path.join(folder, name), destination = path.join(folder, name + '-out'), calls = [];
    await extractArchive(archive, destination, { run: async args => {
      calls.push(args[0]);
      return args[0] === '-tf' ? safe : args[0] === '-tvf' ? detail : '';
    } });
    assert.deepEqual(calls, ['-tf', '-tvf', '-xf']);
  }
  for (const bad of ['../file.onnx', '/file.onnx', 'C:/outside', 'root/.. /outside', 'root\\outside', 'root/file:stream', 'root/NUL.txt', 'root/file.onnx ']) {
    let extracted = false;
    const target = path.join(folder, 'blocked');
    await assert.rejects(extractArchive(path.join(folder, 'bad.tar.bz2'), target, { run: async args => {
      if (args[0] === '-xf') extracted = true;
      return args[0] === '-tf' ? 'root/\n' + bad + '\n' : detail;
    } }), /不安全路径/u);
    assert.equal(extracted, false);
    await assert.rejects(access(target));
  }
  assert.throws(() => validateArchiveEntries(safe, detail.replace('-rw-', 'lrw-')), /链接/u);
  assert.throws(() => validateArchiveEntries('root/file.onnx\nROOT/FILE.ONNX\n', detail), /路径/u);
});

test('legacy settings migrate and deleting a profile or old cache leaves other profiles intact', async t => {
  const directory = await temp(t), root = path.join(directory, 'offline-speech');
  for (const name of ['engine-1.8.3', 'sherpa-onnx-2.0.3', 'streaming-fast', 'streaming-hotwords', 'parts-streaming-fast']) {
    await mkdir(path.join(root, name), { recursive: true });
    await writeFile(path.join(root, name, 'fixture'), name);
  }
  await writeFile(path.join(root, 'ggml-base-q5_1.bin'), 'legacy');
  await writeFile(path.join(root, 'settings.json'), JSON.stringify({ profile: 'balanced', language: 'zh' }));
  const speech = createOfflineSpeech(directory, { platform: 'win32', arch: 'x64' });
  await speech.initialize();
  const status = await speech.status();
  assert.deepEqual(status.settings, { ...DEFAULT_SPEECH, language: 'zh' });
  assert.equal(status.ready, false);
  assert.ok(status.legacyBytes > 0);
  assert.ok(status.profiles[0].diskBytes > 0);
  assert.equal((await speech.deleteModel('streaming-fast')).profiles[0].diskBytes, 0);
  assert.ok((await speech.cleanLegacy()).legacyBytes === 0);
  await assert.rejects(access(path.join(root, 'engine-1.8.3')));
  await assert.rejects(access(path.join(root, 'sherpa-onnx-2.0.3')));
  await assert.rejects(access(path.join(root, 'ggml-base-q5_1.bin')));
  await access(path.join(root, 'streaming-hotwords', 'fixture'));
  assert.throws(() => speech.deleteModel('../another-app'), /模型/u);
  const selection = { ...DEFAULT_SPEECH, language: 'zh', provider: 'directml', mirror: 'cn' };
  await speech.configure(selection);
  const reopened = createOfflineSpeech(directory);
  await reopened.initialize();
  assert.deepEqual((await reopened.status()).settings, selection);
});

test('SenseVoice rich tags, loop rejection and conservative knowledge term correction', () => {
  assert.equal(decodeResult('<|zh|><|NEUTRAL|>對。<|EMO_UNKNOWN|>'), '对。');
  assert.equal(decodeResult('确认 [API] 状态。'), '确认 [API] 状态。');
  assert.equal(decodeResult('嗯嗯，好的。'), '嗯嗯，好的。');
  assert.equal(decodeResult('Yes.'), 'Yes.');
  for (const value of ['<|BGM|><|Speech|>', '???', '[BLANK_AUDIO] [clock ticking]', '（banging）',
    '谢谢谢谢谢谢谢谢谢谢谢谢', 'repeat the test repeat the test repeat the test repeat the test']) assert.equal(decodeResult(value), '');
  const knowledge = extractHotwords([{ text: '「向量索引」由 MCP、API、AI 和 RAG 测试，调用 mergeResults。 mergeResults 执行四次。' }]);
  for (const term of ['MCP', 'API', 'RAG', '向量索引', 'mergeResults']) assert.ok(knowledge.includes(term), term);
  const settings = validateSpeech({ customHotwords: '向亮索引 => 向量索引\nMCP\n维护窗口' });
  const words = wordSettings(settings, knowledge), correct = spellingCorrector(words);
  assert.equal(correct('用 m c p 查询向亮索引，接入 rag。 rapid 带有 api。'), '用 MCP 查询向量索引，接入 RAG。 rapid 带有 API。');
  assert.equal(words.terms.filter(term => term === 'MCP').length, 1);
  assert.equal(correct('会议内容普通'), '会议内容普通');
  const phonetic = spellingCorrector(wordSettings(settings, ['配置管理']));
  assert.equal(phonetic('请确认配置管里结果。'), '请确认配置管理结果。');
  assert.equal(phonetic('请确认配置惯里结果。'), '请确认配置惯里结果。');
  assert.equal(spellingCorrector(wordSettings(settings, ['配置管理', '配置管礼']))('请确认配置管里结果。'), '请确认配置管里结果。');
  assert.ok(promptHotwords(words.terms).includes('向量索引'));
  assert.deepEqual(wordSettings({ ...settings, useKnowledgeHotwords: false }, knowledge).terms, ['向量索引', 'MCP', '维护窗口']);
});

test('DirectML requires explicit selection and falls back to CPU if unavailable or initialization fails', () => {
  const used = [];
  const native = {
    hasDirectML: () => true,
    createRecognizer: (_, provider) => { used.push(provider); if (provider === 'directml') throw Error(); return {}; },
  };
  assert.equal(initializeRecognizer(native, { provider: 'cpu' }).fallback, '');
  assert.deepEqual(used, ['cpu']);
  assert.deepEqual(initializeRecognizer(native, { provider: 'directml' }), { recognizer: {}, provider: 'cpu', fallback: 'DirectML 初始化失败' });
  assert.deepEqual(used, ['cpu', 'directml', 'cpu']);
  assert.match(initializeRecognizer({ ...native, hasDirectML: () => false }, { provider: 'directml' }).fallback, /不含 DirectML/u);
});

function fakeNative() {
  const native = {
    createVad: () => {
      let time = 0, lastVoice = 0, detected = false, end = null;
      return {
        accept(frame) {
          time += frame.length;
          if (frame.some(value => value > 0.01)) { detected = true; lastVoice = time; }
          else if (detected && time - lastVoice >= RATE * TRAILING) { detected = false; end = lastVoice; }
        },
        detected: () => detected, segmentEnd() { const current = end; end = null; return current; },
        reset() { time = 0; detected = false; end = null; }, destroy() {},
      };
    },
    createRecognizer: () => ({ onlineStream: () => ({
      accept: () => true, text: () => '预览', finish: () => '整句结果', destroy() {},
    }) }),
  };
  return native;
}
const wordList = { terms: [], aliases: new Map() };
function fixtureFrames() {
  const clocks = { system: 0, microphone: 0 };
  return (seconds, voice, accept, source = 'system') => {
    for (let i = 0; i < Math.ceil(seconds * RATE / WINDOW); i++) {
      const startSample = clocks[source];
      clocks[source] += WINDOW;
      accept({ source, startSample, endSample: clocks[source], pcm: new Int16Array(WINDOW).fill(voice ? 1000 : 0).buffer });
    }
  };
}
test('real-time session preserves 25–29 second utterances and commits one preferred buffered source', () => {
  const native = fakeNative(), events = [], frames = fixtureFrames();
  const session = createSpeechSession({ kind: 'online', native, recognizer: native.createRecognizer(), sources: ['system', 'microphone'],
    words: wordList, emit: event => events.push(event) });
  const finals = () => events.filter(event => event.type === 'final');
  for (let i = 0; i < 4; i++) { frames(5.8, true, session.accept); frames(0.9, false, session.accept); }
  assert.equal(finals().length, 0);
  assert.equal(events.find(event => event.type === 'partial').text, '预览');
  frames(0.5, false, session.accept);
  assert.equal(finals().length, 1);
  assert.ok(finals()[0].endSample - finals()[0].startSample > RATE * 25);
  assert.equal(finals()[0].trigger, 'silence');
  frames(3, true, session.accept, 'microphone'); frames(3, true, session.accept);
  assert.equal(session.commit(), true);
  assert.equal(finals().at(-1).source, 'system');
  assert.equal(finals().at(-1).trigger, 'manual');
  assert.equal(session.commit(), true);
  assert.equal(finals().at(-1).source, 'microphone');
  assert.equal(session.commit(), false);
  frames(31, true, session.accept);
  assert.equal(finals().at(-1).trigger, 'limit');
  assert.ok(finals().at(-1).pcm.byteLength / 2 <= MAX_SAMPLES + WINDOW);
  session.cancel();
  frames(2, false, session.accept);
  assert.equal(finals().length, 4);
});

test('heavy recognition drains accepted finals and a cancelled async preview cannot cross generations', async () => {
  const native = fakeNative(), running = [];
  native.createRecognizer = () => ({ transcribe: (_pcm, terms) => new Promise(resolve => running.push({ resolve, terms })) });
  const port = new EventEmitter(), events = [];
  port.postMessage = value => events.push(value);
  serve(port, () => native);
  const post = data => port.emit('message', { data });
  const tick = () => new Promise(resolve => setImmediate(resolve));
  const key = randomUUID();
  const frames = fixtureFrames();
  post({ type: 'init', id: 1, options: { ...DEFAULT_SPEECH, profile: 'balanced-sensevoice' } });
  const start = generation => post({ type: 'start', id: generation, generation, sources: ['system'], customHotwords: 'MCP',
    useKnowledgeHotwords: true, hotwords: ['RAG'], key });
  start(2); await tick();
  const frame = generation => value => post({ type: 'frames', generation, frames: [value] });
  frames(2, true, frame(2));
  assert.equal(running.length, 1, 'one simulated preview remains in flight');
  assert.deepEqual(running[0].terms, ['MCP', 'RAG']);
  post({ type: 'cancel', generation: 2 });
  start(3);
  running.shift().resolve('Cancelled preview');
  await tick();
  assert.equal(events.some(event => event.generation === 2), false);
  frames(0.5, true, frame(2));
  for (let i = 0; i < 3; i++) { frames(0.6, true, frame(3)); frames(1.4, false, frame(3)); }
  assert.ok(events.some(event => event.type === 'capacity'));
  post({ type: 'drain', id: 4, generation: 3 });
  for (let i = 0; i < 3; i++) { running.shift().resolve('通过'); await tick(); }
  assert.equal(events.filter(event => event.type === 'final' && event.generation === 3).length, 3);
  assert.equal(events.at(-1).type, 'drained');
});

test('worklet emits bounded gapless 96 ms PCM frames, retains quiet samples and supports flush', async () => {
  let Processor, name; const frames = [];
  const context = {
    sampleRate: 48000, currentFrame: 480,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage: data => frames.push(data) }; } },
    registerProcessor: (id, value) => { name = id; Processor = value; },
  };
  vm.runInNewContext(await readFile(new URL('../src/voice-worklet.js', import.meta.url), 'utf8'), context);
  assert.equal(name, 'pairo-voice-chunks');
  const processor = new Processor();
  for (let i = 0; i < 85; i++) {
    processor.process([[new Float32Array(128).fill(i < 20 ? 0.0007 : 0.1)]], [[]]);
    context.currentFrame += 128;
  }
  processor.port.onmessage({ data: { type: 'flush', id: 7 } });
  const [first, second, last, ack] = frames;
  assert.equal(first.startSample, 160);
  assert.equal(first.endSample, second.startSample);
  assert.equal(second.endSample, last.startSample);
  assert.equal(first.pcm.byteLength, 3072);
  assert.ok(last.pcm.byteLength < first.pcm.byteLength);
  assert.ok(new Int16Array(first.pcm)[30] > 0, 'quiet onset is retained for the native pre-roll');
  assert.equal(ack.id, 7);
  for (let i = 0; i < 450; i++) processor.process([[new Float32Array(128)]], [[]]);
  assert.equal(frames.filter(event => event.type === 'frame').length, 8);
  assert.equal(frames.filter(event => event.type === 'overflow').length, 1);
});
