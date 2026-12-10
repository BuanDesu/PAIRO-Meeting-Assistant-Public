const { MODELS } = require('./speech-assets.cjs');
const { RATE, WINDOW, loadSherpa, initializeRecognizer } = require('./sherpa-api.cjs');
const { decodeResult } = require('./speech-decision.cjs');
const { spellingCorrector, wordSettings } = require('./speech-language.cjs');

const MAX_SAMPLES = RATE * 29;
const LEADING_WINDOWS = 10;
const END_PAD = 2560;
const SOURCES = ['system', 'microphone'];
const FINAL_CAPACITY = 3;
const toFloat = pcm => Float32Array.from(pcm, value => value / 32768);

function createSpeechSession({ kind, native, recognizer, vadPath, sources, words, emit }) {
  const online = kind === 'online';
  const correct = kind === 'preview' || words.postprocess ? spellingCorrector(words) : text => text;
  const tracks = new Map();
  const pending = [];
  let job = null, jobIsFinal = false, cancelled = false, paused = false, draining = false;
  try {
    for (const source of sources) tracks.set(source, {
      source, vad: native.createVad(vadPath), prefix: [], window: new Int16Array(WINDOW),
      offset: 0, next: null, origin: null, spoken: null, noise: false, lastStatus: 0,
    });
  } catch (error) {
    for (const track of tracks.values()) track.vad.destroy();
    throw error;
  }

  function preview(track, text, seconds) {
    emit({ type: 'partial', source: track.source, text: text.slice(0, 1000), seconds });
  }
  function finishLater(record, isFinal) {
    jobIsFinal = isFinal;
    job = recognizer.transcribe(toFloat(record.pcm), words.terms)
      .then(result => {
        if (cancelled) return;
        const text = decodeResult(result, correct);
        if (isFinal) sendFinal(record, text);
        else if (record.track.spoken === record.sentence && text) preview(record.track, text, record.seconds);
      }).catch(() => {
        if (!cancelled) {
          emit({ type: 'error', message: '本机整句识别失败，请重新开启语音' });
          cancel();
        }
      }).finally(() => {
        job = null; jobIsFinal = false;
        advance();
      });
  }
  function advance() {
    if (cancelled || job) return;
    if (pending.length) finishLater(pending.shift(), true);
    else if (draining) {
      cancel();
      emit({ type: 'drained' });
    }
  }
  function sendFinal(record, text) {
    emit({
      type: 'final', source: record.track.source, text,
      reason: text ? 'ok' : 'uncertain', trigger: record.trigger,
      startSample: record.startSample, endSample: record.startSample + record.pcm.length,
      ...(text && { pcm: record.pcm.buffer }),
    });
  }
  function finish(track, trigger, endSample = track.next) {
    const sentence = track.spoken;
    if (!sentence) return false;
    track.spoken = null;
    const length = Math.min(sentence.length, Math.max(0, endSample - sentence.startSample));
    const record = { track, trigger, startSample: sentence.startSample, pcm: sentence.audio.slice(0, length) };
    track.prefix.length = 0;
    preview(track, '', 0);
    if (online) {
      try { sendFinal(record, decodeResult(sentence.stream.finish(), correct)); }
      finally { sentence.stream.destroy(); }
    } else {
      pending.push(record);
      if (!paused && pending.length + Number(jobIsFinal) >= FINAL_CAPACITY) {
        paused = true;
        emit({ type: 'capacity' });
      }
      advance();
    }
    return true;
  }
  function append(sentence, pcm) {
    const buffer = pcm.subarray(0, sentence.audio.length - sentence.length);
    sentence.audio.set(buffer, sentence.length);
    sentence.length += buffer.length;
    return sentence.stream?.accept(toFloat(buffer)) || false;
  }
  function acceptWindow(track, startSample) {
    const pcm = track.window;
    const endSample = startSample + pcm.length;
    track.vad.accept(toFloat(pcm));
    const speechEnd = track.vad.segmentEnd();
    if (!track.spoken) {
      track.prefix.push({ startSample, pcm: pcm.slice() });
      if (track.prefix.length > LEADING_WINDOWS) track.prefix.shift();
      if (!track.vad.detected()) {
        track.noise ||= pcm.some(value => Math.abs(value) > 160);
        if (track.noise && endSample - Math.max(track.origin, track.lastStatus) >= RATE * 2.4) {
          track.lastStatus = endSample; track.noise = false;
          emit({ type: 'silence', source: track.source });
        }
        return;
      }
      track.spoken = {
        startSample: track.prefix[0].startSample, audio: new Int16Array(MAX_SAMPLES + WINDOW),
        stream: online ? recognizer.onlineStream(words.terms) : null, length: 0, lastPreview: 0, lastText: '',
      };
      for (const prefix of track.prefix) append(track.spoken, prefix.pcm);
      track.prefix.length = 0;
      track.noise = false;
      return;
    }
    const sentence = track.spoken;
    const updated = append(sentence, pcm);
    if (speechEnd !== null) {
      finish(track, 'silence', Math.min(endSample, track.origin + speechEnd + END_PAD));
      return;
    }
    if (sentence.length >= MAX_SAMPLES) {
      finish(track, 'limit', endSample);
      track.vad.reset(); track.origin = endSample;
      return;
    }
    if (online && updated && sentence.length - sentence.lastPreview >= RATE * 0.16) {
      sentence.lastPreview = sentence.length;
      const text = decodeResult(sentence.stream.text(), correct);
      if (text && sentence.lastText !== text) { sentence.lastText = text; preview(track, text, 0); }
    } else if (kind === 'preview' && !job && !pending.length &&
        sentence.length - sentence.lastPreview >= RATE * 0.8 && pcm.some(value => Math.abs(value) > 64)) {
      sentence.lastPreview = sentence.length;
      finishLater({ track, sentence, pcm: sentence.audio.slice(0, sentence.length), seconds: 0 }, false);
    } else if (kind === 'utterance' && sentence.length - sentence.lastPreview >= RATE * 0.3) {
      sentence.lastPreview = sentence.length;
      preview(track, '', sentence.length / RATE);
    }
  }
  function accept({ source, pcm, startSample, endSample }) {
    if (cancelled || draining) return;
    const track = tracks.get(source);
    if (track.next !== startSample && track.next !== null) {
      // End the captured speech at the gap, without interpolating missing samples.
      commitTrack(track, 'gap');
    }
    track.origin ??= startSample;
    if (track.next !== startSample) track.origin = startSample;
    const samples = new Int16Array(pcm);
    track.next = startSample;
    for (let i = 0; i < samples.length;) {
      const count = Math.min(WINDOW - track.offset, samples.length - i);
      track.window.set(samples.subarray(i, i + count), track.offset);
      track.offset += count; i += count; track.next += count;
      if (track.offset === WINDOW) {
        track.offset = 0;
        acceptWindow(track, track.next - WINDOW);
      }
    }
    if (track.next !== endSample) throw new Error('语音帧样本范围不正确');
  }
  function commitTrack(track, trigger) {
    if (track.spoken && track.offset) append(track.spoken, track.window.subarray(0, track.offset));
    const finished = finish(track, trigger);
    track.offset = 0;
    track.vad.reset(); track.origin = track.next; track.prefix.length = 0;
    return finished;
  }
  function commit() {
    if (cancelled || draining) return false;
    const track = SOURCES.map(source => tracks.get(source)).find(track => track?.spoken);
    return track ? commitTrack(track, 'manual') : false;
  }
  function drain() {
    if (cancelled || draining) return;
    draining = true;
    for (const track of tracks.values()) commitTrack(track, 'drain');
    advance();
  }
  function cancel() {
    if (cancelled) return;
    cancelled = true; pending.length = 0;
    for (const track of tracks.values()) {
      track.spoken?.stream?.destroy();
      track.vad.destroy();
    }
    tracks.clear();
  }
  return { accept, commit, drain, cancel, idle: () => job,
    atCapacity: () => pending.length >= FINAL_CAPACITY + 5 };
}

