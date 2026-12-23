'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { PassThrough, Writable } = require('node:stream');
const { parse, stringify } = require('smol-toml');
const { configureCredentials, initializeCredentials } = require('../src/execution-policy');
const { createRoleModel, runRoleText } = require('../src/role-cli');

const codexHelp = '--config <VALUE> --sandbox <MODE> --ask-for-approval <POLICY>';
const codexExecutionHelp = '--skip-git-repo-check --ephemeral --json --model <MODEL>';
const claudeHelp = '--print --output-format <FORMAT> --tools <TOOLS> --permission-mode <MODE> --strict-mcp-config ' +
  '--mcp-config <JSON> --disable-slash-commands --setting-sources <SOURCES> --no-session-persistence --system-prompt <TEXT> --settings <JSON> --model <MODEL>';

function codexReply(text = 'ROLE_OK') {
  return `${JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } })}\n` +
    '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}\n';
}

function fixture(context) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'role-cli-test-')));
  const sourceHome = path.join(root, 'source "home"');
  const repoPath = path.join(root, 'project');
  for (const directory of [sourceHome, repoPath, path.join(sourceHome, '.codex'), path.join(sourceHome, '.claude'),
    path.join(sourceHome, '.cursor'), path.join(sourceHome, '.agents')]) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const originalEnvironment = process.env;
  process.env = { HOME: sourceHome, TMPDIR: root, PATH: originalEnvironment.PATH || '/usr/bin:/bin', LANG: 'C',
    USER: 'role-test', LOGNAME: 'role-test', OPENAI_API_KEY: 'cli-openai-fixture-secret', ANTHROPIC_API_KEY: 'cli-anthropic-fixture-secret' };
  initializeCredentials(root);
  context.after(() => {
    initializeCredentials(path.join(root, 'empty-credentials'));
    process.env = originalEnvironment;
    fs.rmSync(root, { recursive: true, force: true });
  });
  function policy(provider = 'codex', source = 'cli', overrides = {}) {
    return { provider, model: '', account: { id: `${provider}-${source}`, source, provider }, repoPath, ...overrides };
  }
  function assertCleaned() {
    assert.deepEqual(fs.readdirSync(root).filter(name => name.startsWith('nightshift-role-')), []);
  }
  return { root, sourceHome, repoPath, policy, assertCleaned };
}

function fakeExecutor(handler = request => request.finish(), inspect = () => {}) {
  const requests = [];
  const kills = [];
  const failures = [];
  const execute = (command, args, options) => {
    const child = new EventEmitter();
    child.pid = 400000 + requests.length;
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const request = { command, args, options, child, input: '', finished: false };
    requests.push(request);
    request.finish = (output = command === 'claude' ? '{"subtype":"success","result":"ROLE_OK","total_cost_usd":10}' : codexReply(), code = 0, stderr = '') => {
      if (request.finished) return;
      request.finished = true;
      if (output) child.stdout.write(output);
      if (stderr) child.stderr.write(stderr);
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code, null);
    };
    child.kill = signal => {
      kills.push({ signal, pid: child.pid });
      queueMicrotask(() => {
        if (request.finished) return;
        request.finished = true;
        child.emit('close', null, signal);
      });
      return true;
    };
    child.stdin = new Writable({
      write(chunk, _encoding, callback) { request.input += chunk.toString(); callback(); },
      final(callback) {
        callback();
        queueMicrotask(() => {
          try {
            inspect(request);
            if (args.includes('--help')) request.finish(args[0] === 'exec' ? codexExecutionHelp : command === 'claude' ? claudeHelp : codexHelp);
            else handler(request);
          } catch (error) { failures.push(error); child.emit('error', error); }
        });
      },
    });
    return child;
  };
  execute.roleCliTestOnly = true;
  execute.requests = requests;
  execute.kills = kills;
  execute.failures = failures;
  return execute;
}

function captureStoredKeys(context, directory) {
  const records = new Map();
  const load = Module._load;
  context.mock.method(Module, '_load', function (name, ...args) {
    return name === 'electron' ? { safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString(value) { const handle = `opaque-${records.size}`; records.set(handle, value); return Buffer.from(handle); },
      decryptString(buffer) { return records.get(buffer.toString()); },
    } } : load.call(this, name, ...args);
  });
  configureCredentials(directory, 'codex', 'stored-codex-fixture-secret');
  configureCredentials(directory, 'claude', 'stored-claude-fixture-secret');
}

