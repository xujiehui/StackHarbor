'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const source = readFileSync(require.resolve('../src/renderer/workbench.js'), 'utf8');

function fixture() {
  const version = { version: 2, original: '原文', acceptanceCriteria: ['验收'], plan: [{ title: '拆单' }] };
  const requirements = [{ id: 'R-1', title: '计划', versions: [version] },
    { id: 'R-2', versions: [version, { ...version, taskIds: ['T-1'] }] }, { id: 'R-3', versions: [{ plan: [] }] }];
  const tasks = ['needs_human', 'approved', 'running', 'ready_for_review', 'queued'].map((status, index) =>
    ({ id: `T-${index}`, title: status, status }));
  tasks[0].reason = '<检查失败>';
  const profile = { repo: { name: '乙', repoPath: '/b' }, queue: { tasks, workbench: { requirements } } };
  const element = () => ({ children: [], append(...items) { this.children.push(...items); }, showModal() { this.open = true; }, replaceChildren() { this.children = []; } });
  const root = element();
  const context = {
    demoMode: false, demoProject: '演示', switchingRepo: false, activeRepo: { repoPath: '/a' }, state: { activeTab: 'home', tasks: [] },
    statusMeta: {}, repositories: { '/b': profile }, expandedPrompts: new WeakSet(), CSS: { escape: String },
    async switchProject(path) { context.activeRepo = context.repositories[path].repo; context.state = context.repositories[path].queue; },
    document: { body: element(), createElement: element, getElementById: () => root,
      querySelector(selector) { return { click() { context.tab = selector; }, focus() {}, scrollIntoView() { context.target = selector; } }; } },
  };
  runInNewContext(source, context);
  runInNewContext(readFileSync(require.resolve('../src/renderer/requirements.js'), 'utf8'), context);
  return { context, root, entries: context.collectWorkbenchEntries(profile) };
}

test('仅最新未入队计划待确认；已验收不计入待验收，展示真实受阻原因', () => {
  const { entries } = fixture();
  assert.deepEqual(Array.from(entries, item => item.group), ['待我确认', '执行受阻', '已结束', '正在执行', '待验收', '待执行']);
  assert.match(entries[1].reason, /<检查失败>/);
  assert.ok(entries.every(item => item.next));
});

test('跨项目定位需求、日志、交付和展开的队列任务', async () => {
  const { context, entries } = fixture();
  await context.openWorkbenchEntry(entries[0], false);
  assert.equal(context.activeRepo.repoPath, '/b');
  assert.match(context.target, /data-requirement-id="R-1"/);
  await context.openWorkbenchEntry(entries[3], false);
  assert.equal(context.state.selectedMonitorRunId, 'T-2');
  await context.openWorkbenchEntry(entries[4], false);
  assert.equal(context.state.selectedTriageId, 'T-3');
  await context.openWorkbenchEntry(entries[5], false);
  assert.match(context.target, /data-prompt-index="4"/);
  assert.ok(context.expandedPrompts.has(entries[5].task));
});

test('切换失败只读呈现目标项目，不操作当前同号任务', async () => {
  const { context, entries } = fixture();
  context.state.tasks.push({ id: 'T-0' });
  const before = structuredClone(context.state);
  context.switchProject = async () => { throw new Error('项目锁定'); };
  await context.openWorkbenchEntry(entries[1], false);
  const [dialog] = context.document.body.children;
  assert.ok(dialog.open);
  assert.match(dialog.children[0].textContent, /只读快照 · 乙.*项目锁定.*<检查失败>/s);
  assert.equal(dialog.children[1].textContent, '关闭');
  assert.deepEqual(context.state, before);
  assert.equal(context.tab, undefined);
});

test('演示不展示本地事项，旧入口不触发项目切换', async () => {
  const { context, root, entries } = fixture();
  context.demoMode = true;
  context.activeRepo = null;
  context.renderWorkbenchOverview();
  assert.doesNotMatch(JSON.stringify(root), /<检查失败>|乙/);
  await context.openWorkbenchEntry(entries[0], false);
  assert.equal(context.activeRepo, null);
});

function descendants(element) {
  return [element, ...element.children.flatMap(descendants)];
}

test('项目概览按需求最新版本展示状态，定位草稿、已入队需求、任务和交付', async () => {
  const { context, root } = fixture();
  await context.switchProject('/b');
  context.state.activeTab = 'project';
  Object.assign(context.state.tasks[1], { requirementId: 'R-2', requirementVersion: 2, conclusion: '<验收通过>', commitSha: 'abcd123' });
  Object.assign(context.state.workbench.requirements[2], { title: '待整理', versions: [{ version: 1, plan: [] }] });
  context.renderWorkbenchOverview();
  const rows = descendants(root).filter(element => element.onclick);
  const locate = title => rows.find(row => row.children[0]?.textContent.startsWith(title));
  assert.equal(locate('R-1').children[1].textContent, 'v2 · 待确认');
  assert.equal(locate('R-2').children[1].textContent, 'v2 · 已验收');
  assert.equal(locate('R-3').children[1].textContent, 'v1 · 草稿');
  for (const identifier of ['R-2', 'R-3']) {
    await locate(identifier).onclick();
    assert.ok(context.target.includes(`data-requirement-id="${identifier}"`));
  }
  await locate('T-4').onclick();
  assert.match(context.target, /data-prompt-index="4"/);
  await rows.find(row => row.children[1]?.textContent.includes('<验收通过> · abcd123')).onclick();
  assert.equal(context.state.selectedTriageId, 'T-1');
});

test('执行记录保留历史重试快照；旧记录、仅验证不标引用，并可定位任务日志', async () => {
  const { context, root } = fixture();
  context.state.activeTab = 'project';
  const snapshot = { version: 4, techStack: '旧技术栈', background: '<背景>', conventions: '约定\n第二行', decisions: '技术决策正文' };
  context.getProjectContextSnapshot = () => ({ techStack: '当前技术栈' });
  context.showProjectKnowledge = () => { context.knowledgeOpened = true; };
  context.state.tasks.push({ id: 'T-8', title: '重试', status: 'running', runs: [
    { startedAt: 1, status: 'needs_human' }, { startedAt: 2, projectContext: snapshot },
    { startedAt: 3, verifyOnly: true, projectContext: null },
  ] });
  context.renderWorkbenchOverview();
  const elements = descendants(root);
  elements.find(element => element.textContent === '技术栈与知识库').onclick();
  assert.ok(context.knowledgeOpened);
  assert.ok(elements.some(element => element.textContent === '技术栈：当前技术栈'));
  const records = elements.filter(element => element.children[0]?.textContent.includes('重试 · 第'));
  assert.equal(records.length, 3);
  assert.match(records[0].children[0].textContent, /第 3 次 · 仅验证/);
  assert.doesNotMatch(JSON.stringify([records[0], records[2]]), /引用项目知识/);
  const history = descendants(records[1]).map(element => element.textContent).join('\n');
  assert.match(history, /引用项目知识 · v4.*旧技术栈.*<背景>.*约定\n第二行.*技术决策正文/s);
  assert.doesNotMatch(history, /当前技术栈/);
  await records[1].children.at(-1).onclick();
  assert.equal(context.state.selectedMonitorRunId, 'T-8');
});

test('旧项目浏览空态不写回工作台数据', () => {
  const { context, root } = fixture();
  context.state.activeTab = 'project';
  context.renderWorkbenchOverview();
  assert.match(JSON.stringify(root), /暂无需求.*暂无任务.*暂无执行记录.*暂无交付结果/);
  assert.equal(context.state.workbench, undefined);
});
