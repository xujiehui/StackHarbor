'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const { parseDraft, createTasks, describeGraph, reorderQueue } = require('../src/renderer/planner');

test('Markdown 跳过已完成项和标题，编辑后的 JSON 可重新校验', () => {
  const drafts = parseDraft('# 需求\r\n- [x] 已完成\n- [ ] 实现\n1. 验证');
  assert.deepEqual(drafts.map(task => [task.title, task.dependsOn]), [['实现', ''], ['验证', 'D1']]);
  assert.deepEqual(parseDraft(JSON.stringify(drafts)), drafts);
  assert.throws(() => parseDraft('- [X] 完成'));
});

test('前向引用排序后映射为正式编号，不信任导入的执行状态', () => {
  const drafts = parseDraft('```json\n{"tasks":[{"title":"检查","dependsOn":"base"},{"id":"base","title":"开发","status":"published","model":"example","provider":"codex"}]}\n```');
  let counter = 40;
  const tasks = createTasks(drafts, () => `T-${++counter}`, config => ({ status: 'queued', ...config }));
  assert.equal(tasks[0].status, 'queued');
  assert.equal(tasks[0].provider, 'codex');
  assert.equal(tasks[1].dependsOn, 'T-41');
  assert.match(tasks[1].prompt, /验收：/);
});

test('拒绝环路、悬空引用、重复前置及错误字段', () => {
  assert.throws(() => parseDraft('[{"title":"甲","dependsOn":"D2"},{"title":"乙","dependsOn":"D1"}]'), /环路/);
  assert.throws(() => parseDraft('[{"title":"甲"},{"title":"乙","id":"D1"}]'), /重复/);
  for (const fields of [{ dependsOn: 'missing' }, { dependsOn: ['a', 'b'] }, { dependsOn: ['a', 'a'] }, { dependencies: [] },
    { title: ' ' }, { plannedFiles: ['../outside'] }, { estimateMinutes: 0 }, { model: '--flag' }, { provider: 'other' }]) {
    assert.throws(() => parseDraft(JSON.stringify([{ title: '实现', ...fields }])));
  }
  for (const budget of [-1, 0, 1000]) assert.equal(Object.hasOwn(parseDraft(JSON.stringify([{ title: '实现', budget }]))[0], 'budget'), false);
});

test('菱形依赖按拓扑映射，关键路径只计最长分支，所有前置均参与阻塞及调序检查', () => {
  const rows = [
    { id: 'D', title: '汇合', dependsOn: ['B', 'C'] },
    { id: 'C', title: '分支二', dependsOn: ['A'], estimateMinutes: 10 },
    { id: 'B', title: '分支一', dependsOn: 'A', estimateMinutes: 40 },
    { id: 'A', title: '基础', dependsOn: [] },
  ];
  const drafts = parseDraft(JSON.stringify(rows));
  assert.deepEqual(drafts.map(task => task.id), ['A', 'B', 'C', 'D']);
  let counter = 0;
  const tasks = createTasks(drafts, () => `T${++counter}`, task => ({ ...task, status: 'queued' }));
  assert.deepEqual(tasks.map(task => task.dependsOn), ['', 'T1', 'T1', ['T2', 'T3']]);
  tasks[1].status = 'approved';
  const graph = describeGraph(tasks);
  assert.match(graph.summary, /T1 → T2 → T4 · 100 分钟/);
  assert.match(graph.lines[3], /T2 \+ T3 → T4.*T2 缺少提交.*T3 状态 queued.*人工汇合/);
  assert.throws(() => reorderQueue(tasks, tasks[3], -1), /前置/);
  tasks[1].status = 'queued';
  assert.ok(reorderQueue(tasks, tasks[1], 1));
  assert.throws(() => reorderQueue(tasks, tasks[3], -1), /前置/);
  rows[1].dependsOn = ['A', 'D'];
  assert.throws(() => parseDraft(JSON.stringify(rows)), /环路/);
  rows[1].dependsOn = ['A', 'A'];
  assert.throws(() => parseDraft(JSON.stringify(rows)), /dependsOn/);
});