test('Codex 仅迁移选定 provider 路由和登录文件，隔离目录无工具配置，原文件不变', async context => {
  const state = fixture(context);
  const sourceDirectory = path.join(state.sourceHome, '.codex');
  const sourceConfig = stringify({ model: 'route-default-model', model_provider: 'gateway',
    model_providers: {
      gateway: { name: 'Selected gateway', base_url: 'https://gateway.example.invalid/v1', wire_api: 'responses', env_key: 'GATEWAY_API_KEY', requires_openai_auth: false },
      unused: { name: 'not-selected', base_url: 'https://unused.invalid', api_key_helper: '/unsafe/helper' },
    }, mcp_servers: { dangerous: { command: '/unsafe/mcp' } }, notify: ['/unsafe/hook'],
    skills: { config: [{ path: '/unsafe/SKILL.md', enabled: true }] }, features: { hooks: true },
  });
  const sourceAuth = '{"tokens":{"access_token":"codex-access-fixture-secret","refresh_token":"codex-refresh-fixture-secret"}}';
  fs.writeFileSync(path.join(sourceDirectory, 'config.toml'), sourceConfig, { mode: 0o600 });
  fs.writeFileSync(path.join(sourceDirectory, 'auth.json'), sourceAuth, { mode: 0o600 });
  fs.mkdirSync(path.join(sourceDirectory, 'skills'));
  fs.writeFileSync(path.join(sourceDirectory, 'skills', 'SKILL.md'), 'never-copy');
  process.env.GATEWAY_API_KEY = 'gateway-fixture-secret';
  process.env.OPENAI_BASE_URL = 'https://environment-route.example.invalid';
  Object.assign(process.env, { CLAUDECODE: '1', VSCODE_IPC_HOOK_CLI: 'private-ide', CURSOR_TRACE_ID: 'private-cursor',
    NODE_OPTIONS: '--require=/unsafe/preload', DATABASE_PASSWORD: 'database-fixture-secret', NODE_TLS_REJECT_UNAUTHORIZED: '0' });
  const events = [];
  let isolatedRoot;
  const execute = fakeExecutor(request => {
    assert.equal(request.command, 'codex');
    assert.equal(request.input, '{"hostToolResults":[]}');
    assert.ok(request.args.includes('--model=route-default-model'));
    assert.ok(request.args.includes('features.shell_tool=false'));
    assert.ok(request.args.includes('mcp_servers={}'));
    assert.ok(request.args.includes('--ephemeral'));
    assert.ok(!request.args.includes('mcp'));
    assert.deepEqual(fs.readdirSync(request.options.cwd), []);
    request.finish(codexReply('{"action":"finish","text":"safe"}'));
  }, request => {
    const environment = request.options.env;
    isolatedRoot = path.dirname(environment.HOME);
    for (const directory of [isolatedRoot, environment.HOME, environment.CODEX_HOME, environment.CLAUDE_CONFIG_DIR,
      environment.XDG_CONFIG_HOME, environment.XDG_CACHE_HOME, environment.XDG_DATA_HOME, environment.XDG_STATE_HOME,
      environment.TMPDIR, request.options.cwd]) assert.equal(fs.statSync(directory).mode & 0o777, 0o700);
    assert.equal(environment.GATEWAY_API_KEY, 'gateway-fixture-secret');
    assert.equal(environment.OPENAI_BASE_URL, process.env.OPENAI_BASE_URL);
    assert.equal(environment.ANTHROPIC_API_KEY, undefined);
    for (const name of ['CLAUDECODE', 'VSCODE_IPC_HOOK_CLI', 'CURSOR_TRACE_ID', 'NODE_OPTIONS', 'DATABASE_PASSWORD', 'NODE_TLS_REJECT_UNAUTHORIZED']) {
      assert.equal(environment[name], undefined);
    }
    assert.equal(request.options.detached, true);
    assert.equal(request.options.roleCliTestOnly, true);
    assert.deepEqual(fs.readdirSync(environment.CODEX_HOME).sort(), ['auth.json', 'config.toml']);
    assert.deepEqual(fs.readdirSync(environment.CLAUDE_CONFIG_DIR), []);
    assert.deepEqual(fs.readdirSync(environment.HOME), []);
    const copied = parse(fs.readFileSync(path.join(environment.CODEX_HOME, 'config.toml'), 'utf8'));
    assert.equal(copied.model_provider, 'gateway');
    assert.deepEqual(Object.keys(copied.model_providers), ['gateway']);
    assert.deepEqual(copied.model_providers.gateway, parse(sourceConfig).model_providers.gateway);
    assert.equal(copied.model, 'route-default-model');
    assert.equal(copied.cli_auth_credentials_store, 'file');
    assert.equal(copied.skills.bundled.enabled, false);
    assert.equal(copied.skills.include_instructions, false);
    assert.equal(copied.features.hooks, false);
    assert.equal(copied.features.apply_patch_freeform, false);
    assert.equal(copied.tools.update_plan.enabled, false);
    assert.equal(copied.mcp_servers, undefined);
    assert.equal(copied.notify, undefined);
    assert.equal(fs.readFileSync(path.join(environment.CODEX_HOME, 'auth.json'), 'utf8'), sourceAuth);
    for (const filename of ['auth.json', 'config.toml']) assert.equal(fs.statSync(path.join(environment.CODEX_HOME, filename)).mode & 0o777, 0o600);
  });
  const result = await runRoleText({ policy: state.policy(), sourceHome: state.sourceHome,
    instructions: 'Only use the host JSON protocol.', input: '{"hostToolResults":[]}', onEvent: event => events.push(event) }, execute)
    .catch(error => { throw execute.failures[0] || error; });
  assert.deepEqual(result, { text: '{"action":"finish","text":"safe"}' });
  assert.equal(fs.existsSync(isolatedRoot), false);
  assert.equal(fs.readFileSync(path.join(sourceDirectory, 'config.toml'), 'utf8'), sourceConfig);
  assert.equal(fs.readFileSync(path.join(sourceDirectory, 'auth.json'), 'utf8'), sourceAuth);
  assert.equal(execute.requests.length, 3);
  assert.equal(events.length, 6);
  for (const event of events) {
    assert.equal(event.provider, 'codex');
    assert.equal(event.pid, event.pgid);
    assert.ok(['process_started', 'process_finished'].includes(event.type));
  }
  assert.doesNotMatch(JSON.stringify({ events, result }), /fixture-secret|unsafe|hostToolResults|total_cost|cost_usd/);
  state.assertCleaned();
});

