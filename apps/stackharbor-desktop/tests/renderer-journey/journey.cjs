'use strict';
// Load only the locally built application. Fixture data, no CLI, no remote requests.
const { JSDOM, VirtualConsole, ResourceLoader } = require('jsdom');
const fs = require('fs'),
  path = require('path'),
  assert = require('node:assert/strict');
const root = path.resolve(__dirname, '../../src/renderer');
const errors = [];
const bridge = {
  loadAiSettings: async () => ({ version: 1, provider: 'codex', models: { codex: '', claude: 'sonnet' } }),
  loadTeam: async () => ({ version: 1, revision: 0, roles: [], skills: [], servers: [], accounts: [], projects: {} }),
  loadState: async () => ({
    version: 1,
    selectedRepo: '/app',
    repositories: {
      '/app': {
        repo: { repoPath: '/app', name: 'Example', branch: 'main' },
        queue: { tasks: [], nextIdNum: 1, verifyCmd: 'true' },
      },
    },
  }),
  currentShift: async () => null,
  onEngineEvent: () => {},
  saveState: async (snapshot) => {
    if (rejectSave) return { ok: false, error: 'fixture' };
    saved = JSON.parse(JSON.stringify(snapshot));
    return { ok: true };
  },
  sampleResources: async () => ({ cpuPercent: 10, freeMemory: 1, totalMemory: 2 }),
  setKeepAwake: async () => ({ active: false }),
  updateTray: async () => {},
  copyText: async () => {},
  readExternal: async () => ({
    link: 'https://github.com/user/repo/issues/1',
    drafts: [{ title: 'Fixture issue', prompt: 'fixture text' }],
  }),
  listReports: async (path) => [
    {
      project: path,
      shiftStartedAt: 1,
      rows: [{ category: 'demo', status: '已验收', statusCode: 'approved', model: 'demo' }],
    },
  ],
  askConversation: async (request) => 'Fixture reply',
};
let saved,
  rejectSave = false;
