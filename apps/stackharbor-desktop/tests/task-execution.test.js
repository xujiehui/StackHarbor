'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const source = readFileSync(require.resolve('../src/renderer/task-execution.js'), 'utf8');

function fixture() {
  const calls = [];
  const elements = [];
  const panel = { replaceChildren() { elements.length = 0; }, append() {} };
  const context = {
    Map, localShift: require('../src/renderer/local-shift'), demoMode: false, activeRepo: { repoPath: '/first' },
    activeSchedule: null, activeTaskSelection: null, backgroundActive: false, startingShift: false, switchingRepo: false, localActionId: null,
    stoppingLocal: false, inFlight: new Map(), loadFailed: false, lastSaveFailed: false, statusMeta: {},
    state: { tasks: [{ id: 'A', status: 'queued' }, { id: 'B', status: 'cooling_down' }, { id: 'C', status: 'needs_human' }] },
    desktop: { controlSchedule: action => calls.push(action), stopTask: identifier => calls.push(identifier) },
    showRecoveryCenter: () => calls.push('recovery'), renderAll() {}, redactSecrets: text => text,
    document: {
      getElementById: () => panel,
      createElement(tag) {
        const element = { tag, append() {} };
        elements.push(element);
        return element;
      },
    },
  };
  runInNewContext(source, context);
  context.renderTaskExecution();
  const find = key => elements.find(element => [element.textContent, element.type, element.tag].includes(key));
  function change(key, value) {
    const field = find(key);
    field.value = value;
    (field.oninput || field.onchange)();
  }
  return { context, panel, calls, find, change, read: () => JSON.parse(JSON.stringify(context.readTaskExecution())) };
}

test('默认全选，显式选择按仓库隔离，对话只选指定任务且重置为立即执行', () => {
  const { context, read, find, change } = fixture();
  assert.deepEqual(read(), { selectedTaskIds: ['A', 'B'], schedule: null });
  const first = find('checkbox');
  first.checked = false;
  first.onchange();
  assert.deepEqual(read().selectedTaskIds, ['B']);
  change('select', 'once');
  context.selectConversationTasks(['A', 'C']);
  assert.deepEqual(read(), { selectedTaskIds: ['A'], schedule: null });
  context.activeRepo.repoPath = '/second';
  assert.deepEqual(read().selectedTaskIds, ['A', 'B']);
  context.selectConversationTasks([]);
  assert.throws(read, /至少选择/);
  context.activeRepo.repoPath = '/first';
  assert.deepEqual(read().selectedTaskIds, ['A']);
});

test('不隐式添加前置，已验收且有提交的依赖可复用，循环依赖报错', () => {
  const { context, read } = fixture();
  const [parent, child] = context.state.tasks;
  child.dependsOn = ['A'];
  context.selectConversationTasks(['B']);
  assert.throws(read, /前置任务 A/);
  Object.assign(parent, { status: 'approved', commitSha: 'abc' });
  assert.deepEqual(read().selectedTaskIds, ['B']);
  Object.assign(parent, { status: 'queued', dependsOn: 'B' });
  context.selectConversationTasks(['A', 'B']);
  assert.throws(read, /循环依赖/);
});

test('校验首次时间、夜间下一时刻和有限周期次数', () => {
  const { change, read } = fixture();
  change('select', 'once');
  change('datetime-local', '2000-01-01T10:00');
  assert.throws(read, /执行时间/);
  const date = '2099-01-01T10:00';
  change('datetime-local', date);
  assert.deepEqual(read().schedule, { mode: 'once', startAt: Date.parse(date), occurrences: 1 });
  for (const mode of ['daily', 'weekly']) {
    change('select', mode);
    for (const count of ['0', '1.5', '31']) {
      change('number', count);
      assert.throws(read, /总次数/);
    }
    change('number', '30');
    assert.deepEqual(read().schedule, { mode, startAt: Date.parse(date), occurrences: 30 });
  }
  change('select', 'night');
  change('time', '');
  assert.throws(read, /执行时间/);
  change('time', '00:00');
  const tomorrow = new Date();
  tomorrow.setHours(24, 0, 0, 0);
  assert.deepEqual(read().schedule, { mode: 'night', startAt: Number(tomorrow), occurrences: 1 });
});

test('等待期只允许控制计划，执行中可停止单项，空闲可跳转，演示隐藏', async () => {
  const { context, find, calls, panel } = fixture();
  await find('人工处理 / 重试').onclick();
  assert.equal(context.state.selectedTriageId, 'C');
  assert.equal(context.state.activeTab, 'triage');
  await find('恢复中心').onclick();
  context.activeSchedule = { mode: 'daily', nextAt: Date.now(), remaining: 2, paused: false };
  context.backgroundActive = true;
  context.renderTaskExecution();
  assert.equal(find('checkbox').disabled, true);
  assert.equal(find('恢复中心').disabled, true);
  await find('暂停计划').onclick();
  context.activeSchedule.paused = true;
  context.renderTaskExecution();
  await find('恢复计划').onclick();
  await find('取消计划').onclick();
  context.activeSchedule = null;
  context.state.tasks[0].status = 'running';
  context.inFlight.set('A', {});
  context.renderTaskExecution();
  assert.equal(find('checkbox').disabled, true);
  await find('停止此任务').onclick();
  assert.deepEqual(calls, ['recovery', 'pause', 'resume', 'cancel', 'A']);
  context.demoMode = true;
  context.renderTaskExecution();
  assert.equal(panel.hidden, true);
  assert.equal(find('checkbox'), undefined);
});