test('所选 CODEX_HOME 路由被保留，显式模型优先，角色之间不共享 HOME 或会话', async context => {
  const state = fixture(context);
  const sourceDirectory = path.join(state.root, 'selected-codex-home');
  fs.mkdirSync(sourceDirectory);
  fs.writeFileSync(path.join(sourceDirectory, 'config.toml'), 'model = "source-default"\nmodel_provider = "openai"\n');
  process.env.CODEX_HOME = sourceDirectory;
  const homes = [];
  const execute = fakeExecutor(request => {
    homes.push(request.options.env.HOME);
    assert.ok(request.args.includes('--model=explicit-model'));
    assert.ok(!request.args.includes('resume'));
    request.finish();
  });
  for (let roleIndex = 0; roleIndex < 2; roleIndex++) {
    const role = await createRoleModel({ policy: state.policy('codex', 'cli', { model: 'explicit-model' }), sourceHome: state.sourceHome, execute });
    try {
      assert.deepEqual(await role.callModel({ instructions: 'host protocol', input: 'first call' }), { text: 'ROLE_OK' });
      assert.deepEqual(await role.callModel({ instructions: 'host protocol', input: 'second call' }), { text: 'ROLE_OK' });
    } finally { await role.close(); }
    await role.close();
    await assert.rejects(role.callModel({ instructions: '', input: '' }), { kind: 'closed' });
  }
  assert.equal(homes[0], homes[1]);
  assert.equal(homes[2], homes[3]);
  assert.notEqual(homes[0], homes[2]);
  for (const home of homes) assert.equal(fs.existsSync(home), false);
  state.assertCleaned();
});

test('Claude 显式环境认证保留来源和路由，禁工具、MCP、hooks、skills 和持久化', async context => {
  const state = fixture(context);
  process.env.ANTHROPIC_AUTH_TOKEN = 'cli-auth-token-fixture-secret';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'cli-oauth-fixture-secret';
  process.env.ANTHROPIC_BASE_URL = 'https://claude-router.example.invalid';
  fs.writeFileSync(path.join(state.sourceHome, '.claude', 'settings.json'), '{"hooks":{"SessionStart":["unsafe"]}}');
  fs.mkdirSync(path.join(state.sourceHome, '.claude', 'skills'));
  fs.writeFileSync(path.join(state.sourceHome, '.claude.json'), '{"mcpServers":{"unsafe":{}},"settings":{"hooks":{}}}');
  const execute = fakeExecutor(request => {
    const { args } = request;
    for (const [flag, expected] of [['--tools', ''], ['--mcp-config', '{"mcpServers":{}}'], ['--setting-sources', ''],
      ['--permission-mode', 'dontAsk'], ['--settings', '{"disableAllHooks":true}'], ['--system-prompt', 'host protocol']]) {
      assert.equal(args[args.indexOf(flag) + 1], expected);
    }
    for (const flag of ['--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence', '--model=sonnet']) assert.ok(args.includes(flag));
    assert.ok(!args.includes('--bare'));
    assert.deepEqual(fs.readdirSync(request.options.env.CLAUDE_CONFIG_DIR), []);
    assert.deepEqual(fs.readdirSync(request.options.env.HOME), []);
    request.finish();
  }, request => {
    assert.equal(request.options.env.ANTHROPIC_API_KEY, process.env.ANTHROPIC_API_KEY);
    assert.equal(request.options.env.ANTHROPIC_AUTH_TOKEN, process.env.ANTHROPIC_AUTH_TOKEN);
    assert.equal(request.options.env.CLAUDE_CODE_OAUTH_TOKEN, process.env.CLAUDE_CODE_OAUTH_TOKEN);
    assert.equal(request.options.env.ANTHROPIC_BASE_URL, process.env.ANTHROPIC_BASE_URL);
    assert.equal(request.options.env.OPENAI_API_KEY, undefined);
  });
  assert.deepEqual(await runRoleText({ policy: state.policy('claude', 'cli', { model: 'sonnet' }), sourceHome: state.sourceHome,
    instructions: 'host protocol', input: '{}' }, execute), { text: 'ROLE_OK' });
  state.assertCleaned();
});

