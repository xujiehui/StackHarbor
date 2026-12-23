'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { diagnose, sampleResources } = require('../src/diagnostics');

async function createEngine(context) {
  const userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nightshift-diagnostics-'));
  context.after(() => fs.rm(userDataDir, { recursive: true, force: true }));
  return { userDataDir, activeRuns: new Map(), keepAwake: { isActive: () => true } };
}

test('压力取最严格的上限，恢复后放开，采样不触碰在途任务或调用模型', async context => {
  const engine = await createEngine(context);
  engine.activeRuns.set('running', { terminate: () => assert.fail('不应终止任务') });
  await fs.mkdir(path.join(engine.userDataDir, 'worktrees/task-123'), { recursive: true });
  let freeMiB = 10;
  let memoryMiB = 500;
  let cpuPercent = 85;
  let tick = 0;
  context.mock.method(os, 'cpus', () => [{ times: { user: ++tick * cpuPercent, idle: tick * (100 - cpuPercent) } }]);
  context.mock.method(os, 'freemem', () => memoryMiB * 1024 ** 2);
  context.mock.method(fs, 'statfs', async () => ({ bavail: freeMiB, bsize: 1024 ** 2 }));
  context.mock.method(childProcess, 'execFile', (command, args, options, done) => {
    assert.equal(command, '/usr/bin/pmset');
    done(null, 'AC Power 5%', '');
  });
  const critical = await sampleResources(engine);
  assert.equal(critical.limit, 0);
  assert.match(critical.reason, /磁盘/);
  assert.equal(critical.worktrees, 1);
  freeMiB = 4096;
  assert.equal((await sampleResources(engine)).limit, 1);
  memoryMiB = 4096;
  assert.equal((await sampleResources(engine)).limit, 2);
  cpuPercent = 20;
  const recovered = await sampleResources(engine);
  assert.equal(recovered.limit, 3);
  assert.equal(recovered.activeRuns, 1);
});

test('缺少 Git 时仍独立检查两种 CLI，登录和版本不传出原始凭据', async context => {
  const engine = await createEngine(context);
  const commands = [];
  context.mock.method(fs, 'access', async location => {
    if (path.basename(location) === 'git') throw new Error('missing');
  });
  context.mock.method(childProcess, 'execFile', (command, args, options, done) => {
    if (command === '/usr/bin/pmset') return done(null, 'Battery Power 8%', '');
    commands.push([path.basename(command), ...args].join(' '));
    if (args[0] === '--version') return done(null, '1.2.3 SECRET', '');
    if (args[0] === 'auth') return done(null, '{"loggedIn":true,"email":"SECRET"}', '');
    done(new Error('SECRET'), '', 'Not logged in: SECRET');
  });
  const report = await diagnose(engine);
  assert.deepEqual(commands.sort(), ['claude --version', 'claude auth status', 'codex --version', 'codex login status']);
  assert.equal(report.tools[0].path, null);
  assert.equal(report.tools[1].version, '1.2.3');
  assert.equal(report.tools[1].login, '已登录');
  assert.equal(report.tools[2].login, '未登录');
  assert.equal(report.keepAwake.active, true);
  assert.equal(report.directories[1].status, '尚未创建');
  assert.doesNotMatch(JSON.stringify(report), /SECRET/);
  if (process.platform === 'darwin') assert.equal(report.resources.limit, 0);
});

test('普通脚本可重新检测，下载最新报告且不带本机路径', async () => {
  const elements = [];
  let exported;
  let count = 0;
  const document = {
    body: { append() {} }, getElementById: () => null,
    createElement() {
      const element = { isConnected: true, append() {}, setAttribute() {}, focus() {}, click() {},
        addEventListener(name, handler) { this[name] = handler; } };
      elements.push(element);
      return element;
    },
  };
  const desktop = { diagnose: async () => ({
    checkedAt: new Date().toISOString(), resources: { worktrees: ++count }, system: {}, keepAwake: {},
    directories: [{ name: 'data', path: '/Users/PRIVATE' }], tools: [{ name: 'git', path: '/PRIVATE/git' }],
  }) };
  const sandbox = { document, desktop, Blob, setTimeout() {}, URL: { createObjectURL(blob) { exported = blob; } } };
  vm.runInNewContext(await fs.readFile(require.resolve('../src/renderer/diagnostics'), 'utf8'), sandbox);
  await sandbox.showDiagnostics();
  await elements.find(element => element.textContent === '重新检测').click();
  elements.find(element => element.textContent === '导出脱敏报告').click();
  const text = await exported.text();
  assert.doesNotMatch(text, /PRIVATE/);
  assert.equal(JSON.parse(text).resources.worktrees, 2);
});
