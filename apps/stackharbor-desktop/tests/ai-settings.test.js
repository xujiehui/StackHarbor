'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadAiSettings, saveAiSettings, testAiConnection } = require('../src/ai-settings');
const { runTextCli } = require('../src/text-cli');
const { defaultSettings, resolveDefaults } = require('../src/renderer/ai-config');

test('默认 Codex，跨启动保存各 CLI 模型，非法输入不覆盖现有设置或队列', context => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-ai-settings-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  assert.deepEqual(loadAiSettings(directory), defaultSettings());
  const queue = path.join(directory, 'nightshift-state.json');
  fs.writeFileSync(queue, 'existing queue');
  const settings = { version: 1, provider: 'codex', models: { codex: 'custom/model-v1', claude: 'sonnet' } };
  assert.deepEqual(saveAiSettings(directory, settings), settings);
  assert.deepEqual(loadAiSettings(directory), settings);
  assert.deepEqual(resolveDefaults(settings), { provider: 'codex', model: 'custom/model-v1' });
  assert.deepEqual(resolveDefaults(settings, 'claude'), { provider: 'claude', model: 'sonnet' });
  const filename = path.join(directory, 'ai-settings.json');
  assert.equal(fs.statSync(filename).mode & 0o777, 0o600);
  for (const invalid of [{ ...settings, provider: 'other' }, { ...settings, models: { codex: '--model=bad', claude: '' } },
    { ...settings, models: { codex: 'bad\nmodel', claude: '' } }, { ...settings, models: { codex: null, claude: '' } }]) {
    assert.throws(() => saveAiSettings(directory, invalid));
    assert.deepEqual(loadAiSettings(directory), settings);
  }
  assert.equal(fs.readFileSync(queue, 'utf8'), 'existing queue');
  fs.writeFileSync(filename, '{broken');
  assert.throws(() => loadAiSettings(directory), /读取失败/);
  assert.equal(fs.readFileSync(filename, 'utf8'), '{broken');
});

test('模型测试先授权，取消和非法配置不启动 CLI', async () => {
  const canceled = await testAiConnection(defaultSettings(), confirmation => {
    assert.equal(confirmation.defaultId, 0);
    assert.match(confirmation.message, /Codex CLI/);
    assert.match(confirmation.detail, /固定测试消息/);
    assert.match(confirmation.detail, /不发送项目、源码或历史对话/);
    assert.match(confirmation.detail, /不改写 CLI 配置/);
    assert.doesNotMatch(confirmation.detail, /费用|计费|预算/);
    return false;
  }, assert.fail);
  assert.deepEqual(canceled, { canceled: true });
  await assert.rejects(testAiConnection({ ...defaultSettings(), models: {} }, assert.fail, assert.fail));
});

function fakeCli(respond, inspect = () => {}) {
  return (command, args, config, callback) => {
    inspect(command, args, config);
    return { stdin: { on() {}, end(input) {
      if (args[0] === 'mcp') return callback(null, '[]');
      assert.equal(input, 'Reply with exactly NIGHTSHIFT_OK.');
      respond(command, callback);
    } } };
  };
}

test('独立文本调用忽略 CLI 费用数据，仅返回回复文本', async () => {
  for (const provider of ['codex', 'claude']) {
    const result = await runTextCli({ provider, instructions: 'Reply with exactly NIGHTSHIFT_OK.',
      input: 'Reply with exactly NIGHTSHIFT_OK.' }, fakeCli((command, callback) => callback(null, command === 'codex' ?
      `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'NIGHTSHIFT_OK' } })}\n${JSON.stringify({ type: 'turn.completed', usage: {} })}` :
      JSON.stringify({ subtype: 'success', result: 'NIGHTSHIFT_OK', total_cost_usd: 0.25 }))));
    assert.deepEqual(result, { text: 'NIGHTSHIFT_OK' });
  }
});

test('连通测试用所选 CLI 和模型实际请求，禁用工具，不自动保存，CLI 默认不传模型覆盖', async () => {
  for (const provider of ['codex', 'claude']) {
    for (const model of ['', 'selected-model']) {
      const settings = defaultSettings();
      settings.provider = provider;
      settings.models[provider] = model;
      const directories = new Set();
      const result = await testAiConnection(settings, () => true, fakeCli((command, callback) => callback(null, command === 'codex' ?
        `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'NIGHTSHIFT_OK' } })}\n{"type":"turn.completed"}` :
        '{"subtype":"success","result":"NIGHTSHIFT_OK"}'), (command, args, config) => {
        assert.equal(command, provider);
        directories.add(config.cwd);
        if (args[0] === 'mcp') return;
        assert.equal(args.includes(`--model=${model}`), Boolean(model));
        assert.equal(args.some(argument => argument.startsWith('--model=')), Boolean(model));
        if (provider === 'codex') {
          assert.ok(args.includes('features.shell_tool=false'));
          assert.ok(!args.includes('--max-budget-usd'));
        } else {
          assert.equal(args[args.indexOf('--tools') + 1], '');
          assert.ok(!args.includes('--max-budget-usd'));
        }
      }));
      assert.equal(result.ok, true);
      assert.equal(result.provider, provider);
      assert.equal(result.model, model);
      assert.deepEqual(Object.keys(result).sort(), ['elapsedMs', 'message', 'model', 'ok', 'provider']);
      assert.ok(Number.isFinite(result.elapsedMs) && result.elapsedMs >= 0);
      for (const directory of directories) assert.equal(fs.existsSync(directory), false);
    }
  }
});

test('区分缺失 CLI、未登录、错误模型、限流、网络、超时，不回显原始秘密或误报成功', async () => {
  const settings = defaultSettings();
  for (const [failure, stderr, kind] of [
    [{ code: 'ENOENT' }, '', 'missing'], [{ code: 1 }, '401 unauthorized', 'auth'],
    [{ code: 1 }, 'model_not_found', 'model'], [{ code: 1 }, '429 rate limit', 'quota'],
    [{ code: 1 }, 'ECONNRESET', 'network'], [{ killed: true }, '', 'timeout'],
  ]) {
    const result = await testAiConnection(settings, () => true, fakeCli((_command, callback) => callback(failure, '', `${stderr} sk-private-fixture-token`)));
    assert.equal(result.ok, false);
    assert.equal(result.kind, kind);
    assert.doesNotMatch(result.message, /sk-private-fixture-token/);
  }
  const result = await testAiConnection(settings, () => true, fakeCli((_command, callback) => callback(null,
    '{"type":"item.completed","item":{"type":"agent_message","text":"unexpected private response"}}\n{"type":"turn.completed"}')));
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'response');
  assert.doesNotMatch(result.message, /unexpected private response/);
});