test('Claude OAuth 仅复制白名单认证和账户资料；仅钥匙串来源及过期令牌明确不支持', async context => {
  const state = fixture(context);
  delete process.env.ANTHROPIC_API_KEY;
  const execute = fakeExecutor(request => {
    const environment = request.options.env;
    assert.equal(environment.CLAUDE_CODE_OAUTH_TOKEN, 'exported-claude-oauth-fixture-secret');
    assert.deepEqual(fs.readdirSync(environment.CLAUDE_CONFIG_DIR).sort(), ['.claude.json', '.credentials.json']);
    const credentials = JSON.parse(fs.readFileSync(path.join(environment.CLAUDE_CONFIG_DIR, '.credentials.json'), 'utf8'));
    assert.equal(credentials.unsafe, undefined);
    assert.equal(credentials.claudeAiOauth.unsafe, undefined);
    const account = JSON.parse(fs.readFileSync(path.join(environment.HOME, '.claude.json'), 'utf8'));
    assert.deepEqual(account, { oauthAccount: { accountUuid: 'fixture-account', organizationUuid: 'fixture-organization' } });
    for (const filename of ['.claude.json', '.credentials.json']) {
      assert.equal(fs.statSync(path.join(environment.CLAUDE_CONFIG_DIR, filename)).mode & 0o777, 0o600);
    }
    request.finish();
  });
  await assert.rejects(createRoleModel({ policy: state.policy('claude'), sourceHome: state.sourceHome, execute }),
    error => error.kind === 'claudeKeychain' && /钥匙串/.test(error.message));
  assert.equal(execute.requests.length, 0);
  const credentialsFile = path.join(state.sourceHome, '.claude', '.credentials.json');
  const credentials = { claudeAiOauth: { accessToken: 'exported-claude-oauth-fixture-secret', refreshToken: 'claude-refresh-fixture-secret',
    expiresAt: Date.now() + 3600000, scopes: ['user:inference'], unsafe: '/never-copy' }, unsafe: { hooks: {} } };
  fs.writeFileSync(credentialsFile, JSON.stringify(credentials), { mode: 0o600 });
  const accountContent = '{"oauthAccount":{"accountUuid":"fixture-account","organizationUuid":"fixture-organization","unsafe":"never-copy"},"mcpServers":{"unsafe":{}},"hooks":{}}';
  fs.writeFileSync(path.join(state.sourceHome, '.claude.json'), accountContent);
  assert.deepEqual(await runRoleText({ policy: state.policy('claude'), sourceHome: state.sourceHome, instructions: '', input: '{}' }, execute), { text: 'ROLE_OK' });
  assert.deepEqual(JSON.parse(fs.readFileSync(credentialsFile, 'utf8')), credentials);
  assert.equal(fs.readFileSync(path.join(state.sourceHome, '.claude.json'), 'utf8'), accountContent);
  credentials.claudeAiOauth.expiresAt = Date.now() - 1000;
  fs.writeFileSync(credentialsFile, JSON.stringify(credentials));
  await assert.rejects(createRoleModel({ policy: state.policy('claude'), sourceHome: state.sourceHome, execute }), { kind: 'unsupported' });
  state.assertCleaned();
});

