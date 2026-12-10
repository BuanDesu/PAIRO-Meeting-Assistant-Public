const toSimplified = require('opencc-js/t2cn').Converter({ from: 't', to: 'cn' });

function repetitive(text) {
  const units = text.toLowerCase().match(/[\u3400-\u9fff]|[a-z0-9]+/gu) || [];
  // Require a sustained loop. Short confirmations can legitimately repeat.
  for (let size = 1; size <= 12 && size * 4 <= units.length; size++) {
    let run = size;
    for (let i = size; i < units.length; i++) {
      run = units[i] === units[i - size] ? run + 1 : size;
      if (run >= Math.max(size * 4, 8, Math.ceil(units.length * 0.8))) return true;
    }
  }
  return false;
}

function decodeResult(result, correct = text => text) {
  const raw = typeof result === 'string' ? result : result?.text;
  if (typeof raw !== 'string') return '';
  const clean = raw.slice(0, 16000).replace(/<\|[^<>\r\n]{1,80}\|>/gu, '').trim();
  const text = correct(toSimplified(clean)).trim().slice(0, 12000);
  const annotationOnly = /^(?:\s*(?:\[[^\[\]\r\n]{1,80}\]|\([^()\r\n]{1,80}\)|♪[^♪\r\n]{0,80}♪)\s*)+$/u.test(text.normalize('NFKC'));
  return /[\p{L}\p{N}]/u.test(text) && !annotationOnly && !repetitive(text) ? text : '';
}
module.exports = { decodeResult };
