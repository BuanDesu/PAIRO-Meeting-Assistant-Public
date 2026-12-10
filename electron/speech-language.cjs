const { TERM } = require('./speech-assets.cjs');
const { pinyin } = require('pinyin-pro');

const acronym = /^[A-Z][A-Z\d]{1,9}$/u;
const generic = new Set(['HTTP', 'HTTPS', 'README', 'TODO', 'NOTE', 'OK', 'URL', 'NONE', 'NULL', 'YES', 'UTF']);
const han = /^[\p{Script=Han}]{2,6}$/u;
const segment = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const hanStop = new Set('一个 这个 进行 使用 支持 相关 信息 内容 可以 数据 当前 完成 文件 工作 会议 用户 系统 软件 程序 服务 项目 设置 实现 根据 通过 包括 需要 问题 结果 方式 功能 处理 配置 其他 以及 其中 以下 人员 负责 文件夹 请问'.split(' '));

function extractHotwords(documents) {
  const scores = new Map();
  function add(term, weight) {
    if (scores.has(term) || scores.size < 12000) scores.set(term, (scores.get(term) || 0) + weight);
  }
  for (const { text, summary = '' } of documents) {
    const body = text + '\n' + summary;
    for (const match of body.matchAll(/(?:^|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_]{1,23})(?=$|[^A-Za-z0-9_])/gu)) {
      const word = match[1];
      if (acronym.test(word) && !generic.has(word)) add(word, 4);
      else if (/^[a-z]+[A-Z][A-Za-z0-9]*$|^[a-z]+_[a-z0-9_]+$/u.test(word)) add(word, 2);
    }
    for (const match of body.matchAll(/[「『《“]([\p{Script=Han}]{2,6})[」』》”]|(?:^|\n)#{1,4} +([\p{Script=Han}]{2,6})(?=\s|$)/gu)) {
      const word = match[1] || match[2];
      if (!hanStop.has(word)) add(word, 4);
    }
    for (const match of body.matchAll(/[\p{Script=Han}]{3,}/gu)) {
      for (const { segment: word } of segment.segment(match[0])) {
        if (word.length >= 3 && han.test(word) && !hanStop.has(word)) add(word, 1);
      }
    }
  }
  return [...scores].filter(([, count]) => count >= 4).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .slice(0, 200).map(([term]) => term);
}

function wordSettings(settings, knowledge) {
  const terms = new Map(), aliases = new Map();
  function add(term) { if (terms.size < 200 && !terms.has(term.toLowerCase())) terms.set(term.toLowerCase(), term); }
  for (const entry of settings.customHotwords.split('\n').filter(Boolean)) {
    const [first, second] = entry.split('=>').map(word => word.trim());
    if (second) aliases.set(first, second);
    add(second || first);
  }
  if (settings.useKnowledgeHotwords) for (const term of knowledge) if (TERM.test(term)) add(term);
  return { terms: [...terms.values()], aliases };
}

const escapeRegex = text => text.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&');
const pronunciation = term => pinyin(term, { toneType: 'num' });
function phoneticCorrector(terms) {
  const sounds = new Map();
  const known = new Set(terms.filter(term => /^[\p{Script=Han}]{4,6}$/u.test(term)));
  for (const term of known) {
    const sound = pronunciation(term);
    sounds.set(sound, sounds.has(sound) ? '' : term);
  }
  if (!sounds.size) return text => text;
  return text => text.replace(/[\p{Script=Han}]{4,}/gu, run => {
    const positions = [...segment.segment(run)].map(({ index }) => index);
    const boundaries = new Set([...positions, run.length]);
    let result = '', consumed = 0;
    for (const from of positions) {
      if (from < consumed) continue;
      for (let length = 6; length >= 4; length--) {
        const end = from + length;
        if (!boundaries.has(end)) continue;
        const word = run.slice(from, end);
        if (known.has(word)) break;
        const candidate = sounds.get(pronunciation(word));
        // Match every tone and syllable, preserve at least three characters,
        // and refuse ambiguous candidates or substitutions inside words.
        if (candidate && [...word].filter((char, i) => char !== candidate[i]).length === 1) {
          result += run.slice(consumed, from) + candidate;
          consumed = end;
          break;
        }
      }
    }
    return result + run.slice(consumed);
  });
}

function spellingCorrector(words) {
  const patterns = [];
  for (const [alias, target] of words.aliases) {
    const pattern = escapeRegex(alias);
    patterns.push([new RegExp(/^[a-z0-9]/iu.test(alias) ? '(?<![a-z0-9_])' + pattern + '(?![a-z0-9_])' : pattern, 'giu'), target]);
  }
  for (const term of words.terms) {
    if (acronym.test(term)) {
      // Require explicit letter separators, or a complete word. Do not replace
      // substrings of English words or approximate arbitrary Chinese phrases.
      const letters = [...term].join('[ .\\u00b7-]*');
      patterns.push([new RegExp('(?<![a-z0-9_])' + letters + '(?![a-z0-9_])', 'giu'), term]);
    } else if (/^[a-z0-9][a-z0-9_]+$/iu.test(term) && /[A-Z]/u.test(term)) {
      patterns.push([new RegExp('(?<![a-z0-9_])' + escapeRegex(term) + '(?![a-z0-9_])', 'giu'), term]);
    }
  }
  const correctHan = phoneticCorrector(words.terms);
  return text => correctHan(patterns.reduce((value, [pattern, term]) => value.replace(pattern, () => term), text));
}
function promptHotwords(terms) {
  let size = 0;
  return terms.slice(0, 24).filter(term => {
    size += [...term].length + 1;
    return size <= 90;
  }).join(',');
}

module.exports = { extractHotwords, wordSettings, spellingCorrector, promptHotwords };