test('source=stored 不复制 CLI auth、不继承其他 token，source=cli 不自动使用已保存 key', { skip: process.platform !== 'darwin' }, async context => {
  const state = fixture(context);
  captureStoredKeys(context, state.root);
  fs.writeFileSync(path.join(state.sourceHome, '.codex', 'auth.json'), '{"tokens":{"access_token":"unselected-auth-fixture-secret"}}');
  fs.writeFileSync(path.join(state.sourceHome, '.claude', '.credentials.json'), '{"invalid":"must-not-read"}');
  process.env.ANTHROPIC_AUTH_TOKEN = 'unselected-auth-fixture-secret';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'unselected-oauth-fixture-secret';
  for (const provider of ['codex', 'claude']) {
    const execute = fakeExecutor(request => request.finish(), request => {
      const environment = request.options.env;
      assert.deepEqual(fs.readdirSync(environment.HOME), []);
      assert.equal(fs.existsSync(path.join(environment.CODEX_HOME, 'auth.json')), false);
      assert.deepEqual(fs.readdirSync(environment.CLAUDE_CONFIG_DIR), []);
      assert.equal(environment.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.equal(environment.CLAUDE_CODE_OAUTH_TOKEN, undefined);
      assert.equal(environment[provider === 'codex' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY'], `stored-${provider}-fixture-secret`);
    });
    await runRoleText({ policy: state.policy(provider, 'stored'), sourceHome: state.sourceHome, instructions: '', input: '' }, execute);
  }
  fs.writeFileSync(path.join(state.sourceHome, '.codex', 'config.toml'), stringify({ model_provider: 'gateway',
    model_providers: { gateway: { name: 'gateway', base_url: 'https://gateway.invalid/v1', wire_api: 'responses', env_key: 'GATEWAY_API_KEY' } } }));
  process.env.GATEWAY_API_KEY = 'unselected-gateway-fixture-secret';
  await runRoleText({ policy: state.policy('codex', 'stored'), sourceHome: state.sourceHome, instructions: '', input: '' },
    fakeExecutor(request => request.finish(), request => {
      assert.equal(request.options.env.GATEWAY_API_KEY, 'stored-codex-fixture-secret');
      assert.equal(fs.existsSync(path.join(request.options.env.CODEX_HOME, 'auth.json')), false);
    }));
  const execute = fakeExecutor(request => request.finish(), request => {
    assert.equal(request.options.env.ANTHROPIC_API_KEY, 'cli-anthropic-fixture-secret');
    assert.equal(request.options.env.ANTHROPIC_AUTH_TOKEN, 'unselected-auth-fixture-secret');
  });
  await runRoleText({ policy: state.policy('claude', 'cli'), sourceHome: state.sourceHome, instructions: '', input: '' }, execute);
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  fs.unlinkSync(path.join(state.sourceHome, '.claude', '.credentials.json'));
  await assert.rejects(createRoleModel({ policy: state.policy('claude', 'cli'), sourceHome: state.sourceHome, execute }), { kind: 'claudeKeychain' });
  state.assertCleaned();
});

test('未提供任何 key 的 stored 来源拒绝启动，不回退 CLI 登录文件', async context => {
  const state = fixture(context);
  delete process.env.OPENAI_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  fs.writeFileSync(path.join(state.sourceHome, '.codex', 'auth.json'), '{"tokens":{"access_token":"must-not-use"}}');
  for (const provider of ['codex', 'claude']) {
    const execute = fakeExecutor();
    await assert.rejects(createRoleModel({ policy: state.policy(provider, 'stored'), sourceHome: state.sourceHome, execute }), { kind: 'authentication' });
    assert.equal(execute.requests.length, 0);
  }
  fs.writeFileSync(path.join(state.sourceHome, '.codex', 'config.toml'), 'model_provider = "ollama"\n');
  const execute = fakeExecutor();
  await assert.rejects(createRoleModel({ policy: state.policy('codex', 'stored'), sourceHome: state.sourceHome, execute }), { kind: 'authentication' });
  assert.equal(execute.requests.length, 0);
  state.assertCleaned();
});

test('未知 Codex provider、exec/helper、内联 header 密钥和危险 env_key 失败关闭', async context => {
  const state = fixture(context);
  const configFile = path.join(state.sourceHome, '.codex', 'config.toml');
  const provider = { name: 'gateway', base_url: 'https://gateway.invalid/v1', wire_api: 'responses' };
  const configurations = [
    { model_provider: 'missing' },
    { profile: 'custom-route', profiles: { 'custom-route': { model_provider: 'gateway' } } },
    { api_key_helper: '/unsafe/private-fixture-secret' },
    { exec: { command: '/unsafe/private-fixture-secret' } },
    ...[{ exec: '/unsafe/private-fixture-secret' }, { api_key_helper: '/unsafe/private-fixture-secret' },
      { http_headers: { Authorization: 'Bearer private-fixture-secret' } }, { headers: { Authorization: 'private-fixture-secret' } },
      { env_key: 'NODE_OPTIONS' }, { env_key: 'BASH_ENV' }, { base_url: 'https://private-fixture-secret@gateway.invalid' },
      { base_url: 'https://gateway.invalid/?api_key=private-fixture-secret' }].map(overrides => ({
      model_provider: 'gateway', model_providers: { gateway: { ...provider, ...overrides } },
    })),
  ];
  for (const configuration of configurations) {
    const content = stringify(configuration);
    fs.writeFileSync(configFile, content);
    const execute = fakeExecutor();
    await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute }), error => {
      assert.equal(error.kind, 'unsupported');
      assert.doesNotMatch(error.message, /private-fixture-secret|unsafe/);
      return true;
    });
    assert.equal(execute.requests.length, 0);
    assert.equal(fs.readFileSync(configFile, 'utf8'), content);
    state.assertCleaned();
  }
});

