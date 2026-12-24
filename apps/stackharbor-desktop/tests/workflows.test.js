'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const tools = require('../src/renderer/workflows');
const { expandTeamTasks } = require('../src/team-plan');
const roles = [{ id: 'developer' }];
const step = (id, dependsOn = []) => ({
  stepId: id,
  roleId: 'developer',
  title: id,
  prompt: '目标：{{任务目标}}',
  dependsOn,
});

test('拖动后仍按稳定标识执行，支持并行、汇合和目标文字替换，不改变项目模板', () => {
  const steps = [step('merge', ['left', 'right']), step('right'), step('left')];
  const goal = '目标 $& 等于 $1';
  const plan = tools.materialize(tools.validate(steps, roles), goal);
  const tasks = expandTeamTasks([{ id: 'P', title: '主任务', status: 'queued', teamPlan: { steps: plan } }]);
  assert.deepEqual(tasks[1].dependsOn, ['P:left', 'P:right']);
  assert.equal(tasks[1].prompt, '目标：' + goal);
  assert.equal(steps[0].prompt, '目标：{{任务目标}}');
  assert.deepEqual(tasks[0].dependsOn, ['P:merge']);
});
test('拒绝环路、未授权角色、缺失步骤、重复标识、超长指令和空目标', () => {
  assert.throws(() => tools.validate([step('x', ['y']), step('y', ['x'])], roles), /循环/);
  assert.throws(() => tools.validate([step('x', ['ghost'])], roles), /不存在/);
  assert.throws(() => tools.validate([step('x'), step('x')], roles), /重复/);
  assert.throws(() => tools.validate([step('x')], []), /授权/);
  assert.throws(() => tools.materialize([step('x')], 'a'.repeat(20000)), /超过/);
  assert.throws(() => tools.materialize([step('x')], ' '), /目标/);
});