test('依赖图显示计划耗时、路径重叠和缺少前置提交', () => {
  const tasks = parseDraft('开发\n测试').map(task => ({ ...task, plannedFiles: ['src/app.js'], status: 'queued' }));
  tasks[0].status = 'approved';
  const graph = describeGraph(tasks);
  assert.match(graph.summary, /D1 → D2 · 60 分钟/);
  assert.match(graph.summary, /冲突：src\/app.js/);
  assert.match(graph.lines[1], /缺少提交/);
  tasks[0].commitSha = 'abc';
  assert.doesNotMatch(describeGraph(tasks).lines[1], /阻塞/);
  assert.match(describeGraph(tasks.slice(1)).lines[0], /缺少前置/);
});

test('只交换排队任务，不允许越过前置项', () => {
  const tasks = parseDraft('开发\n测试').map(task => ({ ...task, status: 'queued' }));
  assert.throws(() => reorderQueue(tasks, tasks[1], -1), /前置/);
  tasks.push({ id: 'done', status: 'approved' }, { id: 'other', status: 'queued' });
  assert.equal(reorderQueue(tasks, tasks[3], -1), true);
  assert.deepEqual(tasks.map(task => task.id), ['D1', 'other', 'done', 'D2']);
});

function openPlanner() {
  const controls = new Map();
  const element = () => ({ style: {}, append() {}, showModal() {}, querySelector(selector) {
    if (!controls.has(selector)) controls.set(selector, element());
    return controls.get(selector);
  } });
  let allocated = 0;
  let saved = 0;
  const context = { window: {}, document: { createElement: element, body: element() }, activeRepo: {}, loadFailed: false,
    getAiDefaults: provider => ({ provider: provider || 'codex', model: '' }),
    state: { tasks: [] }, inFlight: new Map(), allocateTaskId: () => `T-${++allocated}`, createLocalTask: task => task,
    renderAll() {}, persistState() { saved++; return true; } };
  runInNewContext(readFileSync(require.resolve('../src/renderer/planner'), 'utf8'), context);
  context.window.showPlanner();
  return { context, controls, allocations: () => allocated, saves: () => saved };
}

test('模型调用与入队分别确认，错误不覆盖原需求', async () => {
  const { context, controls, allocations } = openPlanner();
  const editor = controls.get('textarea');
  const generate = controls.get('[data-generate]');
  const confirm = controls.get('[data-confirm]');
  editor.value = '原始需求';
  let calls = 0;
  context.desktop = { generatePlan(options) {
    calls++;
    assert.deepEqual({ ...options }, { requirements: '原始需求', provider: 'codex', model: '', confirmed: true });
    if (calls === 1) throw new Error('拆解失败');
    return [{ ...parseDraft('生成的草稿')[0], model: 'sonnet' }];
  } };
  context.window.confirm = message => {
    assert.match(message, /Codex CLI/);
    assert.match(message, /模型 CLI 默认/);
    assert.match(message, /敏感数据/);
    assert.match(message, /替换当前计划，不会自动入队或执行/);
    assert.doesNotMatch(message, /费用|计费|预算/);
    return false;
  };
  await generate.onclick();
  assert.equal(calls, 0);
  context.window.confirm = () => true;
  await generate.onclick();
  assert.equal(editor.value, '原始需求');
  assert.ok(confirm.disabled);
  await generate.onclick();
  assert.equal(allocations(), 0);
  assert.equal(confirm.disabled, false);
  await confirm.onclick();
  assert.equal(context.state.tasks[0].title, '生成的草稿');
});

test('普通脚本仅在确认已校验内容后创建，不重复入队，运行时禁止写入', async () => {
  const { context, controls, allocations, saves } = openPlanner();
  const editor = controls.get('textarea');
  const preview = controls.get('[data-preview]');
  const confirm = controls.get('[data-confirm]');
  editor.value = '开发';
  preview.onclick();
  assert.equal(allocations(), 0);
  editor.value = '测试';
  editor.oninput();
  await confirm.onclick();
  preview.onclick();
  context.state.shiftActive = true;
  await confirm.onclick();
  assert.equal(allocations(), 0);
  context.state.shiftActive = false;
  await confirm.onclick();
  await confirm.onclick();
  assert.equal(allocations(), 1);
  assert.equal(saves(), 1);
  assert.equal(context.state.tasks[0].title, '测试');
});
