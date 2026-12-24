'use strict';

const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow, ipcMain } = require('electron');

const fixtureDirectory = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor-chat-v2-'));
const preloadFilename = path.join(fixtureDirectory, 'preload.cjs');
const referenceFilename = process.env.STACKHARBOR_UI_REFERENCE;
const screenshots = process.env.STACKHARBOR_UI_KEEP_SCREENSHOTS === '1';
const requests = [];
const rendererErrors = [];
let nextResponse = '真实接口替身：**已收到引用**。\n\n```sh\nnpm test\n```';
let savedSnapshot;
let rejectSave = false;
app.setPath('userData', fixtureDirectory);
app.dock?.hide();
app.on('window-all-closed', () => {});

// Only this isolated window receives the fixture bridge; no CLI or project engine is loaded.
fileSystem.writeFileSync(preloadFilename, `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('nightshiftDesktop', {
  loadAiSettings: async () => ({version:1,provider:'codex',models:{codex:'',claude:'sonnet'}}),
  loadTeam: async () => ({version:1,revision:0,roles:[],skills:[],servers:[],accounts:[],projects:{}}),
  loadState: async () => null, currentShift: async () => null, onEngineEvent: () => {},
  saveState: snapshot => ipcRenderer.invoke('chat-v2:save', snapshot),
  askConversation: request => ipcRenderer.invoke('chat-v2:ask', request),
  sampleResources: async () => ({cpuPercent:10,freeMemory:1,totalMemory:2}),
  setKeepAwake: async () => ({active:false}), updateTray: async () => {}, copyText: async () => {}
});`);
ipcMain.handle('chat-v2:ask', async (_event, request) => { requests.push(request); return nextResponse; });
ipcMain.handle('chat-v2:save', async (_event, snapshot) => {
  if (rejectSave) return { ok: false, error: 'fixture save rejected' };
  savedSnapshot = snapshot;
  return { ok: true };
});

function createWindow(preload) {
  const window = new BrowserWindow({ show: false, width: 1360, height: 860, useContentSize: true,
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
  window.webContents.on('console-message', event => { if (event.level === 'error') rendererErrors.push(event.message); });
  return window;
}

async function waitFor(window, expression) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await window.webContents.executeJavaScript(expression)) return;
    await delay(50);
  }
  throw new Error(`Chat condition failed: ${expression}\n${rendererErrors.join('\n')}`);
}

async function click(window, selector) {
  await window.webContents.executeJavaScript(`document.querySelector(${JSON.stringify(selector)}).click()`);
}

