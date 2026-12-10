const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { ENGINE, VAD, MODELS, RELEASE, DEFAULT_SPEECH, migrateSpeech, validateSpeech, downloadSize } = require('./speech-assets.cjs');
const { downloadPinned, extractArchive, fileDigest } = require('./speech-download.cjs');

const SOURCES = ['system', 'microphone'];
const ENGINE_DIRECTORY = 'sherpa-onnx-' + RELEASE;
const MAX_BATCH = 8;
const sessionId = value => typeof value === 'string' && /^[a-f0-9-]{36}$/iu.test(value);
const legacy = /^(?:engine-1\.8\.3|sherpa-onnx-2\.0\.3|work|ggml-(?:tiny|base|small)(?:\.en)?(?:-q[a-z0-9_]+)?\.bin|ggml-silero-v[0-9.]+\.bin)$/iu;
const workerFailure = '离线语音进程已退出，可重新开启语音';

async function ordinaryFile(directory, file) {
  try {
    let location = directory;
    if (!(await fs.lstat(location)).isDirectory()) return null;
    const components = file.split('/');
    for (const part of components.slice(0, -1)) {
      location = path.join(location, part);
      if (!(await fs.lstat(location)).isDirectory()) return null;
    }
    const stat = await fs.lstat(path.join(location, components.at(-1)));
    return stat.isFile() ? stat : null;
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  }
}
async function diskBytes(file) {
  const stat = await fs.lstat(file).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.isFile() ? stat.size : 0;
  let bytes = 0;
  for (const name of await fs.readdir(file).catch(error => error.code === 'ENOENT' ? [] : Promise.reject(error))) {
    bytes += await diskBytes(path.join(file, name));
  }
  return bytes;
}

