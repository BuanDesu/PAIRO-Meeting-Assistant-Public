const RELEASE = '2.0.4';
const GITHUB = 'https://github.com/k2-fsa/sherpa-onnx/releases/download/';
const FUNASR_LICENSE = 'https://github.com/modelscope/FunASR/blob/main/MODEL_LICENSE';

const pinned = (file, size, sha256) => ({ file, size, sha256 });
const from = (file, size, sha256, global, cn = []) => ({ ...pinned(file, size, sha256), urls: { global, cn } });
function hf(owner, repo, revision, files) {
  const location = owner + '/' + repo + '/resolve/' + revision + '/';
  return files.map(({ file, size, sha256 }) => from(file, size, sha256,
    ['https://huggingface.co/' + location + file], ['https://hf-mirror.com/' + location + file]));
}
function archive(name, tag, size, sha256, files, cn, prefix = name) {
  return { files, prefix, archive: from(name + '.tar.bz2', size, sha256,
    [GITHUB + tag + '/' + name + '.tar.bz2'], cn) };
}

const engineName = 'sherpa-onnx-v' + RELEASE + '-win-x64-shared-MT-Release-no-tts-lib';
const ENGINE = archive(engineName, 'v' + RELEASE,
  8477986, 'cb82aa455d4058ab68b64ba0db79f35aabc407c93b679608116555ea1b6a18ae', [
    pinned('sherpa-onnx-c-api.dll', 5258240, '7040c4df0b2ef8aceed05e63e5ed97fc23377122b84a6b86798695f879dac57e'),
    pinned('onnxruntime.dll', 17799168, '7f66f939a881baf4f46a2216496798edf4a1429878b646d12674aa62f27d8a25'),
    pinned('onnxruntime_providers_shared.dll', 104960, '551d0e1fe4c227d8542314ba718d52f4379e0c7bfe729a37c59833a884e27b4d'),
  ], [], engineName + '/lib');
const VAD = { files: [from('silero_vad.onnx', 643854, '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
  [GITHUB + 'asr-models/silero_vad.onnx'],
  ['https://hf-mirror.com/daxpatel235/silero-vad/resolve/9fb702e5ee31d8950ad223300c05a9137f0d461c/silero_vad.onnx'])] };