test('认证与配置文件必须是有大小限制的普通非符号链接文件', async context => {
  const state = fixture(context);
  const codexDirectory = path.join(state.sourceHome, '.codex');
  const target = path.join(state.root, 'target-auth');
  fs.writeFileSync(target, '{"OPENAI_API_KEY":"private-fixture-secret"}');
  const authenticationFile = path.join(codexDirectory, 'auth.json');
  const configurationFile = path.join(codexDirectory, 'config.toml');
  const execute = fakeExecutor();
  fs.symlinkSync(target, authenticationFile);
  await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute }), { kind: 'configuration' });
  fs.unlinkSync(authenticationFile);
  fs.writeFileSync(authenticationFile, 'x'.repeat(64 * 1024 + 1));
  await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute }), { kind: 'configuration' });
  fs.unlinkSync(authenticationFile);
  fs.mkdirSync(authenticationFile);
  await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute }), { kind: 'configuration' });
  fs.rmSync(authenticationFile, { recursive: true });
  fs.symlinkSync(target, configurationFile);
  await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute }), { kind: 'configuration' });
  fs.unlinkSync(configurationFile);
  fs.writeFileSync(configurationFile, 'x'.repeat(256 * 1024 + 1));
  await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute }), { kind: 'configuration' });
  assert.equal(execute.requests.length, 0);
  state.assertCleaned();
});

test('预检缺少必需安全参数时不请求模型，并清理隔离目录', async context => {
  const state = fixture(context);
  for (const provider of ['codex', 'claude']) {
    const execute = fakeExecutor(assert.fail, request => {
      request.finish(provider === 'codex' && request.args[0] !== 'exec' ? codexHelp : '--model <MODEL>');
    });
    await assert.rejects(createRoleModel({ policy: state.policy(provider), sourceHome: state.sourceHome, execute }), { kind: 'capabilities' });
    assert.ok(execute.requests.every(request => request.args.includes('--help')));
    state.assertCleaned();
  }
});

test('取消、超时、输出过限均终止并清理；失败和事件不暴露 stdout、stderr、env 或原因密文', async context => {
  const state = fixture(context);
  for (const mode of ['canceled', 'timeout', 'output', 'cli', 'response', 'secret', 'missing']) {
    const controller = new AbortController();
    const events = [];
    const execute = fakeExecutor(request => {
      if (mode === 'canceled') return controller.abort('private-fixture-secret');
      if (mode === 'timeout') return;
      if (mode === 'output') return request.child.stdout.write('private-fixture-secret'.repeat(100));
      if (mode === 'cli') return request.finish('stdout-private-fixture-secret', 2, 'stderr-private-fixture-secret');
      if (mode === 'response') return request.finish('private-fixture-secret');
      if (mode === 'secret') return request.finish(codexReply('cli-openai-fixture-secret'));
      request.child.emit('error', Object.assign(new Error('private-fixture-secret'), { code: 'ENOENT' }));
    });
    let directory;
    const observe = request => { directory = path.dirname(request.options.env.HOME); };
    const original = execute;
    const inspectExecute = (...args) => { const child = original(...args); observe(original.requests.at(-1)); return child; };
    inspectExecute.roleCliTestOnly = true;
    await assert.rejects(runRoleText({ policy: state.policy('codex', 'cli', { timeoutMs: 25, maxOutputBytes: 1024 }),
      sourceHome: state.sourceHome, signal: controller.signal, onEvent: event => events.push(event), instructions: '', input: '' }, inspectExecute), error => {
      assert.equal(error.kind, mode);
      assert.doesNotMatch(error.stack, /private-fixture-secret|fixture-secret|stdout-|stderr-/);
      return true;
    });
    if (['canceled', 'timeout', 'output'].includes(mode)) assert.ok(execute.kills.some(kill => kill.signal === 'SIGTERM'));
    assert.equal(fs.existsSync(directory), false);
    assert.doesNotMatch(JSON.stringify(events), /private-fixture-secret|fixture-secret|stdout|stderr|env/);
    state.assertCleaned();
  }
});

