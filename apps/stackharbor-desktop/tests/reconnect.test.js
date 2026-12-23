'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function offlineSession() {
  const state = { shiftStartedAt: 100, shiftActive: true, maxConcurrency: 2, verifyCmd: 'true',
    tasks: [{ id: 'waiting', provider: 'claude', status: 'queued', spent: 0, attempt: 0 }] };
  const stored = structuredClone(state);
  const notice = {};
  const resumed = [];
  const context = vm.createContext({ state, navigator: { onLine: false }, activeRepo: { repoPath: '/repo' },
    document: { getElementById: () => notice }, inFlight: new Map(), pausedByUser: false,
    redactSecrets: String, tickLocalShift: () => resumed.push('resume'),
    desktop: {
      checkConnection: async () => ({ errors: [], warnings: [] }),
      loadState: async () => ({ repositories: { '/repo': { queue: stored } } }),
      sampleResources: async () => ({ limit: 2 }),
    } });
  vm.runInContext(fs.readFileSync(require.resolve('../src/renderer/operations'), 'utf8'), context);
  assert.equal(context.allowResourceDispatch(100), false);
  context.navigator.onLine = true;
  return { context, stored, resumed, notice };
}

test('重新联网时，已落盘的执行记录不一致则不派单，五次失败后暂停', async () => {
  const { context, stored, resumed, notice } = offlineSession();
  stored.tasks[0].attempt = 1;
  for (let attempt = 0; attempt < 5; attempt++) await context.sampleDispatchConditions(1);
  assert.match(notice.textContent, /不一致/);
  assert.equal(context.pausedByUser, true);
  assert.deepEqual(resumed, []);
});

test('联网后等待在途任务结束；重新核对登录与队列后才恢复', async () => {
  const { context, resumed } = offlineSession();
  context.inFlight.set('running', {});
  await context.sampleDispatchConditions(1);
  context.inFlight.clear();
  context.desktop.checkConnection = async () => ({ errors: ['未登录'], warnings: [] });
  await context.sampleDispatchConditions(1);
  assert.deepEqual(resumed, []);
  context.desktop.checkConnection = async () => ({ errors: [], warnings: [] });
  await context.sampleDispatchConditions(1);
  assert.deepEqual(resumed, ['resume']);
});
