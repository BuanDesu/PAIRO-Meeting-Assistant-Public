const path = require('node:path');
const { MODELS, RELEASE } = require('./speech-assets.cjs');
const { promptHotwords } = require('./speech-language.cjs');

const RATE = 16000;
const WINDOW = 512;
const TRAILING = 1.25;

// Bind only inside the utility process. The dependency is loaded by absolute
// path first so Windows resolves the C API against the pinned ONNX Runtime.
function loadSherpa(enginePath) {
  const koffi = require('koffi');
  const layout = cLayouts(koffi);
  const runtime = koffi.load(path.join(enginePath, 'onnxruntime.dll'));
  const library = koffi.load(path.join(enginePath, 'sherpa-onnx-c-api.dll'));
  const ptr = 'void *', int = 'int32_t', wave = 'const float *', str = 'str';
  const bind = (name, result, args = []) => library.func('SherpaOnnx' + name, result, args);
  if (bind('GetVersionStr', str)() !== RELEASE) throw new Error('离线语音引擎版本不匹配');
  const api = {
    createOnline: bind('CreateOnlineRecognizer', ptr, [koffi.pointer(layout.online)]),
    createOffline: bind('CreateOfflineRecognizer', ptr, [koffi.pointer(layout.offline)]),
    destroyOnline: bind('DestroyOnlineRecognizer', 'void', [ptr]),
    destroyOffline: bind('DestroyOfflineRecognizer', 'void', [ptr]),
    createOnlineStream: bind('CreateOnlineStream', ptr, [ptr]),
    createHotwordStream: bind('CreateOnlineStreamWithHotwords', ptr, [ptr, str]),
    createOfflineStream: bind('CreateOfflineStream', ptr, [ptr]),
    destroyOnlineStream: bind('DestroyOnlineStream', 'void', [ptr]),
    destroyOfflineStream: bind('DestroyOfflineStream', 'void', [ptr]),
    acceptOnline: bind('OnlineStreamAcceptWaveform', 'void', [ptr, int, wave, int]),
    acceptOffline: bind('AcceptWaveformOffline', 'void', [ptr, int, wave, int]),
    onlineReady: bind('IsOnlineStreamReady', int, [ptr, ptr]),
    decodeOnline: bind('DecodeOnlineStream', 'void', [ptr, ptr]),
    decodeOffline: bind('DecodeOfflineStream', 'void', [ptr, ptr]),
    finishOnline: bind('OnlineStreamInputFinished', 'void', [ptr]),
    setOption: bind('OfflineStreamSetOption', 'void', [ptr, str, str]),
    onlineResult: bind('GetOnlineStreamResult', ptr, [ptr, ptr]),
    offlineResult: bind('GetOfflineStreamResult', ptr, [ptr]),
    releaseOnlineResult: bind('DestroyOnlineRecognizerResult', 'void', [ptr]),
    releaseOfflineResult: bind('DestroyOfflineRecognizerResult', 'void', [ptr]),
    createVad: bind('CreateVoiceActivityDetector', ptr, [koffi.pointer(layout.vad), 'float']),
    destroyVad: bind('DestroyVoiceActivityDetector', 'void', [ptr]),
    acceptVad: bind('VoiceActivityDetectorAcceptWaveform', 'void', [ptr, wave, int]),
    vadDetected: bind('VoiceActivityDetectorDetected', int, [ptr]),
    vadEmpty: bind('VoiceActivityDetectorEmpty', int, [ptr]),
    vadFront: bind('VoiceActivityDetectorFront', ptr, [ptr]),
    vadPop: bind('VoiceActivityDetectorPop', 'void', [ptr]),
    releaseSegment: bind('DestroySpeechSegment', 'void', [ptr]),
    resetVad: bind('VoiceActivityDetectorReset', 'void', [ptr]),
  };
  function hasDirectML() {
    try { runtime.func('OrtSessionOptionsAppendExecutionProvider_DML', ptr, [ptr, int]); return true; }
    catch { return false; }
  }
  function createVad(model) {
    const handle = api.createVad({ silero_vad: { model, threshold: 0.35, min_speech_duration: 0.12,
      min_silence_duration: TRAILING, window_size: WINDOW, max_speech_duration: 40 },
    sample_rate: RATE, num_threads: 1, provider: 'cpu' }, 35);
    if (!handle) throw new Error('无法初始化 Silero VAD');
    return {
      accept: frame => api.acceptVad(handle, frame, frame.length),
      detected: () => Boolean(api.vadDetected(handle)),
      segmentEnd() {
        if (api.vadEmpty(handle)) return null;
        const pointer = api.vadFront(handle);
        try {
          const { start, n } = koffi.decode(pointer, layout.segment);
          return start + n;
        } finally {
          api.releaseSegment(pointer); api.vadPop(handle);
        }
      },
      reset: () => api.resetVad(handle),
      destroy: () => api.destroyVad(handle),
    };
  }
  function createRecognizer({ profile, language, modelPath, threads }, provider) {
    const online = MODELS[profile].kind === 'online', zipformer = profile === 'streaming-hotwords';
    const config = {
      feat_config: { sample_rate: RATE, feature_dim: 80 },
      model_config: { ...modelOptions(profile, modelPath, language), num_threads: threads, provider },
      decoding_method: zipformer ? 'modified_beam_search' : 'greedy_search',
      max_active_paths: 4, hotwords_score: 1.5,
    };
    const handle = (online ? api.createOnline : api.createOffline)(config);
    if (!handle) throw new Error('无法初始化离线语音模型');
    function result(stream) {
      const pointer = online ? api.onlineResult(handle, stream) : api.offlineResult(stream);
      if (!pointer) return '';
      try { return koffi.decode(pointer, layout.result).text; }
      finally { (online ? api.releaseOnlineResult : api.releaseOfflineResult)(pointer); }
    }
    return {
      destroy: () => (online ? api.destroyOnline : api.destroyOffline)(handle),
      onlineStream(words) {
        const hotwords = zipformer && words.length ? words.join('/') : '';
        const stream = hotwords ? api.createHotwordStream(handle, hotwords) : api.createOnlineStream(handle);
        if (!stream) throw new Error('无法创建语音流');
        function accept(frame) {
          api.acceptOnline(stream, RATE, frame, frame.length);
          let decoded = false;
          while (api.onlineReady(handle, stream)) { api.decodeOnline(handle, stream); decoded = true; }
          return decoded;
        }
        return {
          accept, text: () => result(stream),
          finish() {
            accept(new Float32Array(8800));
            api.finishOnline(stream);
            while (api.onlineReady(handle, stream)) api.decodeOnline(handle, stream);
            return result(stream);
          },
          destroy: () => api.destroyOnlineStream(stream),
        };
      },
      async transcribe(audio, words) {
        const stream = api.createOfflineStream(handle);
        if (!stream) throw new Error('无法创建整句语音流');
        try {
          if (profile === 'quality-qwen3' || profile === 'ultra-funasr') {
            if (language !== 'auto') api.setOption(stream, 'language', language === 'zh' ? 'Chinese' : 'English');
            const hotwords = promptHotwords(words);
            if (hotwords) api.setOption(stream, 'hotwords', hotwords);
          }
          api.acceptOffline(stream, RATE, audio, audio.length);
          await new Promise((resolve, reject) => api.decodeOffline.async(handle, stream, error => error ? reject(error) : resolve()));
          return result(stream);
        } finally { api.destroyOfflineStream(stream); }
      },
    };
  }
  return { hasDirectML, createRecognizer, createVad };
}