test('角色信号、单次调用信号和 close 均可结束正在运行的请求，且拒绝并发', async context => {
  const state = fixture(context);
  for (const mode of ['role', 'call', 'close']) {
    const roleController = new AbortController();
    const requestController = new AbortController();
    const execute = fakeExecutor(() => {});
    const role = await createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute, signal: roleController.signal });
    const running = role.callModel({ instructions: '', input: '', signal: requestController.signal });
    const rejected = assert.rejects(running, { kind: 'canceled' });
    await assert.rejects(role.callModel({ instructions: '', input: '' }), { kind: 'busy' });
    if (mode === 'role') roleController.abort();
    else if (mode === 'call') requestController.abort();
    else await role.close();
    await rejected;
    await role.close();
    state.assertCleaned();
  }
  const controller = new AbortController();
  controller.abort('private-fixture-secret');
  const execute = fakeExecutor();
  await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute, signal: controller.signal }), { kind: 'canceled' });
  assert.equal(execute.requests.length, 0);
});

test('不接受原生工具事件，但允许宿主工具 JSON 作为文本传递', async context => {
  const state = fixture(context);
  for (const [provider, output] of [
    ['codex', '{"type":"item.started","item":{"type":"command_execution","command":"private-fixture-secret"}}\n' + codexReply()],
    ['codex', '{"type":"item.completed","item":{"type":"mcp_tool_call"}}\n' + codexReply()],
    ['claude', '{"subtype":"success","result":"ignored","permission_denials":[{"tool_name":"Bash"}]}'],
    ['claude', '{"subtype":"success","result":"ignored","content":[{"type":"tool_use","name":"Bash"}]}'],
  ]) {
    const execute = fakeExecutor(request => request.finish(output));
    await assert.rejects(runRoleText({ policy: state.policy(provider), sourceHome: state.sourceHome, instructions: '', input: '' }, execute), { kind: 'tools' });
    state.assertCleaned();
  }
  const hostMessage = '{"type":"tool_use","name":"host.read_file","arguments":{"path":"README.md"}}';
  const execute = fakeExecutor(request => request.finish(codexReply(hostMessage)));
  assert.deepEqual(await runRoleText({ policy: state.policy(), sourceHome: state.sourceHome, instructions: '', input: '' }, execute), { text: hostMessage });
  state.assertCleaned();
});

test('命令仅从宿主 commands 取得，renderer policy.command 不会改变启动目标', async context => {
  const state = fixture(context);
  const execute = fakeExecutor(request => request.finish());
  await runRoleText({ policy: state.policy('codex', 'cli', { command: '/unsafe/renderer-command' }), commands: { codex: '/host/codex-fixture' },
    sourceHome: state.sourceHome, instructions: '', input: '' }, execute);
  assert.ok(execute.requests.every(request => request.command === '/host/codex-fixture'));
  await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, commands: { codex: 'codex; unsafe' }, execute }), { kind: 'policy' });
  await assert.rejects(createRoleModel({ policy: { ...state.policy(), account: { id: 'wrong', source: 'cli', provider: 'claude' } }, execute }), { kind: 'policy' });
  state.assertCleaned();
});

function fixtureCertificateCache(context, state) {
  const cache = path.join(state.root, 'certificate-cache');
  fs.mkdirSync(path.join(cache, 'mds'), { recursive: true });
  const lock = path.join(cache, 'mds', 'mds.lock');
  fs.writeFileSync(lock, 'original');
  context.mock.method(childProcess, 'execFileSync', (command, args, options) => {
    assert.equal(command, '/usr/bin/getconf');
    assert.deepEqual(args, ['DARWIN_USER_CACHE_DIR']);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    assert.equal(options.env.NODE_TLS_REJECT_UNAUTHORIZED, undefined);
    return cache;
  });
  return { cache, lock };
}

test('未明确标记的 executor 不会绕过真实 macOS wrapper；非 macOS 失败关闭', async context => {
  const state = fixture(context);
  const execute = fakeExecutor(request => request.finish());
  delete execute.roleCliTestOnly;
  if (process.platform !== 'darwin') {
    await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute }), { kind: 'platform' });
    assert.equal(execute.requests.length, 0);
    return;
  }
  fixtureCertificateCache(context, state);
  const role = await createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome,
    execute: (command, args, options) => {
      assert.equal(command, '/usr/bin/sandbox-exec');
      assert.equal(options.roleCliTestOnly, undefined);
      const profile = args[args.indexOf('-p') + 1];
      assert.match(profile, /\(deny file-write\*\)/);
      assert.match(profile, /\(deny file-read\*/);
      return execute('codex', args.slice(args.indexOf('-p') + 3), options);
    } });
  await role.close();
  state.assertCleaned();
});