const paraformer = hf('csukuangfj', 'sherpa-onnx-streaming-paraformer-bilingual-zh-en', '8e40c43232a1c5c66c82111efc5820d3accca11b', [
  pinned('encoder.int8.onnx', 165462184, '81a70226a8934e6ed92aa1d4fc486b428b5398e2f2619ed4897b7294cab90e9a'),
  pinned('decoder.int8.onnx', 71664561, 'f3cca9f77bb9d93c8fcbfb63ae617b6b1ee96818df3aa3b151c40658fe38594f'),
  pinned('tokens.txt', 75756, '59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6'),
]);
const zipformer = hf('csukuangfj', 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20', '98590b7ed6443e77b714204da2757d75e1a642f4', [
  pinned('encoder-epoch-99-avg-1.int8.onnx', 181895032, '8fa764187a261844f859d7143ebaa563af5d10adfece4c18a8f414c88cba2a9b'),
  pinned('decoder-epoch-99-avg-1.onnx', 13876452, '2e3b5ec371f8899ee6acd829fd753ba45772df57a91bdf37cde3136354e7db7d'),
  pinned('joiner-epoch-99-avg-1.int8.onnx', 3228404, '1ed689c5ed19dbaa725d9d191bb4822b5f4855a39e1ffd28cbc1f340d25b2ee0'),
  pinned('tokens.txt', 56317, 'a8e0e4ec53810e433789b54a5c0134a7eaa2ffca595a6334d54c00da858841d3'),
  pinned('bpe.vocab', 12564, 'd0b642f3a2eacd5fadefdeff9e0e1358cab729647cbb7fe58cf738e1f7407029'),
]);
const senseName = 'sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17';
const sense = archive(senseName, 'asr-models', 163002883, '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e', [
  pinned('model.int8.onnx', 239233841, 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51'),
  pinned('tokens.txt', 315894, 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc'),
], ['https://hf-mirror.com/onemira/sense-voice-zh-en-ja-ko-yue-onnx/resolve/ece29b895ad868aecdbfd5ba605bd79cd82cf6c4/' + senseName + '.tar.bz2']);
const qwen = archive('sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25', 'asr-models',
  878702423, '393f8a14e2f5fb96746aaab342997a40641001fbd5bf9592a080a8329178ee96', [
    pinned('conv_frontend.onnx', 44148281, 'd22dc4423e0940e49884e903d2ea2f7e5567c14fc1aed97e4e26d6b8f208ef9e'),
    pinned('encoder.int8.onnx', 182491662, '60748d3e6744a57c9c91e1b17424a6c2990567e8adceb0783940c03ed98fa9d9'),
    pinned('decoder.int8.onnx', 755914231, '4f6885be5959ae26af3089d38ee7972c5fafbeeb1cf8d5e76eab6d8b61ca5771'),
    pinned('tokenizer/merges.txt', 1671853, '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5'),
    pinned('tokenizer/tokenizer_config.json', 12487, '4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c'),
    pinned('tokenizer/vocab.json', 2776833, 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910'),
  ], []);
qwen.mirrorFiles = hf('csukuangfj2', 'sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25',
  '68818b2313fe77bd06f6a7c5068ff3ef59d02b8a', qwen.files);
const qwenModelScope = 'https://modelscope.cn/models/zengshuishui/Qwen3-ASR-onnx/resolve/master/';
for (const file of qwen.mirrorFiles) {
  if (file.file === 'conv_frontend.onnx') file.urls.cn.unshift(qwenModelScope + 'model_0.6B/' + file.file);
  else if (file.file.startsWith('tokenizer/')) file.urls.cn.unshift(qwenModelScope + file.file);
}
const nano = archive('sherpa-onnx-funasr-nano-int8-2025-12-30', 'asr-models',
  841730611, 'eb43d7ccc2e86b243f6a03b7df361033dda66db9523d1a92bf6aca2b50c9476b', [
    pinned('embedding.int8.onnx', 155583106, 'a05d2816e284fcca29a5dccb2c14b9edeb638fd983a84cd4a447248889b6a408'),
    pinned('encoder_adaptor.int8.onnx', 238277200, 'd0246c823f2c34133ae0efee395d8a189c8f92643e3432f866939ee34d34492c'),
    pinned('llm.int8.onnx', 600339316, '7f0c5a508b41474b1b1ec1cdbdefafd2cf8b3642c6915a0a425265b7b7d2c960'),
    pinned('Qwen3-0.6B/merges.txt', 1671853, '8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5'),
    pinned('Qwen3-0.6B/tokenizer.json', 11422654, 'aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4'),
    pinned('Qwen3-0.6B/vocab.json', 2776833, 'ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910'),
  ], []);

const MODELS = Object.freeze({
  'streaming-fast': { files: paraformer, name: '快速 · Streaming Paraformer INT8', kind: 'online',
    description: '默认档，适合实时问答和中英混读。', mode: '原生流式 · 术语纠偏',
    ram: '约 0.4–0.7 GiB', hardware: '4 核 CPU · 8 GB 系统内存', speed: '参考首字约 0.67 秒音频',
    license: 'FunASR MODEL_LICENSE（转换仓标注 Apache-2.0）', licenseUrl: FUNASR_LICENSE },
  'streaming-hotwords': { files: zipformer, name: '热词 · Streaming Zipformer INT8', kind: 'online',
    description: '适合技术术语密集的讨论，使用带热词权重的束搜索。', mode: '原生流式 · 解码热词',
    ram: '约 0.4–0.7 GiB', hardware: '4 核 CPU · 8 GB 系统内存', speed: '参考首字约 0.77 秒音频',
    license: 'Apache-2.0', licenseUrl: 'https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20' },
  'balanced-sensevoice': { ...sense, name: '均衡 · SenseVoiceSmall INT8', kind: 'preview',
    description: '适合需要标点、数字规范化和中英混读的会议。', mode: '整句识别 · 约 0.8 秒重识别预览',
    ram: '约 0.5–0.9 GiB', hardware: '4–6 核 CPU · 8 GB 系统内存', speed: '参考 18 秒句定稿约 0.31 秒',
    license: 'FunASR MODEL_LICENSE', licenseUrl: FUNASR_LICENSE },
  'quality-qwen3': { ...qwen, name: '精确 · Qwen3-ASR-0.6B INT8', kind: 'utterance',
    description: '适合长句和复杂混读。收音时手机显示时长。', mode: '整句精修 · 提示热词',
    ram: '约 1.8–2.6 GiB', hardware: '6–8 核 CPU · 16 GB 系统内存', speed: '参考 18 秒句定稿约 2.3 秒',
    license: 'Apache-2.0', licenseUrl: 'https://huggingface.co/Qwen/Qwen3-ASR-0.6B' },
  'ultra-funasr': { ...nano, name: '高配 · Fun-ASR-Nano-2512 INT8', kind: 'utterance',
    description: '适合密集术语和多口音场景。收音时手机显示时长。', mode: '整句精修 · 提示热词',
    ram: '约 1.3–2.2 GiB', hardware: '6–8 核 CPU · 16 GB 系统内存', speed: '参考 18 秒句定稿约 2.1 秒',
    license: 'FunASR MODEL_LICENSE', licenseUrl: FUNASR_LICENSE },
});
const DEFAULT_SPEECH = Object.freeze({
  profile: 'streaming-fast', language: 'auto', provider: 'cpu', mirror: 'auto', useKnowledgeHotwords: true, customHotwords: '',
});
const LEGACY_PROFILES = new Set(['quality', 'balanced', 'light']);
const TERM = /^[\p{Script=Han}A-Za-z0-9][\p{Script=Han}A-Za-z0-9._+-]*(?: +[\p{Script=Han}A-Za-z0-9][\p{Script=Han}A-Za-z0-9._+-]*)?$/u;

function validateSpeech(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !Object.hasOwn(DEFAULT_SPEECH, key))) throw new Error('离线语音设置不正确');
  const next = { ...DEFAULT_SPEECH, ...value };
  if (typeof next.profile !== 'string' || !Object.hasOwn(MODELS, next.profile) || !['auto', 'zh', 'en'].includes(next.language) ||
      !['cpu', 'directml'].includes(next.provider) || !['auto', 'cn', 'global'].includes(next.mirror) ||
      typeof next.useKnowledgeHotwords !== 'boolean' || typeof next.customHotwords !== 'string' || next.customHotwords.length > 3000) {
    throw new Error('离线语音设置不正确');
  }
  const entries = next.customHotwords.normalize('NFKC').split(/[\r\n,，]+/u).map(term => term.trim()).filter(Boolean);
  if (entries.length > 80 || entries.some(entry => {
    const parts = entry.split('=>').map(term => term.trim());
    return parts.length > 2 || parts.some(term => term.length > 40 || !TERM.test(term));
  })) throw new Error('自定义热词需要每行一个词，可用“同音写法 => 术语”，最多 80 条');
  next.customHotwords = entries.join('\n');
  return next;
}
function migrateSpeech(value) {
  if (!LEGACY_PROFILES.has(value?.profile)) return validateSpeech(value);
  const language = ['auto', 'zh', 'en'].includes(value.language) ? value.language : DEFAULT_SPEECH.language;
  return validateSpeech({ ...DEFAULT_SPEECH, language });
}
const downloadSize = (spec, mirror) => spec.mirrorFiles && mirror === 'cn'
  ? spec.mirrorFiles.reduce((size, file) => size + file.size, 0)
  : spec.archive?.size ?? spec.files.reduce((size, file) => size + file.size, 0);

module.exports = { RELEASE, ENGINE, VAD, MODELS, DEFAULT_SPEECH, TERM, validateSpeech, migrateSpeech, downloadSize };
