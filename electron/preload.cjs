const { contextBridge, ipcRenderer } = require('electron');
const invoke = async (channel, ...args) => {
  try { return await ipcRenderer.invoke(channel, ...args); }
  catch (error) { throw new Error(String(error.message || '操作未完成').replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')); }
};
function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('desktopBridge', Object.freeze({
  knowledgeList: () => invoke('desktop:knowledge-list'),
  knowledgeChoose: () => invoke('desktop:knowledge-choose'),
  knowledgeUpdate: value => invoke('desktop:knowledge-update', value),
  knowledgeRemove: value => invoke('desktop:knowledge-remove', value),
  knowledgeCancel: () => invoke('desktop:knowledge-cancel'),
  knowledgeSearch: value => invoke('desktop:knowledge-search', value),
  onKnowledgeProgress: callback => {
    const listener = (_event, value) => callback(value);
    ipcRenderer.on('desktop-knowledge-progress', listener);
    return () => ipcRenderer.removeListener('desktop-knowledge-progress', listener);
  },
  runModel: value => invoke('desktop:model-run', value),
  cancelModel: id => invoke('desktop:model-cancel', id),
  onModelPartial: callback => {
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('desktop-model-partial', listener);
    return () => ipcRenderer.removeListener('desktop-model-partial', listener);
  },
  getSignalInfo: () => ipcRenderer.invoke('desktop:signal-info'),
  readPreferences: () => ipcRenderer.invoke('desktop:preferences-read'),
  writePreferences: value => ipcRenderer.invoke('desktop:preferences-write', value),
  openReleases: () => ipcRenderer.invoke('desktop:open-releases'),
  hideToTray: () => ipcRenderer.invoke('desktop:hide-to-tray'),
  copySelection: () => invoke('desktop:copy-selection'),
  prepareTyping: () => invoke('desktop:typing-prepare'),
  typeAnswer: value => invoke('desktop:typing-start', value),
  cancelTyping: () => invoke('desktop:typing-cancel'),
  readTypingSettings: () => invoke('desktop:typing-settings-read'),
  saveTypingSettings: value => invoke('desktop:typing-settings-write', value),
  onTypingStatus: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('desktop-typing-status', listener);
    return () => ipcRenderer.removeListener('desktop-typing-status', listener);
  },
  getShortcuts: () => ipcRenderer.invoke('desktop:shortcuts-read'),
  configureShortcuts: value => invoke('desktop:shortcuts-write', value),
  speechStatus: () => ipcRenderer.invoke('desktop:speech-status'),
  configureSpeech: value => invoke('desktop:speech-settings-write', value),
  installSpeech: () => invoke('desktop:speech-install'),
  deleteSpeechModel: profile => invoke('desktop:speech-delete', profile),
  cleanSpeechLegacy: () => invoke('desktop:speech-clean-legacy'),
  startSpeech: (key, sources) => invoke('desktop:speech-start', key, sources),
  pushSpeechFrames: (key, frames) => invoke('desktop:speech-frames', key, frames),
  commitSpeech: key => invoke('desktop:speech-commit', key),
  drainSpeech: key => invoke('desktop:speech-drain', key),
  cancelSpeech: key => invoke('desktop:speech-cancel', key),
  onSpeechEvent: callback => subscribe('desktop-speech-event', callback),
  onSpeechProgress: callback => subscribe('desktop-speech-progress', callback),
  onShortcutError: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, message) => callback(message);
    ipcRenderer.on('desktop-shortcut-error', listener);
    return () => ipcRenderer.removeListener('desktop-shortcut-error', listener);
  },
  onShortcut: callback => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, action) => callback(action);
    ipcRenderer.on('desktop-shortcut', listener);
    return () => ipcRenderer.removeListener('desktop-shortcut', listener);
  },
}));