function serve(port, load = loadSherpa) {
  let session, native, options, recognizer, generation;
  port.on('message', async ({ data }) => {
    const { id, type } = data;
    const reply = result => { if (id) port.postMessage({ id, result }); };
    try {
      if (type === 'shutdown') {
        generation = undefined;
        session?.cancel();
        await session?.idle();
        recognizer?.destroy();
        process.exit(0);
      }
      if (type === 'init') {
        options = data.options;
        native = load(options.enginePath);
        const ready = initializeRecognizer(native, options);
        recognizer = ready.recognizer;
        reply({ provider: ready.provider, fallback: ready.fallback });
        return;
      }
      if (type === 'start') {
        generation = data.generation;
        session?.cancel();
        await session?.idle();
        if (generation !== data.generation) return reply(false);
        const words = wordSettings(data, data.hotwords);
        words.postprocess = options.profile === 'streaming-fast';
        session = createSpeechSession({ kind: MODELS[options.profile].kind, native, recognizer, vadPath: options.vadPath,
          sources: data.sources, words, emit: event => port.postMessage({ ...event, generation: data.generation }) });
        return reply(true);
      }
      if (generation !== data.generation) return reply(false);
      if (type === 'cancel') {
        generation = undefined; session?.cancel();
      } else if (type === 'frames') {
        if (session?.atCapacity()) return reply(false);
        for (const frame of data.frames) session?.accept(frame);
        reply(true);
      } else if (type === 'commit') reply(session?.commit() ?? false);
      else if (type === 'drain') { session?.drain(); reply(true); }
    } catch {
      if (id) port.postMessage({ id, error: '离线语音引擎未能完成操作，请检查组件或重新开启语音' });
    }
  });
}

if (process.parentPort) serve(process.parentPort);
module.exports = { createSpeechSession, serve, MAX_SAMPLES };
