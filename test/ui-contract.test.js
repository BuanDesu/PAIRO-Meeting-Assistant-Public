import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('every literal main and screenshot-region element lookup is present in the HTML', async () => {
  const [html, main, region, knowledge] = await Promise.all([
    readFile(new URL('../index.html', import.meta.url), 'utf8'),
    readFile(new URL('../src/main.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/screenshot-region.js', import.meta.url), 'utf8'),
    readFile(new URL('../src/knowledge-ui.js', import.meta.url), 'utf8'),
  ]);
  const ids = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  const used = new Set([...(main + region + knowledge).matchAll(/(?:\$|el)\('([a-z][a-z0-9-]*)'\)/g)].map(match => match[1]));
  const missing = [...used].filter(id => !ids.has(id));
  assert.deepEqual(missing, []);
  const mobile = html.slice(html.indexOf('id="mobile-chat-page"'));
  assert.ok(mobile.indexOf('class="panel-heading"') < mobile.indexOf('id="voice-preview-strip"'));
  assert.ok(mobile.indexOf('id="voice-preview-strip"') < mobile.indexOf('id="message-list"'));
  assert.match(mobile, /id="voice-preview-strip"[^>]*\bhidden\b/u);
  for (const id of ['speech-models', 'speech-progress', 'speech-provider', 'speech-mirror', 'speech-hotwords', 'key-commit-voice']) {
    assert.ok(ids.has(id), id);
  }
});
