const { app, BrowserWindow, ipcMain } = require('electron');
const { createServer } = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const root = path.resolve(__dirname, '..'), dist = path.join(root, 'dist'), output = path.resolve(root, process.env.PAIRO_QA_OUTPUT || 'release/xp-qa');
if (process.env.PAIRO_QA_OUTPUT) app.setPath('userData', path.join(output, 'profile'));
const deadline = setTimeout(() => { console.error('Workspace smoke timed out'); app.exit(1); }, 60000);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-features', 'WebRtcHideLocalIpsWithMdns');
app.commandLine.appendSwitch('allow-loopback-in-peer-connection');
const wait = async (predicate, label) => {
  const end = Date.now() + 12000;
  while (!await predicate()) { if (Date.now() > end) throw new Error('Timed out: ' + label); await new Promise(resolve => setTimeout(resolve, 40)); }
};
app.whenReady().then(async () => {
  await fs.mkdir(output, { recursive: true });
  const { createSignalingServer } = await import(pathToFileURL(path.join(root, 'server/signaling.js')).href);
  const signaling = createSignalingServer({ allowedOrigins: '' });
  await new Promise(resolve => signaling.server.listen(0, '127.0.0.1', resolve));
  const signalBase = 'http://127.0.0.1:' + signaling.server.address().port;
  const ui = createServer(async (req, res) => {
    try {
      const target = path.resolve(dist, '.' + (req.url === '/' ? '/index.html' : new URL(req.url, 'http://localhost').pathname));
      if (!target.startsWith(dist + path.sep)) { res.writeHead(403).end(); return; }
      res.setHeader('Content-Type', { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript' }[path.extname(target)] || 'application/octet-stream');
      res.end(await fs.readFile(target));
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => ui.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + ui.address().port;
  ipcMain.handle('ui-smoke-signal', () => ({ signalBase, lanAddresses: [{ interface: 'Wi-Fi', ip: '192.168.1.20', url: 'http://192.168.1.20:8787' }] }));
  ipcMain.handle('ui-smoke-open-releases', () => {});
  const { DEFAULT_TYPING, validateTyping } = require('../electron/text-automation.cjs');
  let rates = { ...DEFAULT_TYPING }; const typedAnswers = [], token = 'f'.repeat(32);
  ipcMain.handle('ui-smoke-selection', () => 'Please explain the selected questionnaire question.');
  ipcMain.handle('ui-smoke-typing-prepare', () => token);
  ipcMain.handle('ui-smoke-typing-start', (_event, value) => {
    if (value.token !== token) throw new Error('Wrong typing token');
    typedAnswers.push(value.text); return { count: value.text.length };
  });
  ipcMain.handle('ui-smoke-typing-settings-read', () => rates);
  ipcMain.handle('ui-smoke-typing-settings-write', (_event, value) => { rates = validateTyping(value); return rates; });
  const desktop = new BrowserWindow({ width: 1120, height: 900, show: false, webPreferences: { backgroundThrottling: false, preload: path.join(__dirname, 'ui-smoke-preload.cjs'), partition: 'xp-desktop-qa' } });
  const phone = new BrowserWindow({ width: 390, height: 844, show: false, webPreferences: { backgroundThrottling: false, partition: 'xp-mobile-qa' } });
  const errors = [];
  for (const win of [desktop, phone]) win.webContents.on('console-message', event => { if (event.level === 'error') { errors.push(event.message); console.error('Isolated renderer:', event.message); } });
  await desktop.loadURL(origin); await phone.loadURL(origin);
  const evaluate = async (win, source) => {
    try { return await win.webContents.executeJavaScript(source); }
    catch (error) { console.error('Failed QA operation:', source.slice(0, 150)); throw error; }
  };
  async function snapshot(win, name) {
    if (win === phone) await wait(() => evaluate(phone, `!document.getElementById('toast').classList.contains('show')`), 'transient phone hint cleared');
    await win.webContents.capturePage(); await new Promise(resolve => setTimeout(resolve, 100));
    await fs.writeFile(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG());
  }
  await evaluate(desktop, `document.getElementById('desktop-nav-source').click();
    const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;const ctx=canvas.getContext('2d');ctx.fillStyle='#2765c5';ctx.fillRect(0,0,640,360);ctx.fillStyle='#fff';ctx.font='28px sans-serif';ctx.fillText('PAIRO · XP WORKSPACE',50,180);
    window.qaCapture=canvas.captureStream(5);navigator.mediaDevices.getDisplayMedia=async()=>qaCapture;
    navigator.mediaDevices.getUserMedia=async()=>{throw new Error('Microphone must not be requested in one-to-one mode');};
    document.getElementById('meeting-mode').value='one-to-one';document.getElementById('meeting-mode').dispatchEvent(new Event('change'));
    document.getElementById('start-share').click();`);
  await wait(() => evaluate(desktop, `document.getElementById('room-code').textContent.length===8`), 'room creation');
  const room = await evaluate(desktop, `document.getElementById('room-code').textContent`);
  await evaluate(phone, `document.getElementById('mobile-tab').click();document.getElementById('mobile-signal').value=${JSON.stringify(signalBase)};document.getElementById('mobile-room').value=${JSON.stringify(room)};document.getElementById('mobile-connect').requestSubmit();`);
  await wait(() => evaluate(desktop, `!document.getElementById('pairing-approval').hidden`), 'approval');
  await evaluate(desktop, `document.getElementById('allow-peer').click()`);
  await wait(() => evaluate(phone, `document.getElementById('mobile-status').textContent==='P2P 已加密直连'`), 'connected');
  await evaluate(phone, `window.fetch=async()=>{throw new Error('Phone must never call a model')};true`);
  // All AI calls are intercepted in this isolated page; no external Key or provider is involved.
  await evaluate(desktop, `window.qaQuestions=[];window.qaOriginalFetch=window.fetch;window.fetch=async(url,options)=>{if(!options?.body)return qaOriginalFetch(url,options);const body=JSON.parse(options.body);qaQuestions.push(body);return new Response(JSON.stringify({choices:[{message:{content:'建议先说明目标，再给出两项具体行动。\\n\\n第一，集中讨论最重要的问题。第二，明确负责人和下一步时间。'}}]}),{headers:{'Content-Type':'application/json'}});};document.getElementById('llm-key').value='isolated-fixture-key';`);
  await evaluate(desktop, `document.getElementById('screenshot-question').value='请回答图中的问题。';document.getElementById('take-shot').click();`);
  await wait(() => evaluate(phone, `document.querySelectorAll('.chat-message.answer[data-status=complete]').length===1`), 'automatic screenshot question');
  const checks = await evaluate(desktop, `(()=>{const request=qaQuestions[0],content=request.messages.at(-1).content;if(content[0].text!=='请回答图中的问题。'||content[1].type!=='image_url')throw new Error('Question and screenshot were not paired');return {screenshotAutoQuestion:true,pcOnlyModel:true};})()`);
  await evaluate(desktop, `if(document.getElementById('desktop-answer').textContent)throw new Error('Answer reached desktop');if(document.getElementById('toast').classList.contains('show'))throw new Error('Desktop toast surfaced');`);
  desktop.webContents.send('ui-smoke-shortcut', 'type-answer');
  await wait(() => typedAnswers.length === 1, 'explicit screenshot answer retrieval');
  desktop.webContents.send('ui-smoke-shortcut', 'text');
  await wait(() => evaluate(desktop, `qaQuestions.length===2`), 'selected text auto question');
  await wait(() => evaluate(phone, `document.querySelectorAll('.chat-message.answer[data-status=complete]').length===2`), 'second answer synchronized');
  await evaluate(desktop, `(()=>{const content=qaQuestions[1].messages.at(-1).content;if(content.length!==1||content[0].type!=='text'||!content[0].text.includes('selected questionnaire'))throw new Error('Selection accidentally attached stale screenshot');})()`);
  desktop.webContents.send('ui-smoke-shortcut', 'type-answer');
  await wait(() => typedAnswers.length === 2, 'explicit text answer retrieval');
  if (typedAnswers.some(value => !value.includes('两项具体行动'))) throw new Error('Wrong phone answer retrieved');
  await evaluate(desktop, `document.getElementById('typing-chinese').value='100';document.getElementById('typing-english').value='120';document.getElementById('typing-settings-form').requestSubmit();`);
  await wait(() => rates.chineseCpm === 100 && rates.englishWpm === 120, 'typing speed settings');
  checks.selectedTextAutoQuestion = true; checks.explicitAnswerRetrieval = true; checks.typingSettings = true;
  for (const page of ['pair', 'source', 'keys', 'assistant', 'knowledge']) {
    await evaluate(desktop, `document.getElementById('desktop-nav-${page}').click();if(document.getElementById('room-code').textContent!==${JSON.stringify(room)})throw new Error('Navigation replaced room');`);
    await snapshot(desktop, 'desktop-' + page);
  }
  for (const page of ['pair', 'chat']) {
    await evaluate(phone, `document.getElementById('mobile-nav-${page}').click();`);
    const fit = await evaluate(phone, `(()=>{if(document.documentElement.scrollWidth>innerWidth)throw new Error('Portrait page overflows');const nav=document.querySelector('#mobile-view .bottom-nav').getBoundingClientRect();if(nav.bottom>innerHeight+1)throw new Error('Navigation is below viewport: '+JSON.stringify({bottom:nav.bottom,viewport:innerHeight}));return true;})()`);
    if (!fit) throw new Error('Phone layout did not fit');
    await snapshot(phone, 'mobile-' + page);
  }
  const layout = await evaluate(phone, `(()=>{const list=document.getElementById('message-list').getBoundingClientRect();if(list.height<innerHeight*.60||document.querySelector('#mobile-view #composer')||document.querySelector('#mobile-view #llm-key'))throw new Error('Phone is not a pure reader');return {chatHeight:Math.round(list.height),viewportHeight:innerHeight};})()`);
  const safeAreas = await evaluate(phone, `(()=>{const root=document.documentElement;try{root.style.setProperty('--safe-area-inset-top','24px');root.style.setProperty('--safe-area-inset-bottom','16px');const title=document.querySelector('.topbar').getBoundingClientRect(),nav=document.querySelector('#mobile-view .bottom-nav').getBoundingClientRect();if(title.top<24||nav.bottom>innerHeight-15)throw new Error('System bars overlap the workspace');return true;}finally{root.style.removeProperty('--safe-area-inset-top');root.style.removeProperty('--safe-area-inset-bottom');}})()`);
  // Loading the production worklet is part of the check; this catches build URL/CSP failures.
  const worklet = await evaluate(desktop, `(async()=>{const ctx=new AudioContext({sampleRate:16000});const source=await fetch('/').then(r=>r.text());const entry=source.match(/src="([^\"]+assets[^\"]+\.js)"/)[1];const bundle=await fetch(entry).then(r=>r.text());const uri=bundle.match(new RegExp('data:(?:text|application)/javascript;base64,[A-Za-z0-9+/=]+'))?.[0];if(!uri)throw new Error('Production worklet missing');await ctx.audioWorklet.addModule(uri);const processor=new AudioWorkletNode(ctx,'pairo-voice-chunks');processor.disconnect();await ctx.close();return true;})()`);
  const prompterScroll = await testPrompterScroll(desktop, phone, evaluate);
  console.log(JSON.stringify({ ...checks, ...prompterScroll, navigationKeepsRoom: true, portraitFits: true, systemBarInsets: safeAreas, desktopSilent: true, productionWorklet: worklet, ...layout, consoleErrors: errors }));
  await fs.writeFile(path.join(output, 'workspace-result.json'), JSON.stringify({ ...checks, ...prompterScroll, systemBarInsets: safeAreas, layout, errors }, null, 2));
  clearTimeout(deadline); desktop.destroy(); phone.destroy();
  for (const socket of signaling.wss.clients) socket.terminate();
  signaling.wss.close(); signaling.server.close(); ui.close(); app.exit(errors.length ? 1 : 0);
}).catch(error => { console.error(error.stack); clearTimeout(deadline); app.exit(1); });

async function testPrompterScroll(desktop, phone, evaluate) {
  await evaluate(desktop, `{
    const fetchFixture=window.fetch;
    window.qaStreams=new Map();
    window.fetch=async(url,options)=>{
      const question=options?.body&&JSON.parse(options.body).messages.at(-1).content[0].text;
      if(!question?.startsWith('提词滚动夹具'))return fetchFixture(url,options);
      const encoder=new TextEncoder();
      return new Response(new ReadableStream({
        start(controller){
          qaStreams.set(question,(text,done)=>{
            if(text)controller.enqueue(encoder.encode('data: '+JSON.stringify({choices:[{delta:{content:text}}]})+'\\n\\n'));
            if(done){controller.enqueue(encoder.encode('data: [DONE]\\n\\n'));controller.close();qaStreams.delete(question);}
          });
        },
      }),{headers:{'Content-Type':'text/event-stream'}});
    };
    true;
  }`);
  const ask = async question => {
    await evaluate(desktop, `document.getElementById('question-input').value=${JSON.stringify(question)};document.getElementById('composer').requestSubmit();`);
    await wait(() => evaluate(desktop, `qaStreams.has(${JSON.stringify(question)})`), 'controlled streamed reply');
  };
  const chunk = (question, text, done = false) => evaluate(desktop, `qaStreams.get(${JSON.stringify(question)})(${JSON.stringify(text)},${done})`);
  const reading = () => evaluate(phone, `(()=>{
    const list=document.getElementById('message-list'), button=document.getElementById('follow-reading');
    const latest=Array.from(list.querySelectorAll('.prompter-entry')).at(-1), answer=latest?.children[1];
    const rect=list.getBoundingClientRect();
    return {top:list.scrollTop, height:list.clientHeight, remaining:list.scrollHeight-list.clientHeight-list.scrollTop,
      answerTop:answer?.getBoundingClientRect().top-rect.top, text:answer?.textContent, status:answer?.dataset.status,
      question:latest?.children[0].textContent, unread:button.textContent==='有新消息'&&button.classList.contains('prompter-unread'),
      title:button.textContent, disabled:button.disabled};
  })()`);
  function checkStart(value) {
    if (value.answerTop < -2 || value.answerTop > 24 || value.remaining < 150) {
      throw new Error('The reply opening is outside the reader viewport: ' + JSON.stringify({ top: value.top, answerTop: value.answerTop, remaining: value.remaining }));
    }
  }
  const first = '提词滚动夹具一', second = '提词滚动夹具二';
  const lines = '这是一行供提词器持续显示的合成内容。'.repeat(4) + '\n';
  await ask(first);
  await chunk(first, '第一段从这里开始朗读。\n');
  await wait(async () => (await reading()).text?.startsWith('第一段从这里开始朗读'), 'first answer text displayed');
  const opening = await reading();
  if (opening.answerTop < -2 || opening.answerTop >= opening.height) throw new Error('Initial short partial is outside the reader viewport');
  await chunk(first, '流式追加段落。\n' + lines.repeat(44));
  await wait(async () => (await reading()).text.includes('流式追加段落'), 'existing reply receives a streamed continuation');
  const afterAppend = await reading();
  if (Math.abs(afterAppend.top - opening.top) > 2 || Math.abs(afterAppend.answerTop - opening.answerTop) > 2 || afterAppend.remaining < 150) {
    throw new Error('Streaming displaced the answer opening');
  }

  // Move the scroll viewport to older messages while the existing reply is still live.
  await evaluate(phone, `document.getElementById('message-list').scrollTop=0`);
  await wait(async () => (await reading()).top === 0, 'reader moved to previous messages');
  await chunk(first, '离开后收到的续写。');
  await wait(async () => { const value = await reading(); return value.unread && value.text.includes('离开后收到的续写'); }, 'new message alert for streamed continuation');
  if ((await reading()).top !== 0) throw new Error('Streaming pulled the reader away from older messages');
  await evaluate(phone, `document.getElementById('follow-reading').click()`);
  checkStart(await reading());
  if ((await reading()).title !== '最新回复') throw new Error('Opening the reply did not clear the alert');
  await chunk(first, '', true);
  await wait(async () => (await reading()).status === 'complete', 'first reply finalizes');
  checkStart(await reading());

  await evaluate(phone, `document.getElementById('message-list').scrollTop=0`);
  await ask(second);
  await wait(async () => { const value = await reading(); return value.question === second && value.unread; }, 'new question alerts before it has an answer');
  if ((await reading()).top !== 0) throw new Error('New question pulled the reader out of the history');
  await chunk(second, '最新答复从这里开始。\n' + lines.repeat(24));
  await wait(async () => (await reading()).text?.startsWith('最新答复从这里开始'), 'second answer arrives while reading history');
  if ((await reading()).top !== 0 || !(await reading()).unread) throw new Error('Arriving reply changed the reader position or cleared its alert');
  await evaluate(phone, `document.getElementById('follow-reading').click()`);
  const secondOpening = await reading();
  checkStart(secondOpening);
  if (secondOpening.unread) throw new Error('The new answer alert remained after opening the reply');
  await chunk(second, '最新答复的结尾。', true);
  await wait(async () => (await reading()).status === 'complete', 'second reply finalizes');
  if (Math.abs((await reading()).top - secondOpening.top) > 2) throw new Error('Completing the latest reply moved the reader');
  await evaluate(desktop, `document.getElementById('clear-chat').click()`);
  await wait(async () => {
    const value = await reading();
    return value.disabled && !value.unread && value.top === 0 && !value.question;
  }, 'clearing the session resets the reader and its alert');
  return { streamKeepsAnswerOpening: true, historyAlertsOnQuestionAndContinuation: true, newMessageOpensAnswerStart: true };
}
