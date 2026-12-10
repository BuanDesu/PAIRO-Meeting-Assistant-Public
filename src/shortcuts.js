export const DEFAULT_SHORTCUTS = Object.freeze({
  screenshot: 'num1', voice: 'num2', text: 'num3', 'type-answer': 'Shift+num3', 'scroll-up': 'Up', 'scroll-down': 'Down',
  'commit-voice': 'num5',
});
const legacyActions = {
  'type-answer': ['Shift+num3', 'Control+Shift+num3', 'Alt+num3'],
  'commit-voice': ['num5', 'Shift+num5', 'Control+Shift+num5', 'Alt+num5'],
};
const grammar = /^(?:(?:Control|Ctrl|Alt|Shift|Super|CommandOrControl)\+)*(?:num[0-9]|[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Up|Down|Left|Right|Space|Home|End|PageUp|PageDown|Return|Enter)$/iu;
const canonical = key => key.replace(/(^|\+)(?:return|enter)$/iu, '$1Return');
const partsOf = accelerator => canonical(accelerator).toLowerCase().replace(/commandorcontrol|ctrl/gu, 'control').split('+');
const identity = accelerator => partsOf(accelerator).sort().join('+');

export function validateShortcuts(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('快捷键配置格式不正确');
  const result = {}, seen = new Set();
  for (const action of Object.keys(DEFAULT_SHORTCUTS)) {
    if (value[action] == null && Object.hasOwn(legacyActions, action)) continue;
    const accelerator = canonical(String(value[action] ?? '').trim());
    // Validate before handing any accelerator to Electron.
    if (accelerator.length > 80 || !grammar.test(accelerator)) throw new Error('不支持的快捷键：' + accelerator.slice(0, 80));
    const parts = partsOf(accelerator), key = identity(accelerator);
    if (parts.length !== new Set(parts).size) throw new Error('快捷键不能重复修饰键');
    if (seen.has(key)) throw new Error('多个功能不能使用相同的快捷键');
    seen.add(key); result[action] = accelerator;
  }
  for (const [action, candidates] of Object.entries(legacyActions)) {
    if (result[action]) continue;
    const key = candidates.find(candidate => !seen.has(identity(candidate)));
    if (!key) throw new Error('旧快捷键占用了新增操作的候选键，请手动设置');
    seen.add(identity(key)); result[action] = key;
  }
  return Object.fromEntries(Object.keys(DEFAULT_SHORTCUTS).map(action => [action, result[action]]));
}

export function migratedShortcutWarning(saved, bindings) {
  return Object.keys(legacyActions).filter(action => saved?.[action] == null && bindings[action] !== DEFAULT_SHORTCUTS[action])
    .map(action => '旧设置已占用 ' + DEFAULT_SHORTCUTS[action] + '，新增操作暂用 ' + bindings[action] + '。').join(' ');
}

export function shortcutForEvent(event, bindings) {
  const key = /^Numpad\d$/u.test(event.code) ? 'num' + event.code.slice(-1)
    : ({ ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right', ' ': 'space',
      Enter: 'return', Return: 'return' }[event.key] || event.key?.toLowerCase());
  for (const [action, accelerator] of Object.entries(bindings)) {
    const parts = partsOf(accelerator);
    if (parts.pop() === key && Boolean(event.ctrlKey) === parts.includes('control') && Boolean(event.altKey) === parts.includes('alt')
      && Boolean(event.shiftKey) === parts.includes('shift') && Boolean(event.metaKey) === parts.includes('super')) return action;
  }
  return null;
}
