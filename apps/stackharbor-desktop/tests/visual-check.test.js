'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const privacy = require('../src/renderer/privacy');

function setup() {
  const fields = [];
  const form = { elements: fields };
  const notice = {};
  const results = createElement();
  function createElement() {
    return {
      children: [], append(child) { this.children.push(child); }, replaceChildren() { this.children = []; },
      get childElementCount() { return this.children.length; },
      set innerHTML(markup) {
        for (const [, name] of markup.matchAll(/name="(\w+)"/g)) fields.push(fields[name] = { value: '' });
      },
      querySelector(selector) { return selector === 'form' ? form : selector === 'section' ? results : notice; },
      showModal() {},
    };
  }
  const task = { id: 'T1', shiftStartedAt: 123 };
  const saves = [];
  const state = { tasks: [task] };
  const desktop = {};
  const context = vm.createContext({ ...privacy, URL, desktop, state, activeRepo: { repoPath: '/repo' },
    document: { createElement, body: createElement() }, localActionId: null, inFlight: new Map(),
    startingShift: false, switchingRepo: false, persistState: async () => Boolean(saves.push(structuredClone(state))),
  });
  vm.runInContext(fs.readFileSync(require.resolve('../src/renderer/visual-check'), 'utf8'), context);
  const container = createElement();
  context.renderVisualCheck(task, container);
  container.children[0].onclick();
  fields.beforeUrl.value = 'http://127.0.0.1:3000/';
  fields.afterUrl.value = 'http://[::1]:3001/';
  fields.dataLabel.value = '样例';
  fields.actions.value = '[{"type":"fill","selector":"#search","value":"临时输入"}]';
  const submit = () => form.onsubmit({ preventDefault() {} });
  return { desktop, task, context, fields, notice, results, submit, saves };
}

test('非回环服务、缺少数据标识或错误动作不能启动验收', async () => {
  for (const [name, value] of [['beforeUrl', 'https://localhost'], ['afterUrl', 'http://localhost.example'],
    ['beforeUrl', 'http://user@localhost'], ['dataLabel', ' '], ['actions', '{'], ['actions', '{}'],
    ['actions', '[{"type":"eval","selector":"div"}]'], ['actions', '[{"type":"fill","selector":"div"}]']]) {
    const { fields, desktop, submit, context } = setup();
    let called = false;
    desktop.runVisualCheck = () => { called = true; };
    fields[name].value = value;
    await submit();
    assert.equal(called, false);
    assert.equal(context.localActionId, null);
  }
});

test('保存对比结果而非输入和重复报告，展开时才读取相对路径截图', async () => {
  const { desktop, submit, results, saves } = setup();
  const screenshots = ['before.png', 'after.png', 'diff.png'];
  const calls = [];
  desktop.runVisualCheck = async (repoPath, taskId, options) => ({
    ...options, summary: '完成', screenshots, report: { summary: '最新报告' },
    results: [{ width: 320, height: 640, changedPixels: 12, totalPixels: 204800, beforeOverflow: 0, afterOverflow: 8,
      consoleErrors: ['错误'], requestErrors: ['请求失败'], beforeImage: screenshots[0], afterImage: screenshots[1], diffImage: screenshots[2] }],
  });
  desktop.visualImage = async (...args) => { calls.push(args); return 'data:image/png;base64,AA=='; };
  await submit();
  assert.equal(saves[0].lastShiftReport.summary, '最新报告');
  assert.doesNotMatch(JSON.stringify(saves[0].tasks), /最新报告|http:|临时输入|actions/);
  assert.deepEqual(calls, []);
  const details = results.children[1];
  assert.match(details.children[0].textContent, /12\/204800.*0px → 8px.*控制台 1.*请求异常 1/);
  details.open = true;
  await details.ontoggle();
  assert.deepEqual(calls, screenshots.map(path => ['/repo', 'T1', path]));
});

test('取消时保留旧结果，对比结束前禁止并发导出', async () => {
  const { desktop, task, context, fields, submit, saves } = setup();
  task.visual = { summary: '旧结果', results: [] };
  let exports = 0;
  desktop.exportEvidence = () => { exports++; };
  desktop.runVisualCheck = () => new Promise(resolve => { desktop.cancelVisualCheck = () => resolve({ canceled: true }); });
  const pending = submit();
  assert.equal(context.localActionId, task.id);
  await fields.exportBundle.onclick();
  assert.equal(exports, 0);
  await fields.stop.onclick();
  await pending;
  assert.equal(context.localActionId, null);
  assert.equal(task.visual.summary, '旧结果');
  assert.deepEqual(saves, []);
});

test('结论更新报告，证据包按任务班次导出', async () => {
  const { desktop, fields, saves, notice } = setup();
  desktop.recordConclusion = async (...args) => ({ args });
  fields.conclusion.value = ' 通过 ';
  await fields.save.onclick();
  assert.equal(saves[0].tasks[0].conclusion, '通过');
  assert.deepEqual(saves[0].lastShiftReport.args, ['/repo', 'T1', '通过']);
  desktop.exportEvidence = async (...args) => ({ path: args.join('/') });
  await fields.exportBundle.onclick();
  assert.match(notice.textContent, /\/repo\/123/);
  assert.equal(saves.length, 1);
});
