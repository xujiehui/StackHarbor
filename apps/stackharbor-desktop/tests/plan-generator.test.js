'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { existsSync, readdirSync } = require('node:fs');
const { generatePlan } = require('../src/plan-generator');

const options = { requirements: '保密的原始需求', confirmed: true, provider: 'claude', model: 'sonnet' };
const draft = { id: 'D1', title: '编辑', prompt: '增加编辑功能', dependsOn: '', provider: 'claude', model: 'sonnet',
  plannedFiles: [], estimateMinutes: 20, risk: '覆盖', scope: '编辑器', acceptance: '可以保存修改' };

function mockClaude(context, respond) {
  const directories = [];
  context.mock.method(childProcess, 'execFile', (file, args, settings, callback) => {
    directories.push(settings.cwd);
    assert.deepEqual(readdirSync(settings.cwd), []);
    assert.equal(file, 'claude');
    assert.ok(settings.timeout > 0 && settings.timeout <= 120000);
    assert.equal(settings.killSignal, 'SIGKILL');
    assert.ok(!settings.shell && !args.includes(options.requirements));
    assert.equal(args[args.indexOf('--tools') + 1], '');
    assert.ok(args.includes('--strict-mcp-config') && args.includes('--no-session-persistence'));
    assert.ok(!args.includes('--max-budget-usd'));
    return { stdin: { on() {}, end(input) {
      assert.equal(input, options.requirements);
      respond(callback);
    } } };
  });
  context.after(() => directories.forEach(directory => assert.equal(existsSync(directory), false)));
  return directories;
}

test('未确认、空输入和无效工具不得启动 CLI', async context => {
  const directories = mockClaude(context, () => assert.fail());
  for (const invalid of [{ confirmed: false }, { requirements: ' ' }, { provider: 'other' }, { model: '--flag' }]) {
    await assert.rejects(generatePlan({ ...options, ...invalid }));
  }
  assert.equal(directories.length, 0);
});

test('隔离运行，仅返回通过严格校验的草稿，禁止执行字段、缺项、环路和非 JSON', async context => {
  let result = JSON.stringify([draft]);
  mockClaude(context, callback => callback(null, JSON.stringify({ subtype: 'success', result, total_cost_usd: 0.25 })));
  assert.deepEqual(await generatePlan(options), [draft]);
  for (const budgetUsd of [0, 10, NaN]) assert.deepEqual(await generatePlan({ ...options, budgetUsd }), [draft]);
  for (const invalid of [{ verifyCmd: 'test' }, { command: 'test' }, { risk: undefined }, { dependsOn: 'D1' }, { plannedFiles: ['../bad'] }]) {
    result = JSON.stringify([{ ...draft, ...invalid }]);
    await assert.rejects(generatePlan(options), /模型草稿无效/);
  }
  result = '- 本地列表';
  await assert.rejects(generatePlan(options), /JSON/);
});

test('超时、服务端错误、输出超限、缺少 CLI 和异常响应均失败且清理临时目录', async context => {
  let failure;
  mockClaude(context, callback => callback(...failure));
  for (const [error, output, pattern] of [
    [{ killed: true }, '', /超时/], [{ code: 'ENOENT' }, '', /未找到/],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, '', /过长/],
    [{ code: 1 }, '{"subtype":"error_max_budget_usd"}', /失败/],
    [null, 'bad', /失败/], [null, '{"subtype":"success","is_error":true,"result":"[]"}', /失败/],
  ]) {
    failure = [error, output];
    await assert.rejects(generatePlan(options), pattern);
  }
});

test('默认使用 Codex 拆解，传入所选模型并固定草稿执行配置；空模型沿用 CLI 默认', async context => {
  const directories = new Set();
  let requestedModel = 'configured-model';
  context.mock.method(childProcess, 'execFile', (command, args, settings, callback) => {
    assert.equal(command, 'codex');
    directories.add(settings.cwd);
    return { stdin: { on() {}, end(input) {
      if (args[0] === 'mcp') return callback(null, '[]');
      assert.equal(input, options.requirements);
      assert.equal(args.includes(`--model=${requestedModel}`), Boolean(requestedModel));
      assert.ok(!args.includes('--max-budget-usd'));
      callback(null, [
        { type: 'item.completed', item: { type: 'agent_message', text: JSON.stringify([draft]) } },
        { type: 'turn.completed' },
      ].map(event => JSON.stringify(event)).join('\n'));
    } } };
  });
  for (const model of ['configured-model', '']) {
    requestedModel = model;
    const result = await generatePlan({ requirements: options.requirements, confirmed: true, model });
    assert.equal(result[0].provider, 'codex');
    assert.equal(result[0].model, model);
  }
  for (const directory of directories) assert.equal(existsSync(directory), false);
});