function modelOptions(profile, root, language) {
  const f = name => path.join(root, name);
  switch (profile) {
    case 'streaming-fast':
      return { paraformer: { encoder: f('encoder.int8.onnx'), decoder: f('decoder.int8.onnx') }, tokens: f('tokens.txt') };
    case 'streaming-hotwords':
      return { transducer: { encoder: f('encoder-epoch-99-avg-1.int8.onnx'), decoder: f('decoder-epoch-99-avg-1.onnx'),
        joiner: f('joiner-epoch-99-avg-1.int8.onnx') }, tokens: f('tokens.txt'), modeling_unit: 'cjkchar+bpe', bpe_vocab: f('bpe.vocab') };
    case 'balanced-sensevoice':
      return { sense_voice: { model: f('model.int8.onnx'), language, use_itn: 1 }, tokens: f('tokens.txt') };
    case 'quality-qwen3':
      return { qwen3_asr: { conv_frontend: f('conv_frontend.onnx'), encoder: f('encoder.int8.onnx'),
        decoder: f('decoder.int8.onnx'), tokenizer: f('tokenizer'), max_total_len: 512, max_new_tokens: 192, temperature: 0, top_p: 0.8, seed: 42 } };
    case 'ultra-funasr':
      return { funasr_nano: { encoder_adaptor: f('encoder_adaptor.int8.onnx'), llm: f('llm.int8.onnx'),
        embedding: f('embedding.int8.onnx'), tokenizer: f('Qwen3-0.6B'), max_new_tokens: 192, temperature: 0, top_p: 0.8, seed: 42, itn: 1 } };
  }
  throw new Error('离线语音模型无效');
}

