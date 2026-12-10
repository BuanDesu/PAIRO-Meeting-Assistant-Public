const fs = require('node:fs/promises');
const { createReadStream } = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');

const exactHosts = new Set(['github.com', 'huggingface.co', 'modelscope.cn', 'hf-mirror.com']);
const hostSuffixes = ['.githubusercontent.com', '.hf.co', '.huggingface.co', '.modelscope.cn', '.hf-mirror.com'];
const redirects = new Set([301, 302, 303, 307, 308]);

function downloadUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !(exactHosts.has(url.hostname) || hostSuffixes.some(suffix => url.hostname.endsWith(suffix)))) {
    throw new Error('离线组件下载地址不受支持');
  }
  return url;
}

async function requestAsset(url, offset, signal, fetchImpl) {
  const headers = { 'Accept-Encoding': 'identity' };
  if (offset) headers.Range = 'bytes=' + offset + '-';
  for (let i = 0; i < 8; i++) {
    const destination = downloadUrl(url);
    const response = await fetchImpl(destination.href, { redirect: 'manual', cache: 'no-store', headers, signal });
    if (!redirects.has(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error('离线组件下载跳转无效');
    url = new URL(location, destination).href;
  }
  throw new Error('离线组件下载跳转次数过多');
}

async function fileDigest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function partSize(file, limit) {
  try {
    const stat = await fs.lstat(file);
    if (stat.isFile() && stat.nlink === 1 && stat.size <= limit) return stat.size;
    await fs.rm(file, { force: true });
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return 0;
}

function responseBounds(response, offset, total) {
  if (!response.body || ![200, 206].includes(response.status) ||
      ![null, 'identity'].includes(response.headers.get('content-encoding'))) {
    throw new Error('离线组件下载失败，请检查下载线路');
  }
  if (response.status === 200) return { from: 0, end: total };
  const range = /^bytes (\d+)-(\d+)\/(\d+)$/u.exec(response.headers.get('content-range') || '');
  if (!range || Number(range[1]) !== offset || Number(range[3]) !== total ||
      Number(range[2]) >= total || Number(range[2]) < offset) {
    throw new Error('离线组件断点响应范围不正确');
  }
  return { from: offset, end: Number(range[2]) + 1 };
}

async function downloadPinned(asset, file, { fetchImpl = fetch, mirror = 'auto', signal, onProgress = () => {} } = {}) {
  const part = file + '.part';
  const { global, cn } = asset.urls;
  const urls = mirror === 'global' ? global : mirror === 'cn' ? [...cn, ...global] : [...global, ...cn];
  const limit = AbortSignal.timeout(30 * 60 * 1000);
  signal = signal ? AbortSignal.any([signal, limit]) : limit;
  let lastError;
  for (const url of urls) {
    signal.throwIfAborted();
    try {
      let received = await partSize(part, asset.size);
      for (let requests = 0; received < asset.size; requests++) {
        if (requests === 64) throw new Error('离线组件断点响应次数过多');
        const response = await requestAsset(url, received, signal, fetchImpl);
        let bounds;
        try { bounds = responseBounds(response, received, asset.size); }
        catch (error) { await response.body?.cancel(); throw error; }
        received = bounds.from;
        const handle = await fs.open(part, received ? 'a' : 'w', 0o600);
        let lastReport = -Infinity;
        try {
          onProgress(received, asset.size, downloadUrl(url).hostname);
          for await (const bytes of response.body) {
            if (received + bytes.length > bounds.end) throw new Error('离线组件大小校验失败');
            await handle.writeFile(bytes);
            received += bytes.length;
            if (Date.now() - lastReport >= 125 || received === asset.size) {
              lastReport = Date.now(); onProgress(received, asset.size, downloadUrl(url).hostname);
            }
          }
          if (received !== bounds.end) throw new Error('离线组件下载中断，可重试并续传');
        } catch (error) {
          await handle.close();
          if (error.message === '离线组件大小校验失败') await fs.rm(part, { force: true });
          throw error;
        }
        await handle.close();
      }
      if (await fileDigest(part) !== asset.sha256) {
        await fs.rm(part, { force: true });
        throw new Error('离线组件 SHA-256 校验失败');
      }
      signal.throwIfAborted();
      await fs.rename(part, file);
      onProgress(asset.size, asset.size, downloadUrl(url).hostname);
      return;
    } catch (error) {
      signal.throwIfAborted();
      lastError = error;
    }
  }
  if (lastError && /[\u4e00-\u9fff]/u.test(lastError.message)) throw lastError;
  throw new Error('离线组件下载失败，可检查线路并重试续传', { cause: lastError });
}

function validateArchiveEntries(names, details) {
  const entries = names.replace(/\r?\n$/u, '').split(/\r?\n/u);
  const listing = details.replace(/\r?\n$/u, '').split(/\r?\n/u);
  if (entries.length > 4096 || entries.length !== listing.length) throw new Error('离线组件归档目录无效');
  const seen = new Map();
  for (const [i, entry] of entries.entries()) {
    const components = entry.replace(/\/$/u, '').split('/');
    const key = components.join('/').toLowerCase();
    const type = listing[i][0];
    if (!['-', 'd'].includes(type) || /\s(?:link to|->)\s/u.test(listing[i]) ||
        components.some(part => !part || /[<>:"\\|?*\u0000-\u001f]/u.test(part) || /[. ]$/u.test(part) ||
          /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part)) || seen.has(key)) {
      throw new Error('离线组件归档含不安全路径或链接');
    }
    seen.set(key, type);
  }
  for (const key of seen.keys()) {
    let parent = key;
    while (parent.includes('/')) {
      parent = parent.slice(0, parent.lastIndexOf('/'));
      if (seen.get(parent) === '-') throw new Error('离线组件归档含冲突路径');
    }
  }
}

function runTar(args, signal) {
  const executable = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks = [];
    let size = 0;
    const kill = () => child.kill();
    const timer = setTimeout(kill, 180000);
    signal?.addEventListener('abort', kill, { once: true });
    if (signal?.aborted) kill();
    child.stdout.on('data', chunk => {
      size += chunk.length;
      if (size > 1024 * 1024) kill();
      else chunks.push(chunk);
    });
    child.once('error', reject);
    child.once('close', code => {
      signal?.removeEventListener('abort', kill);
      clearTimeout(timer);
      if (code !== 0 || signal?.aborted) reject(new Error('离线组件解压中止或归档无法读取'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
  });
}

async function extractArchive(file, destination, { signal, run = runTar } = {}) {
  if (!/\.(zip|tar\.bz2)$/iu.test(file)) throw new Error('离线组件归档格式不受支持');
  // Check the names and entry types before asking Windows tar to write them.
  const [names, details] = await Promise.all([run(['-tf', file], signal), run(['-tvf', file], signal)]);
  validateArchiveEntries(names, details);
  await fs.mkdir(destination);
  await run(['-xf', file, '-C', destination], signal);
}

module.exports = { downloadPinned, extractArchive, validateArchiveEntries, fileDigest };