async function capture(window, name) {
  if (!screenshots) return;
  await window.webContents.executeJavaScript('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  fileSystem.writeFileSync(path.join(fixtureDirectory, `${name}.png`), (await window.webContents.capturePage()).toPNG());
}

async function run() {
  const window = createWindow(preloadFilename);
  const evaluate = expression => window.webContents.executeJavaScript(expression);
  await window.loadFile(path.join(__dirname, '../src/renderer/index.html'));
  await waitFor(window, 'modeReady && document.querySelector(".overview-hero")');
  await evaluate(`{
    activeRepo = {name:'StackHarbor',repoPath:${JSON.stringify(path.join(fixtureDirectory, 'project'))},branch:'main'};
    state = createLocalState();
    repositories[activeRepo.repoPath] = {repo:activeRepo,queue:state};
    state.workbench = {version:1,requirements:[],conversations:[
      {id:'thread-first',title:'多项目并行调度方案',createdAt:Date.now(),updatedAt:Date.now(),pinned:true,messages:[
        {role:'user',content:'我想同时给几个仓库排任务。如果一个项目执行失败，其他项目能继续吗？',createdAt:Date.now()},
        {role:'assistant',content:'可以。**只暂停出错的仓库**，其他项目就能继续执行。',provider:'codex',model:'',createdAt:Date.now()}]},
      {id:'thread-second',title:'另一条会话',createdAt:Date.now()-86400000,messages:[{role:'user',content:'正文搜索唯一关键字'},{role:'assistant',content:'历史答复',provider:'claude'}]}
    ]};
    state.tasks.push(createLocalTask({id:'T-cited',title:'引用任务',prompt:'只包含用户明确选择的任务说明。',provider:'codex'}));
    state.workbench.requirements.push({id:'R-plan',conversationId:'thread-first',conversationMessageIndex:1,title:'多项目调度',versions:[{version:1,original:'允许多项目独立收尾',acceptanceCriteria:['单项目失败不影响其他项目'],plan:[{title:'检查目标分支和工作区'},{title:'实现项目并发控制'},{title:'验证异常恢复'}]}]});
    updateModeControls();
    navigateHarborPage('conversations');
  }`);
  await waitFor(window, 'document.querySelector(".planCard") && !document.querySelector("[data-chat] textarea").disabled');
  if (referenceFilename) {
    const reference = createWindow();
    await reference.loadFile(referenceFilename);
    await waitFor(reference, 'Boolean(document.querySelector(".conversation"))');
    const measure = `(() => Object.fromEntries(['.conversation','.chatRail','.chatMain','.chatTop','.writeInner'].map(selector => {
      const element = document.querySelector(selector); const rectangle = element.getBoundingClientRect();
      return [selector,{x:rectangle.x,y:rectangle.y,width:rectangle.width,height:rectangle.height}];
    })))()`;
    const actual = await evaluate(measure);
    const expected = await reference.webContents.executeJavaScript(measure);
    for (const selector of ['.conversation', '.chatRail', '.chatMain', '.chatTop']) {
      for (const property of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(actual[selector][property] - expected[selector][property]) <= 1,
        `${selector}.${property}: actual ${actual[selector][property]} vs v2 ${expected[selector][property]}`);
    }
    assert.ok(Math.abs(actual['.writeInner'].width - expected['.writeInner'].width) <= 1, 'Composer reading width matches v2');
    await capture(reference, 'v2-reference');
    reference.destroy();
    console.log('PASS v2 conversation rail, main, header and composer width geometry');
  }
  await capture(window, 'v2-implemented');

  await click(window, '[data-action=context]');
  await waitFor(window, '!document.querySelector(".contextSheet").hidden');
  assert.equal(await evaluate('getComputedStyle(document.querySelector(".app-sidebar")).display'), 'flex');
  await click(window, '[data-action=context]');
  await evaluate(`{
    const search=document.querySelector('[data-conversation-search]');search.value='正文搜索唯一关键字';search.dispatchEvent(new Event('input',{bubbles:true}));
  }`);
  assert.equal(await evaluate('document.querySelectorAll("[data-thread-list] [data-session]").length'), 1);
  await evaluate(`{const search=document.querySelector('[data-conversation-search]');search.value='';search.dispatchEvent(new Event('input',{bubbles:true}));}`);

  await click(window, '[data-action=references]');
  await click(window, '[data-action=add-reference][data-reference-id="T-cited"]');
  await waitFor(window, 'document.querySelector("[data-quote-list]").textContent.includes("T-cited")');
  nextResponse = null;
  await evaluate(`{const field=document.querySelector('[data-chat]').elements.content;field.value='请结合引用说明';field.dispatchEvent(new Event('input',{bubbles:true}));field.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,isComposing:true}));}`);
  assert.equal(requests.length, 0, 'IME Enter must not send');
  await evaluate(`document.querySelector('[data-chat]').elements.content.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,shiftKey:true}))`);
  assert.equal(requests.length, 0, 'Shift Enter must not send');
  await evaluate(`document.querySelector('[data-chat]').elements.content.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await waitFor(window, '!renderConversations.sessions.get(activeRepo.repoPath).pending');
  assert.equal(requests.length, 1);
  assert.match(requests[0].messages.at(-1).content, /T-cited.*引用任务[\s\S]*明确选择的任务说明/);
  assert.equal(await evaluate('document.querySelector("[data-chat]").elements.content.value'), '请结合引用说明');
  assert.equal(await evaluate('state.workbench.conversations[0].messages.length'), 2, 'Canceled request does not add messages');
  nextResponse = '**答复** <img src=x onerror=alert(1)>\n\n```html\n<script>alert(1)</script>\n```';
  await evaluate(`document.querySelector('[data-chat]').elements.content.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true}))`);
  await waitFor(window, 'state.workbench.conversations[0].messages.length === 4 && !renderConversations.sessions.get(activeRepo.repoPath).pending');
  assert.equal(await evaluate('document.querySelectorAll(".answer img, .answer script").length'), 0);
  assert.ok(await evaluate('Boolean(document.querySelector(".answer strong")) && Boolean(document.querySelector(".answer pre"))'));
  assert.equal(await evaluate('state.workbench.conversations[0].messages[2].references[0].id'), 'T-cited');
  await click(window, '[data-action=task][data-message-index="3"]');
  assert.equal(await evaluate('state.tasks.length'), 1, 'Task conversion requires confirmation');
  await evaluate('document.querySelector("[data-task]").requestSubmit()');
  await waitFor(window, 'state.tasks.length === 2');
  assert.equal(await evaluate('state.tasks[1].conversationMessageIndex'), 3);
  await click(window, '[data-action=regenerate][data-message-index="1"]');
  await waitFor(window, 'state.workbench.conversations.length === 3 && !renderConversations.sessions.get(activeRepo.repoPath).pending');
  assert.equal(await evaluate('state.workbench.conversations.find(thread=>thread.id==="thread-first").messages.length'), 4);
  assert.equal(requests.at(-1).messages.length, 1, 'Regeneration sends only the prefix and preserves the original transcript');
  console.log('PASS references, Enter/IME safety, cancellation, real bridge, escaped formatting and per-turn task/regeneration');

  await click(window, '.chatTop [data-action=manage-thread]');
  await click(window, '[data-manage=pin]');
  await waitFor(window, 'state.workbench.conversations[0].pinned === true');
  await click(window, '.chatTop [data-action=manage-thread]');
  await click(window, '[data-manage=archive]');
  await waitFor(window, 'state.workbench.conversations[0].archived === true');
  assert.ok(savedSnapshot.repositories[path.join(fixtureDirectory, 'project')].queue.workbench.conversations[0].archived);
  await click(window, '.chatTop [data-action=manage-thread]');
  await click(window, '[data-manage=archive]');
  await waitFor(window, 'state.workbench.conversations[0].archived === false');
  rejectSave = true;
  await click(window, '.chatTop [data-action=manage-thread]');
  await click(window, '[data-manage=pin]');
  await waitFor(window, 'state.workbench.conversations[0].pinned === true && lastSaveFailed');
  rejectSave = false;
  await evaluate('lastSaveFailed=false;document.getElementById("storageWarning").hidden=true;renderAll()');
  console.log('PASS pin/archive/restore persistence and failed-save rollback');

  for (const width of [1024, 720, 390]) {
    window.setContentSize(width, 780);
    await waitFor(window, `innerWidth === ${width}`);
    await evaluate('navigateHarborPage("conversations")');
    const overflow = await evaluate('document.querySelector(".workspace-content").scrollWidth-document.querySelector(".workspace-content").clientWidth');
    assert.ok(overflow <= 1, `No conversation page overflow at ${width}px`);
    await click(window, '.chatTop [data-action=rail]');
    await waitFor(window, 'document.querySelector(".conversation").classList.contains("railOpen")');
    await click(window, '[data-action=rail-close]');
    await click(window, '.chatTop [data-action=context]');
    assert.ok(await evaluate('!document.querySelector(".contextSheet").hidden'));
    await capture(window, `v2-narrow-${width}`);
    await click(window, '[data-action=context-close]');
  }
  assert.deepEqual(rendererErrors, [], 'No renderer errors or unsafe HTML execution');
  window.destroy();
}

app.whenReady().then(run).then(() => {
  if (screenshots) console.log(`Screenshots: ${fixtureDirectory}`);
  else fileSystem.rmSync(fixtureDirectory, { recursive: true, force: true });
  console.log('STACKHARBOR V2 CONVERSATION SMOKE PASSED');
  app.exit(0);
}).catch(error => {
  console.error(error);
  console.error(`Chat artifacts: ${fixtureDirectory}`);
  app.exit(1);
});