function initializeRecognizer(native, options) {
  if (options.provider === 'directml') {
    if (!native.hasDirectML()) {
      return { recognizer: native.createRecognizer(options, 'cpu'), provider: 'cpu', fallback: '当前官方共享库不含 DirectML 执行后端' };
    }
    try {
      return { recognizer: native.createRecognizer(options, 'directml'), provider: 'directml', fallback: '' };
    } catch {
      return { recognizer: native.createRecognizer(options, 'cpu'), provider: 'cpu', fallback: 'DirectML 初始化失败' };
    }
  }
  return { recognizer: native.createRecognizer(options, 'cpu'), provider: 'cpu', fallback: '' };
}

function cLayouts(koffi) {
  // Windows x64, sherpa-onnx v2.0.4 c-api.h. Unused members still take space.
  const s = fields => koffi.struct(fields);
  const str = 'str', int = 'int32_t', float = 'float', ptr = 'void *';
  const file = s({ model: str });
  const kaldi = s({ model_dir: str });
  const encDec = s({ encoder: str, decoder: str });
  const transducer = s({ encoder: str, decoder: str, joiner: str });
  const feat = s({ sample_rate: int, feature_dim: int });
  const fst = s({ graph: str, max_active: int });
  const replacer = s({ dict_dir: str, lexicon: str, rule_fsts: str });
  const onlineModel = s({
    transducer, paraformer: encDec, zipformer2_ctc: file, tokens: str, num_threads: int, provider: str,
    debug: int, model_type: str, modeling_unit: str, bpe_vocab: str, tokens_buf: str, tokens_buf_size: int,
    nemo_ctc: file, t_one_ctc: file, kaldi,
  });
  const online = s({
    feat_config: feat, model_config: onlineModel, decoding_method: str, max_active_paths: int,
    enable_endpoint: int, rule1_min_trailing_silence: float, rule2_min_trailing_silence: float,
    rule3_min_utterance_length: float, hotwords_file: str, hotwords_score: float, ctc_fst_decoder_config: fst,
    rule_fsts: str, rule_fars: str, blank_penalty: float, hotwords_buf: str, hotwords_buf_size: int, hr: replacer,
  });
  const offlineModel = s({
    transducer, paraformer: file, nemo_ctc: file,
    whisper: s({ encoder: str, decoder: str, language: str, task: str, tail_paddings: int,
      enable_token_timestamps: int, enable_segment_timestamps: int }),
    tdnn: file, tokens: str, num_threads: int, debug: int, provider: str, model_type: str, modeling_unit: str,
    bpe_vocab: str, telespeech_ctc: str, sense_voice: s({ model: str, language: str, use_itn: int }),
    moonshine: s({ preprocessor: str, encoder: str, uncached_decoder: str, cached_decoder: str, merged_decoder: str }),
    fire_red_asr: encDec, dolphin: file, zipformer_ctc: file,
    canary: s({ encoder: str, decoder: str, src_lang: str, tgt_lang: str, use_pnc: int }),
    wenet_ctc: file, omnilingual: file, medasr: file,
    funasr_nano: s({ encoder_adaptor: str, llm: str, embedding: str, tokenizer: str, system_prompt: str,
      user_prompt: str, max_new_tokens: int, temperature: float, top_p: float, seed: int, language: str, itn: int, hotwords: str }),
    fire_red_asr_ctc: file,
    qwen3_asr: s({ conv_frontend: str, encoder: str, decoder: str, tokenizer: str, max_total_len: int,
      max_new_tokens: int, temperature: float, top_p: float, seed: int, hotwords: str }),
    cohere_transcribe: s({ encoder: str, decoder: str, language: str, use_punct: int, use_itn: int }),
    w2v_bert_ctc: file, kaldi,
  });
  const offline = s({
    feat_config: feat, model_config: offlineModel, lm_config: s({ model: str, scale: float }), decoding_method: str,
    max_active_paths: int, hotwords_file: str, hotwords_score: float, rule_fsts: str, rule_fars: str,
    blank_penalty: float, hr: replacer, ctc_fst_decoder_config: fst,
  });
  const vadModel = s({ model: str, threshold: float, min_silence_duration: float, min_speech_duration: float,
    window_size: int, max_speech_duration: float });
  const vad = s({ silero_vad: vadModel, sample_rate: int, num_threads: int, provider: str, debug: int, ten_vad: vadModel });
  const segment = s({ start: int, samples: ptr, n: int });
  // The result's first member is text in both result types, so only the prefix is read.
  const result = s({ text: str });
  for (const [layout, bytes] of [[online, 280], [offline, 640], [vad, 88], [segment, 24]]) {
    if (koffi.sizeof(layout) !== bytes) throw new Error('离线语音 C API 布局不匹配');
  }
  return { online, offline, vad, segment, result };
}

module.exports = { loadSherpa, initializeRecognizer, RATE, WINDOW, TRAILING };
