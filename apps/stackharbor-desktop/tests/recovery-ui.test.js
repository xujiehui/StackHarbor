'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function setup() {
  const elements = [];
  const listeners = {};
  function createElement(tag) {
    const element = { tag, value: '', append() {}, remove() {}, showModal() { this.open = true; },
      close() { this.open = false; this.onclose(); } };
    elements.push(element);
    return element;
  }
  const task = { id: 'T1', title: '样例', checkpoint: '验证', status: 'needs_human', commitSha: 'abc123',
    worktree: { branchName: 'test-branch', worktreePath: '/fake/work' }, spent: 2 };
  const saves = [];
  const confirmations = [];
  const context = vm.createContext({
    document: { createElement, body: createElement('body'), getElementById: identifier => ({
      addEventListener(event, callback) { listeners[identifier] = callback; },
    }) },
    state: { tasks: [task], crossReview: { enabled: true }, shiftActive: false },
    activeRepo: { repoPath: '/fake/repo' }, localActionId: null, inFlight: new Map(), startingShift: false, switchingRepo: false,
    desktop: { inspectRecovery: async () => ({ safe: true, message: '现场正常' }) },
    window: { confirm(message) { confirmations.push(message); return true; } },
    persistState: async () => { saves.push(structuredClone(task)); return true; },
    redactSecrets: String, renderAll() {}, showToast() {}, showCrossReviewSettings() {}, showFallbackSettings() {},
    showDiagnostics() {}, showGateSettings() {}, showPlanner() {}, showProjectSettings() {}, showShiftHistory() {}, showProjects() {},
  });
  vm.runInContext(fs.readFileSync(require.resolve('../src/renderer/operations'), 'utf8'), context);
  context.bindOperations();
  const click = label => elements.find(element => element.textContent === label).onclick();
  return { context, listeners, elements, click, task, saves, confirmations };
}

test('恢复展示现场，核实失败、取消确认均不入队，旧入口仍可用', async () => {
  const { context, listeners, elements, click, task, saves, confirmations } = setup();
  await listeners.recoveryButton();
  const description = elements.find(element => element.tag === 'p').textContent;
  assert.match(description, /验证.*test-branch.*\/fake\/work.*abc123/);
  assert.doesNotMatch(description, /费用|\$\d/);
  const inspections = [];
  context.desktop.inspectRecovery = async (...args) => ({ safe: inspections.push(args) > 1, message: '现场' });
  await click('原工作区续跑');
  assert.deepEqual(inspections, [['/fake/repo', 'T1']]);
  assert.equal(confirmations.length, 0);
  context.window.confirm = () => false;
  await click('仅重跑门禁（无 AI）');
  assert.equal(task.status, 'needs_human');
  assert.deepEqual(saves, []);
  await click('检查现场及打回选项');
  assert.equal(context.state.selectedTriageId, task.id);
});

test('两种恢复只保存队列，交叉审查开启时说明门禁不直接进入验收', async () => {
  for (const verifyOnly of [true, false]) {
    const { context, listeners, click, task, saves, confirmations } = setup();
    task.verifyOnly = !verifyOnly;
    task.status = 'budget_halted';
    const expected = { ...task, verifyOnly, status: 'queued', commitSha: '' };
    await listeners.recoveryButton();
    await click(verifyOnly ? '仅重跑门禁（无 AI）' : '原工作区续跑');
    assert.match(confirmations[0], /现场正常/);
    if (verifyOnly) assert.match(confirmations[0], /不会直接进入验收/);
    assert.deepEqual(saves, [expected]);
    assert.equal(context.state.shiftActive, false);
  }
});

test('保存失败回滚；核实期间关闭窗口后不再确认', async () => {
  const { context, listeners, click, task, confirmations } = setup();
  const original = structuredClone(task);
  context.persistState = async () => false;
  await listeners.recoveryButton();
  await click('原工作区续跑');
  assert.deepEqual(task, original);
  const pending = click('原工作区续跑');
  await click('关闭恢复中心');
  await pending;
  assert.equal(confirmations.length, 1);
  assert.equal(context.localActionId, null);
});

test('凭据只交给桌面接口，空保存不删除，异常不回显，删除需确认', async () => {
  const { context, listeners, elements, click, saves } = setup();
  const calls = [];
  context.desktop.configureCredentials = async (provider, value) => {
    calls.push([provider, value]);
    if (value) throw new Error(value);
  };
  await listeners.credentialsButton();
  for (const name of ['Claude', 'Codex']) {
    const input = elements.find(element => element.placeholder === `${name} API Key`);
    assert.equal(input.type, 'password');
    assert.equal(input.autocomplete, 'off');
    await click(`保存 ${name}`);
    input.value = 'fake-value';
    await click(`保存 ${name}`);
    assert.equal(input.value, '');
    assert.doesNotMatch(JSON.stringify([context.state, elements]), /fake-value/);
    context.window.confirm = () => false;
    await click(`删除 ${name}`);
    context.window.confirm = () => true;
    await click(`删除 ${name}`);
  }
  assert.deepEqual(calls, [['claude', 'fake-value'], ['claude', ''], ['codex', 'fake-value'], ['codex', '']]);
  assert.deepEqual(saves, []);
});
