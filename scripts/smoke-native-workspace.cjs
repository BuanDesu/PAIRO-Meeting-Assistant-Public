// Runs the production Electron main/preload with isolated data and hidden windows.
const { app, BrowserWindow, globalShortcut, dialog } = require('electron');
// This hidden integration fixture must never copy from the user's foreground app.
// Real UIA/SendInput are checked separately by test-text-worker.ps1 in its own input form.
const path = require('node:path');
const appRoot = path.resolve(process.env.PAIRO_QA_APP_ROOT || path.join(__dirname, '..'));
const textModule = require(path.join(appRoot, 'electron/text-automation.cjs'));
const originalTextFactory = textModule.createTextAutomation;
const nativeShortcuts = [], nativeControl = [];
textModule.createTextAutomation = options => {
  const text = originalTextFactory({ ...options,
    onShortcut(action) { nativeShortcuts.push(action); options.onShortcut(action); },
    ...(withTyping && { spawnImpl: (...args) => {
      const child = require('node:child_process').spawn(...args);
      require('node:readline').createInterface({ input: child.stdout }).on('line', line => {
        try {
          const v = JSON.parse(line);
          if (v.ready || v.configured || (v.id === 0 && v.error)) nativeControl.push(v.ready ? 'ready' : v.configured ? 'configured' : 'binding-error');
        } catch { /* Do not persist worker content. */ }
      });
      return child;
    } }),
  });
  const setBindings = text.setBindings;
  return Object.assign(text, { copySelection: async () => 'Please prepare my opening statement.',
    setBindings(value) { if (withTyping) nativeControl.push(value.enabled && value.active ? 'enable' : 'disable'); return setBindings(value); } });
};
const fs = require('node:fs/promises');
const root = appRoot, qaRoot = path.resolve(__dirname, '..', process.env.PAIRO_QA_OUTPUT || (process.env.PAIRO_QA_APP_ROOT ? 'release/architecture-qa/packaged-qa' : 'release/xp-qa'));
const fixtureDirectory = path.join(qaRoot, 'knowledge-fixture');
const openDialog = dialog.showOpenDialog;
dialog.showOpenDialog = (parent, options) => options.title === '选择要添加到知识库的目录' ? Promise.resolve({ canceled: false, filePaths: [fixtureDirectory] }) : openDialog(parent, options);
process.env.PORTABLE_EXECUTABLE_DIR = path.join(qaRoot, 'runtime');
app.getAppPath = () => root;
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('allow-loopback-in-peer-connection');
let showCount = 0, focusCount = 0, desktop, phone;
const textOnly = process.argv.includes('--text-only');
const withTyping = process.argv.includes('--typing');
BrowserWindow.prototype.show = function () { showCount++; };
BrowserWindow.prototype.focus = function () { focusCount++; };
let timeout = setTimeout(() => { console.error('Native workspace preparation timed out'); app.exit(1); }, 720000);
const wait = async (fn, label, limit = 20000) => {
  const until = Date.now() + limit;
  while (!await fn()) { if (Date.now() > until) throw new Error('Timed out: ' + label); await new Promise(resolve => setTimeout(resolve, 40)); }
};
const modelRequests = [];
let failOnce = true;
const mockModel = require('node:http').createServer(async (request, response) => {
  try {
    if (request.method !== 'POST' || request.url !== '/chat') {
      response.writeHead(404).end(); return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    modelRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const question = modelRequests.at(-1).messages.at(-1).content[0].text;
    if (question.includes('<资料>')) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ choices: [{ message: { content: 'Constellation 发布由林工审批，使用快照回滚。' } }] }));
      return;
    }
    if (question === 'fixture-fail' && failOnce) {
      failOnce = false;
      response.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'synthetic unavailable' } }));
      return;
    }
    const text = ({ 'fixture-type-older': 'older answer must never type', 'fixture-type-short': '最新完整回答\nsafe answer 42',
      'fixture-type-long': 'A longer synthetic answer. '.repeat(8) })[question] || 'PC-generated meeting notes. ' + 'A useful next step. '.repeat(100);
    response.writeHead(200, { 'Content-Type': 'text/event-stream' });
    response.write('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n');
    const timer = setTimeout(() => response.end('data: [DONE]\n\n'), question === 'fixture-cancel' ? 1800 : 400);
    response.once('close', () => clearTimeout(timer));
  } catch { response.writeHead(500).end(); }
});
app.on('before-quit', () => mockModel.close());