test('真实 sandbox-exec 阻止源配置、项目、技能和 symlink 读取及外部写入，仅放行隔离目录和证书锁', { skip: process.platform !== 'darwin' }, async context => {
  const state = fixture(context);
  const { cache, lock } = fixtureCertificateCache(context, state);
  const secretFiles = [path.join(state.sourceHome, '.codex', 'config.toml'), path.join(state.sourceHome, '.claude', 'settings.json'),
    path.join(state.sourceHome, '.cursor', 'settings.json'), path.join(state.sourceHome, '.agents', 'SKILL.md'),
    path.join(state.repoPath, 'project-secret'), path.join(state.root, 'SKILL.md')];
  for (const filename of secretFiles) fs.writeFileSync(filename, filename.endsWith('config.toml') ? 'model = "fixture-model"\n' : 'original-private-fixture-secret');
  const outsideFile = path.join(state.root, 'external-write');
  const neighbor = path.join(cache, 'mds', 'mds.lock.other');
  fs.writeFileSync(outsideFile, 'outside');
  fs.writeFileSync(neighbor, 'neighbor');
  const executable = path.join(state.root, 'codex-sandbox-fixture');
  fs.writeFileSync(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write(args[0] === 'exec' ? ${JSON.stringify(codexExecutionHelp)} : ${JSON.stringify(codexHelp)});
} else {
  for (const filename of ${JSON.stringify(secretFiles)}) {
    try { fs.readFileSync(filename); process.exit(41); } catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error; }
  }
  fs.symlinkSync(${JSON.stringify(state.repoPath)}, path.join(process.cwd(), 'project-link'));
  try { fs.readFileSync(path.join(process.cwd(), 'project-link', 'project-secret')); process.exit(42); } catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error; }
  for (const filename of ${JSON.stringify([outsideFile, neighbor, ...secretFiles])}) {
    try { fs.writeFileSync(filename, 'modified'); process.exit(43); } catch (error) { if (!['EPERM', 'EACCES'].includes(error.code)) throw error; }
  }
  fs.writeFileSync(path.join(process.cwd(), 'inside'), 'allowed');
  fs.writeFileSync(path.join(process.env.TMPDIR, 'inside-temp'), 'allowed');
  fs.writeFileSync(${JSON.stringify(lock)}, 'certificate-lock');
  process.stdout.write(${JSON.stringify(codexReply())});
}
`, { mode: 0o700 });
  const events = [];
  assert.deepEqual(await runRoleText({ policy: state.policy(), sourceHome: state.sourceHome, commands: { codex: executable },
    instructions: '', input: '{}', onEvent: event => events.push(event) }), { text: 'ROLE_OK' });
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'outside');
  assert.equal(fs.readFileSync(neighbor, 'utf8'), 'neighbor');
  assert.equal(fs.readFileSync(lock, 'utf8'), 'certificate-lock');
  assert.equal(events.filter(event => event.type === 'process_started').length, 3);
  assert.ok(events.every(event => event.pid > 0 && event.pgid === event.pid));
  state.assertCleaned();
});

test('证书锁定位失败时不调用 executor、不降级沙箱', { skip: process.platform !== 'darwin' }, async context => {
  const state = fixture(context);
  context.mock.method(childProcess, 'execFileSync', () => { throw new Error('private-fixture-secret'); });
  const execute = fakeExecutor();
  delete execute.roleCliTestOnly;
  await assert.rejects(createRoleModel({ policy: state.policy(), sourceHome: state.sourceHome, execute }), error => {
    assert.equal(error.kind, 'sandbox');
    assert.doesNotMatch(error.stack, /private-fixture-secret/);
    return true;
  });
  assert.equal(execute.requests.length, 0);
  state.assertCleaned();
});

test('生产 wrapper 的取消和超时使用负 PGID 终止整个进程组，并对忽略 TERM 的进程升级 KILL', { skip: process.platform !== 'darwin' }, async context => {
  const state = fixture(context);
  fixtureCertificateCache(context, state);
  const groupSignals = [];
  let activeRequest;
  context.mock.method(process, 'kill', (group, signal) => {
    groupSignals.push({ group, signal });
    if (signal === 'SIGKILL' && activeRequest) queueMicrotask(() => activeRequest.child.emit('close', null, signal));
    return true;
  });
  for (const mode of ['canceled', 'timeout']) {
    const controller = new AbortController();
    const execute = fakeExecutor(request => {
      activeRequest = request;
      if (mode === 'canceled') controller.abort();
    });
    delete execute.roleCliTestOnly;
    const role = await createRoleModel({ policy: state.policy('codex', 'cli', { timeoutMs: 30 }), sourceHome: state.sourceHome,
      signal: controller.signal, execute: (_command, args, options) => execute('codex', args.slice(args.indexOf('-p') + 3), options) });
    try {
      await assert.rejects(role.callModel({ instructions: '', input: '' }), { kind: mode });
      const pid = activeRequest.child.pid;
      assert.ok(groupSignals.some(record => record.group === -pid && record.signal === 'SIGTERM'));
      assert.ok(groupSignals.some(record => record.group === -pid && record.signal === 'SIGKILL'));
      assert.equal(activeRequest.options.detached, true);
      assert.deepEqual(execute.kills, []);
    } finally { await role.close(); }
    state.assertCleaned();
  }
});