class Local extends ResourceLoader {
  fetch(url) {
    const parsed = new URL(url);
    if (parsed.origin !== 'https://local.invalid') return null;
    let file = path.join(root, parsed.pathname);
    return file.startsWith(root + path.sep) && fs.existsSync(file) && file.endsWith('.js')
      ? Promise.resolve(fs.readFileSync(file))
      : null;
  }
}
const vc = new VirtualConsole();
vc.on('jsdomError', (e) => {
  errors.push(e);
  console.log('DOM ERROR', e.detail?.stack || e.message);
});
vc.on('error', (...e) => {
  errors.push(e);
  console.log('ERROR', ...e);
});
const dom = new JSDOM(fs.readFileSync(path.join(root, 'index.html'), 'utf8'), {
  url: 'https://local.invalid/',
  pretendToBeVisual: true,
  resources: new Local(),
  runScripts: 'dangerously',
  virtualConsole: vc,
  beforeParse(w) {
    w.nightshiftDesktop = bridge;
    w.confirm = () => true;
    w.matchMedia = () => ({ matches: false, addEventListener() {} });
    w.structuredClone = structuredClone;
    w.CSS = { escape: (x) => x };
    w.TextEncoder = TextEncoder;
    w.TextDecoder = TextDecoder;
    w.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    w.HTMLElement.prototype.scrollIntoView = function () {};
    w.HTMLElement.prototype.scrollTo = function () {};
    w.HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    w.HTMLDialogElement.prototype.close = function () {
      this.open = false;
      this.dispatchEvent(new w.Event('close'));
    };
  },
});
const w = dom.window,
  ev = (src) => w.eval(src),
  q = (s) => w.document.querySelector(s),
  click = (s) => {
    assert.ok(q(s), s);
    q(s).click();
  },
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function run() {
  await new Promise((r) => w.addEventListener('load', r));
  await wait(80);
  assert.equal(ev('modeReady && activeRepo.repoPath'), '/app');
  for (let name of [
    'home',
    'project',
    'queue',
    'requirements',
    'conversations',
    'team',
    'ai-settings',
    'monitor',
    'triage',
    'settings',
    'themes',
    'index',
    'tutorial',
    'tools',
    'workflows',
  ]) {
    ev(`navigateHarborPage('${name}')`);
    assert.equal(ev('state.activeTab'), name);
    console.log('nav', name);
  }
  ev("navigateHarborPage('requirements');editRequirement()");
  const panel = '#requirementEditor .harbor-external';
  q(panel).open = true;
  q(panel + ' textarea').value = '标题,描述,验收标准\n新任务,验收测试,执行校验';
  click('[data-import-local]');
  await wait(50);
  assert.equal(ev('state.tasks.length'), 0);
  assert.ok(q('#requirementEditor .harbor-requirement-warning').textContent.includes('已生成'));
  click('#requirementEditor .is-primary');
  await wait(50);
  assert.equal(ev('getWorkbenchData().requirements.length'), 1);
  assert.equal(ev('state.tasks.length'), 0);
  ev('var req = getWorkbenchData().requirements[0];enqueueRequirement(req,req.versions[0])');
  await wait(50);
  assert.equal(ev('state.tasks[0].title'), '新任务');
  assert.equal(ev('state.tasks[0].status'), 'queued');
  assert.equal(saved.repositories['/app'].queue.tasks.length, 1);
  assert.match(ev('requirementMarkdown(req,req.versions[0],state.tasks,activeRepo.name)'), /执行校验/);
  console.log('external draft + manual confirmation ok');
  ev('editRequirement()');
  q(panel).open = true;
  q(panel + ' input[type=url]').value = 'https://github.com/user/repo/issues/1';
  q(panel + ' input[type=password]').value = 'token-test';
  click('[data-import-online]');
  await wait(30);
  assert.equal(q(panel + ' input[type=password]').value, '');
  assert.ok(
    Array.from(w.document.querySelectorAll('#requirementEditor textarea')).some((el) => el.value === 'Fixture issue'),
  );
  ev("document.getElementById('requirementEditor').close();navigateHarborPage('queue')");
  console.log('remote draft ok');
  click('#openNewTaskModalBtn');
  q('#newTaskTitle').value = 'form title';
  q('#newTaskPrompt').value = 'sample';
  rejectSave = true;
  q('#newTaskForm').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
  await wait(60);
  assert.equal(ev('state.tasks.length'), 1);
  assert.equal(ev('state.nextIdNum'), 2);
  assert.equal(q('#newTaskTitle').value, 'form title');
  rejectSave = false;
  click('#retrySave');
  await wait(100);
  q('#newTaskForm').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
  await wait(60);
  assert.equal(ev('state.tasks.length'), 2);
  console.log('failed save rollback and manual retry ok');
  click('#openBatchModalBtn');
  q('#batchTextarea').value = '- [ ] one\n- [x] ignored\n- [ ] two';
  click('#confirmBatchBtn');
  await wait(80);
  assert.equal(ev('state.tasks.length'), 4);
  console.log('batch ok');
  ev(`repositories['/second']={repo:{name:'other',repoPath:'/second'},queue:createLocalState()};showShiftHistory()`);
  await wait(40);
  const scope = q('#shiftHistory select');
  scope.selectedIndex = 1;
  await scope.onchange();
  assert.match(q('#shiftHistory').textContent, /\/second/);
  assert.equal(q('#shiftHistory input[type=number]').disabled, true);
  console.log('cross-repo stats ok');
  q('#shiftHistory .modal-heading button').click();
  ev(
    `aiTeam.getRoles=()=>[{id:'planner',name:'规划',version:1,kind:'plan'},{id:'developer',name:'开发',version:1,kind:'execute'},{id:'reviewer',name:'复核',version:1,kind:'review'}];navigateHarborPage('workflows')`,
  );
  click('[data-workflow-template="0"]');
  assert.equal(w.document.querySelectorAll('[data-node]').length, 4);
  click('[data-save-workflow]');
  await wait(50);
  assert.equal(saved.repositories['/app'].queue.workbench.workflows[0].name, '需求开发');
  click('[data-workflow-saved="0"]');
  click('[data-apply-workflow]');
  await wait(40);
  q('#newTaskPrompt').value = '具体目标XYZ';
  q('#newTaskForm').dispatchEvent(new w.Event('submit', { cancelable: true, bubbles: true }));
  await wait(80);
  assert.equal(ev('state.tasks.length'), 5);
  assert.equal(ev('state.tasks[4].teamPlan.steps.length'), 4);
  assert.ok(ev("state.tasks[4].teamPlan.steps.every(s=>s.prompt.includes('具体目标XYZ'))"));
  assert.ok(!saved.repositories['/app'].queue.workbench.workflows[0].steps[0].prompt.includes('具体目标XYZ'));
  console.log('workflow persistence, reuse and task goal transfer ok');
  ev(
    `Object.assign(state.tasks[0],{status:'ready_for_review',shiftStartedAt:121,commitSha:'before',runs:[{id:'test-run',shiftStartedAt:121}]});state.selectedTriageId=state.tasks[0].id;state.triageFilter='all';navigateHarborPage('triage');renderAll()`,
  );
  click('#retryTaskBtn');
  q('#retryFeedbackInput').value = '回归意见';
  rejectSave = true;
  click('#submitRetryBtn');
  await wait(100);
  assert.equal(ev('state.tasks[0].status'), 'ready_for_review');
  assert.equal(ev('state.tasks[0].commitSha'), 'before');
  assert.equal(q('#retryFeedbackInput').value, '回归意见');
  rejectSave = false;
  click('#retrySave');
  await wait(100);
  bridge.recordConclusion = async (repo, id, text) => ({
    shiftStartedAt: 121,
    rows: [{ id, statusCode: 'returned', conclusion: text }],
  });
  q('#retryFeedbackInput').value = '回归意见';
  click('#submitRetryBtn');
  await wait(80);
  assert.equal(saved.repositories['/app'].queue.tasks[0].status, 'queued');
  assert.equal(saved.repositories['/app'].queue.tasks[0].reviewReturn.runId, 'test-run');
  console.log('rejection rollback and saved retry ok');
  ev("navigateHarborPage('conversations')");
  const field = q('[data-chat]').elements.content;
  field.value = '请为订单列表补充测试';
  field.dispatchEvent(new w.Event('input', { bubbles: true }));
  field.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
  assert.equal(ev('getWorkbenchData().conversations.length'), 0);
  field.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  await wait(150);
  assert.equal(ev('state.workbench.conversations[0].messages.length'), 2);
  assert.equal(ev('state.workbench.conversations[0].messages[1].content'), 'Fixture reply');
  click('[data-action=task][data-message-index="1"]');
  assert.equal(ev('state.tasks.length'), 5);
  q('[data-task]').requestSubmit();
  await wait(100);
  assert.equal(ev('state.tasks.length'), 6);
  assert.equal(ev('state.tasks[5].conversationMessageIndex'), 1);
  assert.equal(ev('state.tasks[5].conversationId === state.workbench.conversations[0].id'), true);
  console.log('conversation, IME, fixture reply and confirmed task creation ok');
  assert.equal(errors.length, 0);
  console.log('PASS');
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => {
    dom.window.close();
  });