function createOfflineSpeech(directory, { spawnWorker, platform = process.platform, arch = process.arch, fetchImpl = fetch,
  onEvent = () => {}, onProgress = () => {}, getHotwords = async () => [], threads = Math.max(1, Math.min(4, os.availableParallelism() - 1)) } = {}) {
  const root = path.resolve(directory, 'offline-speech');
  const target = name => path.join(root, name);
  const preference = target('settings.json');
  const supported = platform === 'win32' && arch === 'x64';
  const checksums = new Map();
  let settings = DEFAULT_SPEECH, writing = Promise.resolve(), installing, worker, active, generation = 0;
  let retiring = Promise.resolve(), retiredChild, providerStatus = null, failure = '', disposed = false;
  const partsPath = name => target('parts-' + name);

  async function removeOwned(location) {
    const relative = path.relative(root, location);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('清理路径越界');
    for (const name of checksums.keys()) if (name.startsWith(location + path.sep)) checksums.delete(name);
    await fs.rm(location, { recursive: true, force: true });
  }
  async function verified(directory, spec) {
    const stat = await ordinaryFile(directory, spec.file);
    if (!stat || stat.size !== spec.size) return false;
    const file = path.join(directory, spec.file);
    const key = [stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino, spec.sha256].join(':');
    if (checksums.get(file)?.key !== key) checksums.set(file, { key, ok: await fileDigest(file) === spec.sha256 });
    return checksums.get(file).ok;
  }
  async function ready(name, spec) {
    return (await Promise.all(spec.files.map(file => verified(target(name), file)))).every(Boolean);
  }
  async function legacyEntries() {
    return (await fs.readdir(root)).filter(name => legacy.test(name));
  }
  async function status() {
    const selection = settings;
    const [engineReady, vadReady, old, profiles] = await Promise.all([
      supported && ready(ENGINE_DIRECTORY, ENGINE), supported && ready('vad', VAD), legacyEntries(),
      Promise.all(Object.entries(MODELS).map(async ([profile, spec]) => {
        const { name, description, kind, mode, ram, hardware, speed, license, licenseUrl } = spec;
        return { profile, name, description, kind, mode, ram, hardware, speed, license, licenseUrl,
          ready: Boolean(supported && await ready(profile, spec)),
          diskBytes: await diskBytes(target(profile)) + await diskBytes(partsPath(profile)),
          downloadBytes: downloadSize(spec, selection.mirror),
          cnMirror: Boolean(spec.mirrorFiles || spec.archive?.urls.cn.length || spec.files.every(file => file.urls?.cn.length)),
        };
      })),
    ]);
    const selected = profiles.find(model => model.profile === selection.profile);
    const downloadBytes = supported ? (engineReady ? 0 : downloadSize(ENGINE, selection.mirror)) +
      (vadReady ? 0 : downloadSize(VAD, selection.mirror)) + (selected.ready ? 0 : selected.downloadBytes) : 0;
    return { ready: supported && downloadBytes === 0, supported, settings: selection, profiles, downloadBytes,
      legacyBytes: (await Promise.all(old.map(name => diskBytes(target(name))))).reduce((sum, value) => sum + value, 0),
      legacyPresent: old.length > 0, providerStatus, failure };
  }
  function mutate(operation) {
    if (disposed || active || installing) return Promise.reject(new Error('请先停止语音或等待组件下载完成'));
    const update = writing.catch(() => {}).then(() => {
      if (disposed) throw new Error('离线语音已关闭');
      return operation();
    });
    writing = update;
    return update;
  }
  function configure(value) {
    const next = validateSpeech(value);
    return mutate(async () => {
      await fs.writeFile(preference + '.tmp', JSON.stringify(next), { mode: 0o600 });
      await fs.rename(preference + '.tmp', preference);
      if (['profile', 'language', 'provider'].some(key => settings[key] !== next[key])) await stopWorker();
      settings = next;
      return status();
    });
  }
  async function installComponent(name, spec, mirror, signal) {
    if (await ready(name, spec)) return;
    const downloads = partsPath(name), staging = await fs.mkdtemp(target('staging-'));
    try {
      await fs.mkdir(downloads, { recursive: true });
      if (!(await fs.lstat(downloads)).isDirectory()) throw new Error('离线组件临时目录无效');
      const content = path.join(staging, 'content');
      await fs.mkdir(content);
      const copy = async (base, file) => {
        if (!await verified(base, file)) throw new Error('离线组件内容校验失败');
        const to = path.join(content, file.file);
        await fs.mkdir(path.dirname(to), { recursive: true });
        await fs.copyFile(path.join(base, file.file), to);
      };
      async function collect(files) {
        const total = files.reduce((sum, file) => sum + file.size, 0);
        let completed = 0;
        for (const file of files) {
          const location = path.join(downloads, file.file);
          const onBytes = (received, _size, host) => onProgress({ phase: 'download', component: name,
            received: completed + received, total, host });
          if (!await verified(downloads, file)) {
            await fs.mkdir(path.dirname(location), { recursive: true });
            if (!(await fs.lstat(path.dirname(location))).isDirectory()) throw new Error('离线组件临时目录无效');
            await downloadPinned(file, location, { mirror, signal, fetchImpl, onProgress: onBytes });
          }
          completed += file.size;
        }
        onProgress({ phase: 'verify', component: name, received: completed, total });
      }
      // When a CDN serves the same pinned files individually, its layout can
      // differ from the GitHub release archive while the installed bytes agree.
      const unpack = async () => {
        await collect([spec.archive]);
        const extract = path.join(staging, 'extract');
        await extractArchive(path.join(downloads, spec.archive.file), extract, { signal });
        for (const file of spec.files) await copy(path.join(extract, spec.prefix), file);
      };
      const collectFlat = async () => {
        await collect(spec.mirrorFiles || spec.files);
        for (const file of spec.files) await copy(downloads, file);
      };
      if (!spec.archive) await collectFlat();
      else if (!spec.mirrorFiles || mirror === 'global') await unpack();
      else {
        const [first, fallback] = mirror === 'cn' ? [collectFlat, unpack] : [unpack, collectFlat];
        try { await first(); }
        catch (error) { if (signal.aborted) throw error; await fallback(); }
      }
      signal.throwIfAborted();
      const backup = path.join(staging, 'previous');
      const previous = await fs.rename(target(name), backup).then(() => true, error => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      try { await fs.rename(content, target(name)); }
      catch (error) {
        if (previous) await fs.rename(backup, target(name));
        throw error;
      }
      await removeOwned(downloads);
    } finally { await removeOwned(staging); }
  }
  function install() {
    if (installing) return installing.promise;
    const controller = new AbortController(), previousWrite = writing;
    const promise = (async () => {
      await previousWrite.catch(() => {});
      if (!supported) throw new Error('离线语音组件支持 Windows x64');
      if (disposed || active) throw new Error('请先停止语音');
      const { profile, mirror } = settings;
      try {
        if (!await ready(ENGINE_DIRECTORY, ENGINE) || !await ready('vad', VAD)) await stopWorker();
        for (const [name, spec] of [[ENGINE_DIRECTORY, ENGINE], ['vad', VAD], [profile, MODELS[profile]]]) {
          await installComponent(name, spec, mirror, controller.signal);
        }
        failure = '';
        return status();
      } finally { onProgress({ phase: 'idle' }); }
    })().finally(() => { installing = null; });
    installing = { promise, controller };
    return promise;
  }
  function deleteModel(profile) {
    if (typeof profile !== 'string' || !Object.hasOwn(MODELS, profile)) throw new Error('离线语音模型无效');
    return mutate(async () => {
      if (settings.profile === profile) await stopWorker();
      await removeOwned(target(profile));
      await removeOwned(partsPath(profile));
      return status();
    });
  }
  function cleanLegacy() {
    return mutate(async () => {
      for (const name of await legacyEntries()) await removeOwned(target(name));
      return status();
    });
  }

  function send(instance, type, value = {}) {
    const id = ++instance.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        void stopWorker();
        reject(new Error('离线语音进程响应超时，请重新开启语音'));
      }, type === 'init' ? 90000 : 30000);
      const finish = (error, result) => {
        clearTimeout(timer); instance.requests.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      instance.requests.set(id, finish);
      try { instance.child.postMessage({ ...value, type, id }); }
      catch { finish(new Error(workerFailure)); }
    });
  }
  function stopWorker(immediately = false) {
    const instance = worker;
    worker = null; providerStatus = null;
    if (instance) {
      for (const finish of instance.requests.values()) finish(new Error(workerFailure));
      retiredChild = instance.child;
      const timer = setTimeout(() => instance.child.kill(), 4000);
      instance.exited.then(() => {
        clearTimeout(timer);
        if (retiredChild === instance.child) retiredChild = null;
      });
      if (!immediately) {
        try { instance.child.postMessage({ type: 'shutdown' }); }
        catch { instance.child.kill(); }
      }
      retiring = instance.exited;
    }
    if (immediately) retiredChild?.kill();
    return retiring;
  }
  function startWorker(selection, requestedProvider) {
    const child = spawnWorker();
    const requests = new Map();
    let onExit;
    const exited = new Promise(resolve => { onExit = resolve; });
    const instance = worker = { child, requests, exited, sequence: 0 };
    child.on('message', message => {
      if (worker !== instance) return;
      if (message.id) {
        requests.get(message.id)?.(message.error && new Error(message.error), message.result);
      } else if (active?.generation === message.generation) {
        onEvent({ ...message, session: active.key });
        if (message.type === 'drained') active = null;
      }
    });
    child.once('exit', () => {
      onExit();
      for (const finish of requests.values()) finish(new Error(workerFailure));
      if (worker !== instance) return;
      worker = null; providerStatus = null; failure = workerFailure;
      if (active?.ready) {
        onEvent({ type: 'error', session: active.key, message: workerFailure });
        active = null;
      }
    });
    child.on('error', () => {
      if (worker !== instance) return;
      failure = workerFailure;
      if (active?.ready) {
        onEvent({ type: 'error', session: active.key, message: workerFailure });
        active = null;
      }
      void stopWorker(true);
    });
    const { profile, language } = selection;
    instance.ready = send(instance, 'init', { options: { profile, language, provider: requestedProvider, threads,
      enginePath: target(ENGINE_DIRECTORY), modelPath: target(profile), vadPath: path.join(target('vad'), VAD.files[0].file) } });
    return instance;
  }
  function cancel(key) {
    if (!active || key && active.key !== key) return;
    const current = active;
    active = null;
    try { worker?.child.postMessage({ type: 'cancel', generation: current.generation }); }
    catch { void stopWorker(); }
  }
  async function start(key, sources) {
    if (!sessionId(key) || !Array.isArray(sources) || sources.length < 1 || sources.length > SOURCES.length ||
        new Set(sources).size !== sources.length || !sources.every(source => SOURCES.includes(source))) throw new Error('音频会话格式不正确');
    if (active || installing || disposed) throw new Error('请等待已有语音任务结束');
    const current = active = { key, sources, generation: ++generation, ready: false, sending: false };
    try {
      await writing.catch(() => {});
      await retiring;
      if (active !== current) return false;
      const selection = settings;
      if (!supported || !(await ready(selection.profile, MODELS[selection.profile])) ||
          !(await ready(ENGINE_DIRECTORY, ENGINE)) || !(await ready('vad', VAD))) throw new Error('请先下载所选的离线语音组件');
      const hotwords = selection.useKnowledgeHotwords ? await getHotwords().catch(() => []) : [];
      if (active !== current) return false;
      let instance = worker || startWorker(selection, selection.provider), backend;
      try { backend = await instance.ready; }
      catch (error) {
        if (active !== current) return false;
        await stopWorker();
        if (selection.provider !== 'directml') throw error;
        if (active !== current) return false;
        instance = startWorker(selection, 'cpu');
        instance.ready = instance.ready.then(result => ({ ...result, fallback: 'DirectML 初始化时进程退出' }));
        backend = await instance.ready;
      }
      if (active !== current) return false;
      providerStatus = backend; failure = '';
      if (!await send(instance, 'start', { generation: current.generation, sources, hotwords,
        useKnowledgeHotwords: selection.useKnowledgeHotwords, customHotwords: selection.customHotwords }) || active !== current) return false;
      current.ready = true;
      return backend;
    } catch (error) {
      if (active !== current) return false;
      cancel(key);
      if (worker && !providerStatus) await stopWorker();
      throw error;
    }
  }
  async function frames(key, batch) {
    const current = active;
    if (!current || current.key !== key || !current.ready) return false;
    if (current.sending) throw new Error('语音输入超过队列容量');
    if (!Array.isArray(batch) || !batch.length || batch.length > MAX_BATCH || batch.some(frame =>
      !frame || !current.sources.includes(frame.source) || !(frame.pcm instanceof ArrayBuffer) ||
      frame.pcm.byteLength < 2 || frame.pcm.byteLength > 4096 || frame.pcm.byteLength % 2 ||
      !Number.isSafeInteger(frame.startSample) || frame.startSample < 0 || !Number.isSafeInteger(frame.endSample) ||
      frame.endSample - frame.startSample !== frame.pcm.byteLength / 2)) throw new Error('音频帧格式不正确');
    current.sending = true;
    try { return await send(worker, 'frames', { generation: current.generation, frames: batch }); }
    finally { current.sending = false; }
  }
  function signalSession(key, type) {
    return active?.ready && active.key === key ? send(worker, type, { generation: active.generation }) : false;
  }
  function abandon() {
    cancel();
    installing?.controller.abort();
    void stopWorker(true);
  }
  return {
    status, configure, install, deleteModel, cleanLegacy, start, frames, cancel,
    commit: key => signalSession(key, 'commit'), drain: key => signalSession(key, 'drain'),
    abandon,
    dispose() { disposed = true; abandon(); },
    async initialize() {
      await fs.mkdir(root, { recursive: true });
      for (const entry of await fs.readdir(root, { withFileTypes: true })) {
        if (entry.isDirectory() && /^(?:staging-|download-)[a-zA-Z0-9-]+$/u.test(entry.name)) await removeOwned(target(entry.name));
      }
      try { settings = migrateSpeech(JSON.parse(await fs.readFile(preference, 'utf8'))); }
      catch { /* Older or invalid settings fall back to the new default profile. */ }
    },
  };
}

module.exports = { createOfflineSpeech };