async function syntheticSpeech() {
  const dir = process.env.PAIRO_QA_FIXTURES;
  if (!dir) throw new Error('Synthetic speech fixtures are required');
  async function clip(name, leading, trailing) {
    const wav = await fs.readFile(path.join(dir, name + '.wav'));
    for (let position = 12; position + 8 <= wav.length;) {
      const size = wav.readUInt32LE(position + 4);
      if (wav.toString('ascii', position, position + 4) === 'data') {
        const array = new Int16Array(wav.buffer, wav.byteOffset + position + 8, size / 2);
        const voiced = value => Math.abs(value) > 65;
        const first = array.findIndex(voiced), last = array.findLastIndex(voiced);
        if (first < 0) throw new Error('Empty synthetic speech clip: ' + name);
        const from = Math.max(0, first - leading * 16), to = Math.min(array.length, last + trailing * 16);
        return wav.subarray(position + 8 + from * 2, position + 8 + to * 2);
      }
      position += 8 + size + size % 2;
    }
    throw new Error('Synthetic WAV data missing');
  }
  function wave(parts) {
    const pcm = Buffer.concat(parts), header = Buffer.alloc(44);
    header.write('RIFF'); header.writeUInt32LE(pcm.length + 36, 4); header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([header, pcm]).toString('base64');
  }
  const poem = await Promise.all([1, 2, 3].map(i => clip('long-' + i, 90, 80)));
  const mixedClips = await Promise.all(Array.from({ length: 9 }, (_, i) => clip('mix-' + (i + 1), 45, 55)));
  // Leave 180 ms between separately synthesized voices so their words remain distinct.
  const mixed = mixedClips.flatMap((part, i) => i ? [Buffer.alloc(5760), part] : [part]);
  return { long: wave([poem[0], Buffer.alloc(23680), poem[1], Buffer.alloc(23680), poem[2]]),
    mixed: wave(mixed), quiet: wave([await clip('quiet', 100, 100)]) };
}

require(path.join(root, 'electron/main.cjs'));
app.whenReady().then(async () => {
  await new Promise((resolve, reject) => { mockModel.once('error', reject); mockModel.listen(0, '127.0.0.1', resolve); });
  const mockEndpoint = 'http://127.0.0.1:' + mockModel.address().port + '/chat';
  await wait(async () => {
    desktop = BrowserWindow.getAllWindows().find(win => win.webContents.getURL().startsWith('http://127.0.0.1:'));
    return desktop && await desktop.webContents.executeJavaScript(`Boolean(window.desktopBridge&&document.getElementById('app-version')?.textContent)`);
  }, 'production window');
  const evaluate = async (win, source) => { try { return await win.webContents.executeJavaScript(source); } catch (error) { console.error('Native QA step:', source.slice(0, 100)); throw error; } };
  if (!textOnly && !await evaluate(desktop, `(async()=> (await desktopBridge.speechStatus()).ready)()`)) {
    console.log('Downloading missing pinned offline speech components for isolated QA.');
    await evaluate(desktop, 'desktopBridge.installSpeech()');
  }
  clearTimeout(timeout); timeout = setTimeout(() => { console.error('Native workspace smoke timed out'); app.exit(1); }, withTyping ? 180000 : 150000);
  await evaluate(desktop, 'desktopBridge.configureShortcuts({enabled:false,active:false,save:true})');
  const baseline = { showCount, focusCount };
  if (!desktop.webContents.isAudioMuted()) throw new Error('Desktop audio is not muted');
  // OS registration really runs: reject occupied Num2 and retain disabled previous configuration.
  const occupied = globalShortcut.register('num2', () => {});
  if (!occupied) throw new Error('Cannot reserve Num2 for conflict validation');
  await evaluate(desktop, `(async()=>{let rejected=false;try{await desktopBridge.configureShortcuts({bindings:{screenshot:'num1',voice:'num2',text:'num3','scroll-up':'Up','scroll-down':'Down'},enabled:true,active:true,save:false});}catch{rejected=true;}if(!rejected||(await desktopBridge.getShortcuts()).enabled)throw new Error('Conflict did not roll back');})()`);
  globalShortcut.unregister('num2');
  const speechFixtures = textOnly ? {} : await syntheticSpeech();
  await evaluate(desktop, `(async()=>{
    window.qaChannels=[];const qaRTC=window.RTCPeerConnection;window.RTCPeerConnection=class extends qaRTC{createDataChannel(...args){const c=super.createDataChannel(...args);qaChannels.push(c);return c;}};
    window.qaAudio=new AudioContext({sampleRate:16000});const decode=value=>qaAudio.decodeAudioData(Uint8Array.from(atob(value),c=>c.charCodeAt(0)).buffer);
    window.qaSpeech=Object.fromEntries(await Promise.all(Object.entries(${JSON.stringify(speechFixtures)}).map(async ([name,wav])=>[name,await decode(wav)])));
    window.qaSystem=qaAudio.createMediaStreamDestination();window.qaMicrophone=qaAudio.createMediaStreamDestination();
    window.qaPlay=(name,target,volume,start)=>{const source=qaAudio.createBufferSource();source.buffer=qaSpeech[name];const gain=qaAudio.createGain();gain.gain.value=volume;source.connect(gain).connect(target);source.start(start);return start+source.buffer.duration;};
    window.qaNum5=()=>document.body.dispatchEvent(new KeyboardEvent('keydown',{key:'5',code:'Numpad5',bubbles:true,cancelable:true}));
    const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;canvas.getContext('2d').fillRect(0,0,640,360);
    navigator.mediaDevices.getDisplayMedia=async()=>new MediaStream([...canvas.captureStream(5).getTracks(),...qaSystem.stream.getTracks()]);
    navigator.mediaDevices.getUserMedia=async()=>qaMicrophone.stream;
    document.getElementById('capture-mic').checked=true;document.getElementById('start-share').click();
  })()`);

  await wait(() => evaluate(desktop, `document.getElementById('room-code').textContent.length===8`), 'room');
  const pairing = await evaluate(desktop, `({signal:document.getElementById('desktop-signal').value,room:document.getElementById('room-code').textContent})`);
  phone = new BrowserWindow({ width: 390, height: 844, show: false, webPreferences: { backgroundThrottling: false, partition: 'native-qa-phone' } });
  await phone.loadURL(desktop.webContents.getURL());
  await evaluate(phone, `document.getElementById('mobile-tab').click();document.getElementById('mobile-signal').value=${JSON.stringify(pairing.signal)};document.getElementById('mobile-room').value=${JSON.stringify(pairing.room)};document.getElementById('mobile-connect').requestSubmit();window.fetch=async()=>{throw new Error('Phone attempted model access')};true`);
  await evaluate(desktop, `document.getElementById('llm-key').value='native-qa-fixture';document.getElementById('llm-endpoint').value=${JSON.stringify(mockEndpoint)};true`);
  await wait(() => evaluate(desktop, `!document.getElementById('pairing-approval').hidden`), 'approval');
  await evaluate(desktop, `document.getElementById('allow-peer').click()`);
  await wait(() => evaluate(phone, `document.getElementById('mobile-status').textContent==='P2P 已加密直连'`), 'phone connected');
  await evaluate(desktop, `{const enable=document.getElementById('shortcuts-enabled');enable.checked=true;enable.dispatchEvent(new Event('change'));}`);
  await wait(() => evaluate(desktop, `(async()=>{const keys=await desktopBridge.getShortcuts();return keys.enabled&&keys.registered.length===7&&keys.bindings['commit-voice']==='num5';})()`), 'seven global bindings registered via settings');
  await wait(async () => {
    const saved = JSON.parse(await fs.readFile(path.join(qaRoot, 'runtime/PAIRO-data/shortcuts.json'), 'utf8'));
    return saved.enabled && saved.bindings.screenshot === 'num1' && saved.bindings['scroll-down'] === 'Down'
      && saved.bindings['commit-voice'] === 'num5' && !('active' in saved);
  }, 'shortcut persistence is complete');
  desktop.webContents.send('desktop-shortcut', 'text');
  await wait(() => evaluate(phone, `document.querySelector('.chat-message.answer[data-status=generating]')?.textContent.includes('PC-generated')`), 'partial answer visible before completion');
  await wait(async () => modelRequests.length===1 && await evaluate(phone, `Boolean(document.querySelector('.chat-message.answer[data-status=complete]'))`), 'PC text answer synchronized');
  await evaluate(desktop, `(async()=>{await desktopBridge.saveTypingSettings({chineseCpm:75,englishWpm:110});const read=await desktopBridge.readTypingSettings();if(read.chineseCpm!==75||read.englishWpm!==110)throw new Error('Typing settings persistence failed');let rejected=false;try{await desktopBridge.saveTypingSettings({chineseCpm:0,englishWpm:900});}catch{rejected=true;}if(!rejected)throw new Error('Invalid typing settings accepted');})()`);
  const savedTyping = JSON.parse(await fs.readFile(path.join(qaRoot, 'runtime/PAIRO-data/typing-settings.json'), 'utf8'));
  if (Object.keys(savedTyping).length !== 2 || savedTyping.chineseCpm !== 75 || savedTyping.englishWpm !== 110) throw new Error('Wrong typing settings file');
  const beforeScroll = await evaluate(phone, `document.getElementById('message-list').scrollTop`);
  desktop.webContents.send('desktop-shortcut', 'scroll-down');
  await wait(() => evaluate(phone, `document.getElementById('message-list').scrollTop>${beforeScroll + 100}`), 'remote scroll down from the answer opening');
  const afterDown = await evaluate(phone, `document.getElementById('message-list').scrollTop`);
  desktop.webContents.send('desktop-shortcut', 'scroll-up');
  await wait(() => evaluate(phone, `document.getElementById('message-list').scrollTop<${afterDown - 100}`), 'remote scroll up');
  const speechChecks = {};
  const workerPid = () => app.getAppMetrics().find(process => process.name === 'PAIRO offline speech')?.pid;
  const openVoice = async () => {
    desktop.webContents.send('desktop-shortcut', 'voice');
    await wait(() => evaluate(desktop, `document.getElementById('toggle-voice').classList.contains('listening')`), 'offline voice ready');
    await wait(() => evaluate(phone, `!document.getElementById('voice-preview-strip').hidden`), 'phone shows listening strip');
    if (!workerPid()) throw new Error('Missing isolated offline speech utility process');
  };
  const closeVoice = async () => {
    desktop.webContents.send('desktop-shortcut', 'voice');
    await wait(() => evaluate(desktop, `!document.getElementById('toggle-voice').classList.contains('listening')`), 'offline voice stopped');
    await wait(() => evaluate(phone, `document.getElementById('voice-preview-strip').hidden`), 'phone hides preview when voice stops');
  };
  if (!textOnly) {
    await evaluate(phone, `document.getElementById('mobile-nav-chat').click()`);
    await evaluate(desktop, `window.qaSources=0;const original=AudioContext.prototype.createMediaStreamSource;AudioContext.prototype.createMediaStreamSource=function(...args){qaSources++;return original.apply(this,args);};void 0;`);
    await evaluate(desktop, `window.qaFinals=[];desktopBridge.onSpeechEvent(({type, source, trigger, text})=>{if(type==='final')qaFinals.push({source,trigger,text});});void 0;`);
    const selectSpeech = async (id, value, field) => {
      await evaluate(desktop, `{const el=document.getElementById(${JSON.stringify(id)});el.value=${JSON.stringify(value)};el.dispatchEvent(new Event('change'));}`);
      await wait(() => evaluate(desktop, `(async()=> (await desktopBridge.speechStatus()).settings[${JSON.stringify(field)}]===${JSON.stringify(value)}&&!document.getElementById(${JSON.stringify(id)}).disabled)()`), 'speech setting ' + field + ' saved');
    };
    await selectSpeech('speech-language', 'en', 'language');
    await selectSpeech('speech-language', 'auto', 'language');
    await selectSpeech('speech-provider', 'cpu', 'provider');
    await evaluate(desktop, `document.getElementById('speech-hotwords').value='MCP\\nAPI\\nAI\\nRAG';document.getElementById('speech-hotwords-form').requestSubmit();`);
    await wait(() => evaluate(desktop, `(async()=> (await desktopBridge.speechStatus()).settings.customHotwords.includes('RAG')&&!document.getElementById('speech-hotwords').disabled)()`), 'custom terms saved');
    await openVoice();
    const initialPid = workerPid();
    const sources = await evaluate(desktop, 'qaSources');
    if (sources !== 2) throw new Error('Microphone and system sound lack independent capture nodes');
    const toneStart = modelRequests.length;
    await evaluate(desktop, `(async()=>{await qaAudio.resume();const tone=qaAudio.createOscillator();tone.frequency.value=440;const level=qaAudio.createGain();level.gain.value=.04;tone.connect(level).connect(qaSystem);tone.start();tone.stop(qaAudio.currentTime+2.8);qaNum5();})()`);
    await wait(() => evaluate(desktop, `document.getElementById('desktop-activity').textContent.includes('未检测到人声')`), 'native VAD rejects synthetic pure tone');
    if (modelRequests.length !== toneStart) throw new Error('Pure tone or empty Num5 triggered a question');

    const finalTexts = start => modelRequests.slice(start).map(request => request.messages.at(-1).content[0].text);
    const waitForAnswer = async transcript => wait(() => evaluate(phone, `Array.from(document.querySelectorAll('.prompter-entry')).some(e=>e.firstElementChild.textContent===${JSON.stringify(transcript)}&&e.querySelector('[data-status=complete]')?.textContent.includes('PC-generated'))`), 'phone receives answer for finalized voice');
    const beforeLong = modelRequests.length;
    await evaluate(desktop, `{const start=qaAudio.currentTime+.55;qaPlay('long',qaSystem,1,start);qaPlay('long',qaMicrophone,.68,start);}`);
    await wait(() => evaluate(phone, `document.getElementById('voice-preview-text').textContent.includes('明月')`), 'phone receives Mandarin partial before final');
    if (modelRequests.length !== beforeLong) throw new Error('Preview triggered a model request');
    let longText;
    try {
      await wait(() => (longText = finalTexts(beforeLong).find(text =>
        /床前明月光.*举头望明月.*低头思故乡.*请用两句话.*为什么思念故/u.test(text))), 'one complete Mandarin long utterance', 28000);
    } catch (error) {
      console.error('Finals from the synthetic long fixture:', finalTexts(beforeLong));
      throw error;
    }
    await waitForAnswer(longText);
    await new Promise(resolve => setTimeout(resolve, 450));
    if (finalTexts(beforeLong).length !== 1) throw new Error('The long audio or mirrored recording was split or repeated: ' + JSON.stringify(finalTexts(beforeLong)));

    const beforeMixed = modelRequests.length;
    await evaluate(desktop, `{const start=qaAudio.currentTime+.1;window.qaFinish=qaPlay('mixed',qaSystem,1,start);qaPlay('quiet',qaMicrophone,1,start);}`);
    await wait(() => evaluate(phone, `document.getElementById('voice-preview-text').textContent.includes('MCP')`), 'system source has priority over independent microphone speech');
    await wait(() => evaluate(desktop, `qaAudio.currentTime>=qaFinish+.18`), 'synthetic mixed speech playback');
    if (finalTexts(beforeMixed).some(text => text.includes('MCP'))) throw new Error('A mixed speech partial reached the model');
    const commitAt = Date.now();
    await evaluate(desktop, 'qaNum5()');
    await wait(() => evaluate(desktop, `qaFinals.some(event=>event.source==='system'&&event.trigger==='manual')`), 'Num5 causes a manual cut in the system stream', 4000);
    await wait(() => finalTexts(beforeMixed).length >= 2, 'manual question reaches the mock model', 4000);
    const commitMs = Date.now() - commitAt;
    if (commitMs >= 1200) throw new Error('Manual commit waited for the normal silence timeout: ' + commitMs + ' ms');
    const mixedText = await evaluate(desktop, `qaFinals.find(event=>event.source==='system'&&event.trigger==='manual').text`);
    if (!['MCP', 'API', 'AI', 'RAG'].every(term => mixedText.includes(term))) throw new Error('Missing acronym in synthetic mixed transcript: ' + mixedText);
    await waitForAnswer(mixedText);
    const quietText = finalTexts(beforeMixed).find(text => /可以/u.test(text));
    if (!quietText || finalTexts(beforeMixed).length !== 2) throw new Error('Independent system and microphone submissions were not preserved');
    await waitForAnswer(quietText);
    await closeVoice();
    await openVoice();
    if (workerPid() !== initialPid) throw new Error('Recognizer process did not stay resident across listening sessions');
    await closeVoice();

    await selectSpeech('speech-provider', 'directml', 'provider');
    await openVoice();
    if (workerPid() === initialPid) throw new Error('Provider change did not retire the previous recognizer');
    const backend = await evaluate(desktop, `(async()=> (await desktopBridge.speechStatus()).providerStatus)()`);
    if (backend.provider !== 'cpu' || !backend.fallback.includes('DirectML')) throw new Error('DirectML unavailability was not reported');
    process.kill(workerPid());
    await wait(() => evaluate(desktop, `document.getElementById('desktop-activity').textContent.includes('进程已退出')`), 'native worker exit handled without losing Electron');
    await openVoice();
    await wait(() => evaluate(desktop, `document.getElementById('speech-status').textContent.includes('离线组件已就绪')`), 'recovered worker clears previous error');
    await evaluate(desktop, `document.getElementById('clear-chat').click()`);
    await wait(() => evaluate(phone, `document.getElementById('voice-preview-strip').hidden&&!document.querySelector('.prompter-entry')`), 'clear immediately hides live preview');
    await evaluate(desktop, `document.getElementById('desktop-nav-keys').click();document.getElementById('speech-profile').scrollIntoView({block:'center'});`);
    await wait(() => evaluate(desktop, `!document.getElementById('desktop-keys-page').hidden&&document.querySelectorAll('#speech-models li').length===5`), 'settings show five offline speech models');
    await desktop.webContents.capturePage();
    await new Promise(resolve => setTimeout(resolve, 120));
    await fs.writeFile(path.join(qaRoot, 'desktop-speech-settings.png'), (await desktop.webContents.capturePage()).toPNG());
    Object.assign(speechChecks, { sources, toneRejected: true, previewBeforeFinal: true, longText, mixedText, quietText,
      commitMs, workerReuse: true, workerExitRecovery: true, providerFallback: backend.fallback, clearedPreview: true });
  }

  // Exercise the real production directory boundary, index, model bridge and UI with synthetic data only.
  await fs.mkdir(fixtureDirectory, { recursive: true });
  await fs.writeFile(path.join(fixtureDirectory, 'workflow.md'), '# Constellation 发布流程\nConstellation 发布由林工审批，使用快照回滚。');
  await fs.writeFile(path.join(fixtureDirectory, 'unsupported.pdf'), 'synthetic unsupported format');
  await fs.writeFile(path.join(fixtureDirectory, '.env'), 'FIXTURE_PRIVATE=must-stay-on-pc');
  const previous = await evaluate(desktop, 'desktopBridge.knowledgeList()');
  for (const d of previous.directories) await evaluate(desktop, `desktopBridge.knowledgeRemove({id:${JSON.stringify(d.id)}})`);
  await evaluate(desktop, `document.getElementById('knowledge-refresh').click()`);
  await wait(() => evaluate(desktop, `!document.getElementById('knowledge-empty').hidden&&!document.querySelector('#knowledge-list button')`), 'previous QA directory removed');
  await evaluate(desktop, `document.getElementById('desktop-nav-knowledge').click();document.getElementById('knowledge-consent').checked=true;document.getElementById('knowledge-add').click();`);
  await wait(() => evaluate(desktop, `document.querySelector('#knowledge-list button')?.textContent.includes('导入')`), 'directory added through native chooser');
  const beforeIndex = modelRequests.length;
  await evaluate(desktop, `document.querySelector('#knowledge-list button').click()`);
  await wait(() => evaluate(desktop, `document.getElementById('knowledge-status').textContent.startsWith('已完成')`), 'knowledge understanding');
  if (modelRequests.length !== beforeIndex + 1) throw new Error('Import did not make exactly one understanding request');
  if (JSON.stringify(modelRequests).includes('must-stay-on-pc')) throw new Error('An excluded fixture reached the model');
  await evaluate(desktop, `document.querySelector('#knowledge-list button').click()`);
  await wait(() => evaluate(desktop, `document.getElementById('knowledge-cancel').hidden`), 'incremental update');
  if (modelRequests.length !== beforeIndex + 1) throw new Error('Unchanged file was re-summarized');
  await evaluate(desktop, `document.getElementById('desktop-nav-knowledge').click();if(document.getElementById('desktop-knowledge-page').hidden)throw new Error('Knowledge page is hidden');true`);
  await desktop.webContents.capturePage(); await new Promise(r => setTimeout(r, 150));
  await fs.writeFile(path.join(qaRoot, 'desktop-knowledge.png'), (await desktop.webContents.capturePage()).toPNG());
  await evaluate(desktop, `Array.from(document.querySelectorAll('#knowledge-list .knowledge-file')).find(e=>e.textContent.includes('workflow.md')).open=true;document.getElementById('desktop-knowledge-page').scrollTop=10000;true`);
  await desktop.webContents.capturePage(); await new Promise(r => setTimeout(r, 150));
  await fs.writeFile(path.join(qaRoot, 'desktop-knowledge-sources.png'), (await desktop.webContents.capturePage()).toPNG());
  const ask = async question => {
    const before = modelRequests.length;
    await evaluate(desktop, `document.getElementById('question-input').value=${JSON.stringify(question)};document.getElementById('composer').requestSubmit();`);
    await wait(() => evaluate(desktop, `document.getElementById('model-queue-status').textContent.startsWith('回答已完成')`), 'PC answer complete');
    if (modelRequests.length !== before + 1) throw new Error('Question introduced an extra remote classification request');
    return modelRequests.at(-1);
  };
  const related = await ask('Constellation 的发布审批和回滚怎么做？');
  if (!related.messages.some(m => typeof m.content === 'string' && m.content.includes('原文：') && m.content.includes('林工'))) throw new Error('Retrieved original source missing');
  const followUp = await ask('那审批的具体步骤呢？');
  if (!followUp.messages.some(m => typeof m.content === 'string' && m.content.includes('原文：'))) throw new Error('Relevant follow-up lost context');
  const unrelated = await ask('那么法国的首都是什么？');
  if (unrelated.messages.some(m => typeof m.content === 'string' && m.content.includes('原文：'))) throw new Error('Unrelated question received KB context');
  await wait(() => evaluate(desktop, `document.getElementById('model-queue-status').textContent.includes('已发送 · 手机接收未确认')`), 'PC reports send without ACK');
  await wait(() => evaluate(phone, `document.querySelectorAll('.prompter-entry').length>=3`), 'knowledge answers synchronized');
  const count = await evaluate(phone, `document.querySelectorAll('.prompter-entry').length`);
  if (!textOnly) await openVoice();
  await evaluate(desktop, `qaChannels.at(-1).close();true`);
  await wait(() => evaluate(phone, `document.getElementById('voice-preview-strip').hidden`), 'preview hidden on transport disconnect');
  await wait(() => evaluate(desktop, `document.getElementById('model-queue-status').textContent.endsWith('待连接手机')`), 'PC shows pending on disconnect');
  await wait(() => evaluate(phone, `document.getElementById('prompter-status').textContent.startsWith('连接中断')`), 'interrupted reading state');
  await wait(() => evaluate(phone, `document.getElementById('prompter-status').textContent.startsWith('已同步')&&document.querySelectorAll('.prompter-entry').length===${count}`), 'reconnect resumes same answers');
  // Cancel a live stream and then fail a newer request; neither may become a completed answer.
  await evaluate(desktop, `document.getElementById('question-input').value='fixture-cancel';document.getElementById('composer').requestSubmit();`);
  await wait(() => evaluate(phone, `Array.from(document.querySelectorAll('.chat-message.answer')).at(-1)?.dataset.status==='generating'`), 'live generation');
  await evaluate(desktop, `document.getElementById('cancel-model').click()`);
  await wait(() => evaluate(phone, `Array.from(document.querySelectorAll('.chat-message.answer')).at(-1)?.dataset.status==='cancelled'`), 'cancel synchronized');
  await evaluate(desktop, `document.getElementById('question-input').value='fixture-fail';document.getElementById('composer').requestSubmit();`);
  await wait(() => evaluate(phone, `Array.from(document.querySelectorAll('.chat-message.answer')).at(-1)?.dataset.status==='failed'`), 'failure synchronized');
  await evaluate(desktop, `document.getElementById('retry-model').click()`);
  await wait(() => evaluate(phone, `Array.from(document.querySelectorAll('.chat-message.answer')).at(-1)?.dataset.status==='complete'`), 'failed answer retried on PC and completed on phone');
  if (modelRequests.filter(request => request.messages.at(-1).content[0].text === 'fixture-fail').length !== 2) throw new Error('Retry did not issue exactly one new request');
  const answerTyping = withTyping ? await require('./native-answer-typing.cjs').checkAnswerTyping({ evaluate: source => evaluate(desktop, source), ask, wait, nativeShortcuts }) : null;
  await evaluate(desktop, `document.getElementById('clear-chat').click()`);
  await wait(() => evaluate(phone, `document.querySelectorAll('.prompter-entry').length===0`), 'PC clear synchronized');
  await evaluate(desktop, `desktopBridge.configureShortcuts({enabled:false,active:false,save:true})`);
  if ((await evaluate(desktop, `desktopBridge.getShortcuts()`)).registered.length) throw new Error('Global keys not released');
  await evaluate(desktop, 'desktopBridge.hideToTray()'); desktop.close();
  if (desktop.isDestroyed() || desktop.isVisible()) throw new Error('Close did not preserve quiet background session');
  if (showCount !== baseline.showCount || focusCount !== baseline.focusCount) throw new Error('Hotkeys opened or focused a window');
  if (await evaluate(desktop, `document.getElementById('desktop-answer').textContent||document.getElementById('toast').classList.contains('show')`)) throw new Error('Desktop output was visible');
  const result = { nativeIpc: true, ragImport: true, privateFileExcluded: true, incrementalCache: true, directedRetrieval: true, followUpAndSwitch: true, unrelatedSingleRequest: true, prompterReconnectRecovery: true, honestDeliveryState: true, pcClearSynchronized: true, partialBeforeComplete: true, cancelledAndFailedStates: true, retryOnPC: true, osShortcutConflictRollback: true, sevenGlobalShortcuts: true, shortcutPersistence: true, typingSettingsPersistence: true, answerTyping, textAutoQuestion: true, remoteScroll: true, offlineVoiceAnswerOnPhoneView: !textOnly, speechChecks, quietBackground: true, desktopAudioMuted: true };
  await fs.writeFile(path.join(qaRoot, 'native-result.json'), JSON.stringify(result, null, 2)); console.log(JSON.stringify(result));
  await evaluate(desktop, `document.getElementById('stop-share').click();qaAudio.close();`);
  clearTimeout(timeout); phone.destroy(); app.quit();
}).catch(async error => {
  console.error(error.stack);
  if (withTyping) console.error('Native hook diagnostics:', { nativeShortcuts, nativeControl });
  if (desktop && !desktop.isDestroyed()) console.error('Isolated native state:', await desktop.webContents.executeJavaScript(`({activity:document.getElementById('desktop-activity').textContent,speech:document.getElementById('speech-status').textContent,voice:document.getElementById('toggle-voice').textContent,tracks:document.getElementById('local-preview').srcObject?.getAudioTracks().map(track=>track.readyState)})`).catch(() => null));
  globalShortcut.unregisterAll(); clearTimeout(timeout); app.exit(1);
});
