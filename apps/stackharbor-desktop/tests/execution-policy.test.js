'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const childProcess = require('node:child_process');
const { spawnSync } = require('node:child_process');
const { childEnvironment, configureCredentials, initializeCredentials, wrapCommand,
  configureToolCredential, readToolCredential } = require('../src/execution-policy');

function fixture(context) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'policy-')));
  const original = process.env;
  process.env = { ...original, TMPDIR: root, OPENAI_API_KEY: 'openai', ANTHROPIC_API_KEY: 'anthropic',
    GH_TOKEN: 'github', HTTPS_PROXY: 'http://localhost:8888', DATABASE_PASSWORD: 'private', NODE_OPTIONS: 'unsafe' };
  context.after(() => {
    process.env = original;
    fs.rmSync(root, { recursive: true, force: true });
    initializeCredentials(root);
  });
  return root;
}

test('only the selected CLI or publish gets its own credentials', context => {
  fixture(context);
  for (const phase of ['git', 'verify', 'baseline', 'review', 'agent', 'diagnostics', 'publish', 'unknown']) {
    const environment = childEnvironment(phase);
    assert.equal(environment.HTTPS_PROXY, process.env.HTTPS_PROXY);
    assert.ok(environment.PATH.startsWith(process.env.PATH));
    assert.equal(environment.GH_TOKEN, phase === 'publish' ? 'github' : undefined);
    for (const name of ['DATABASE_PASSWORD', 'NODE_OPTIONS', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY']) assert.equal(environment[name], undefined);
  }
  assert.equal(childEnvironment('agent', 'claude').ANTHROPIC_API_KEY, 'anthropic');
  assert.equal(childEnvironment('review', 'codex').OPENAI_API_KEY, 'openai');
  assert.equal(childEnvironment('claude').OPENAI_API_KEY, undefined);
  assert.equal(childEnvironment('verify', 'claude').ANTHROPIC_API_KEY, undefined);
});

test('missing safeStorage never falls back to plaintext', context => {
  const root = fixture(context);
  assert.throws(() => configureCredentials(root, '../invalid', 'secret'), /无效/);
  assert.throws(() => configureCredentials(root, 'claude', 'secret'), /safeStorage/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('safeStorage lifecycle keeps values out of return data and files', { skip: process.platform !== 'darwin' }, context => {
  const root = fixture(context);
  const records = new Map();
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString(value) { const id = String(records.size); records.set(id, value); return Buffer.from(id); },
    decryptString(buffer) { return records.get(buffer.toString()); },
  };
  const load = Module._load;
  context.mock.method(Module, '_load', function (name, ...args) {
    return name === 'electron' ? { safeStorage } : load.call(this, name, ...args);
  });
  assert.equal(configureCredentials(root, 'codex', 'saved-key'), undefined);
  const file = path.join(root, fs.readdirSync(root)[0]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(file).includes('saved-key'));
  initializeCredentials(path.join(root, 'empty'));
  assert.equal(childEnvironment('codex').OPENAI_API_KEY, 'openai');
  assert.equal(initializeCredentials(root), undefined);
  assert.equal(childEnvironment('codex').OPENAI_API_KEY, 'saved-key');
  assert.equal(childEnvironment('codex', 'codex', 'cli').OPENAI_API_KEY, 'openai');
  assert.equal(childEnvironment('codex', 'codex', 'stored').OPENAI_API_KEY, 'saved-key');
  configureToolCredential(root, 'fixture-server', 'mcp-fixture-key', 'https://approved.invalid/mcp');
  const mcpFile = path.join(root, 'mcp-fixture-server.enc');
  assert.equal(fs.statSync(mcpFile).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(mcpFile).includes('mcp-fixture-key'));
  assert.equal(readToolCredential(root, 'fixture-server', 'https://approved.invalid/mcp'), 'mcp-fixture-key');
  assert.throws(() => readToolCredential(root, 'fixture-server', 'https://changed.invalid/mcp'), /读取失败/);
  configureToolCredential(root, 'fixture-server', '', 'https://approved.invalid/mcp');
  assert.equal(fs.existsSync(mcpFile), false);
  configureCredentials(root, 'codex', '');
  assert.equal(fs.existsSync(file), false);
  assert.equal(childEnvironment('codex').OPENAI_API_KEY, 'openai');
  assert.throws(() => childEnvironment('codex', 'codex', 'stored'), /未配置/);
});

test('macOS sandbox permits local and temporary writes but not sibling or symlink writes', { skip: process.platform !== 'darwin' }, context => {
  const root = fixture(context);
  const cwd = path.join(root, 'work "tree"');
  fs.mkdirSync(cwd);
  fs.symlinkSync(root, path.join(cwd, 'link'));
  for (const phase of ['verify', 'baseline', 'agent', 'review']) {
    const command = wrapCommand('/bin/sh', ['-c', 'touch local "$TMPDIR/temp" || exit 1; touch ../outside && exit 2; touch link/outside && exit 3; exit 0'], cwd, phase);
    const result = spawnSync(command.command, command.args, { cwd, env: childEnvironment(phase), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(path.join(root, 'outside')), false);
  }
});

test('Codex 状态数据库与边车可写，配置、凭据、其它目录和符号链接目标仍受保护', { skip: process.platform !== 'darwin' }, context => {
  const root = fixture(context);
  const workingDirectory = path.join(root, 'worktree');
  const runtimeDirectory = path.join(root, 'codex runtime [test] "quoted"');
  const runtimeAlias = path.join(root, 'codex-home-link');
  const siblingDirectory = `${runtimeDirectory}-sibling`;
  for (const directory of [workingDirectory, runtimeDirectory, siblingDirectory]) fs.mkdirSync(directory);
  fs.symlinkSync(runtimeDirectory, runtimeAlias);
  fs.symlinkSync(siblingDirectory, `${runtimeAlias}-sibling`);
  process.env.CODEX_HOME = runtimeAlias;
  const protectedFiles = ['config.toml', 'auth.json', 'AGENTS.md', 'unknown.sqlite'];
  for (const filename of protectedFiles) fs.writeFileSync(path.join(runtimeDirectory, filename), 'unchanged');
  fs.mkdirSync(path.join(runtimeDirectory, 'nested'));
  fs.mkdirSync(path.join(runtimeDirectory, 'skills', 'user-skill'), { recursive: true });
  fs.writeFileSync(path.join(runtimeDirectory, 'skills', 'user-skill', 'SKILL.md'), 'unchanged');
  const outsideFile = path.join(root, 'outside');
  fs.writeFileSync(outsideFile, 'unchanged');
  fs.symlinkSync(outsideFile, path.join(runtimeDirectory, 'state_999.sqlite'));
  const command = path.join(root, 'codex-fixture');
  fs.writeFileSync(command, `#!/bin/sh
set -eu
for database in state_5 logs_2 goals_1 memories_1 queue_1 state_12 thread_history_1; do
  for suffix in .sqlite .sqlite-wal .sqlite-shm .sqlite-journal; do
    printf 'runtime' > "$CODEX_HOME/$database$suffix"
  done
done
for filename in installation_id .sandbox_migration models_cache.json .sqlite-maintenance.lock; do
  printf 'runtime' > "$CODEX_HOME/$filename"
done
mkdir -p "$CODEX_HOME/skills/.system" "$CODEX_HOME/.tmp" "$CODEX_HOME/thread-writer-locks"
printf 'runtime' > "$CODEX_HOME/skills/.system/bundled-skill"
printf 'runtime' > "$CODEX_HOME/.tmp/session"
printf 'runtime' > "$CODEX_HOME/thread-writer-locks/session.lock"
for filename in config.toml auth.json AGENTS.md unknown.sqlite .tmpAb12xy state_5.sqlite.backup nested/state_5.sqlite state_999.sqlite skills/user-skill/SKILL.md skills/new-skill; do
  if (printf 'blocked' > "$CODEX_HOME/$filename") 2>/dev/null; then exit 42; fi
done
if mv "$CODEX_HOME/.tmp/session" "$CODEX_HOME/auth.json" 2>/dev/null; then exit 45; fi
if (printf 'blocked' > "$CODEX_HOME/../outside") 2>/dev/null; then exit 43; fi
if (printf 'blocked' > "$CODEX_HOME-sibling/state_5.sqlite") 2>/dev/null; then exit 44; fi
`, { mode: 0o700 });
  for (const phase of ['agent', 'review']) {
    const invocation = wrapCommand(command, [], workingDirectory, phase);
    const result = spawnSync(invocation.command, invocation.args, {
      cwd: workingDirectory, env: childEnvironment(phase, 'codex'), encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(fs.readFileSync(path.join(runtimeDirectory, 'state_5.sqlite'), 'utf8'), 'runtime');
  assert.equal(fs.readFileSync(path.join(runtimeDirectory, 'state_12.sqlite-wal'), 'utf8'), 'runtime');
  assert.equal(fs.readFileSync(path.join(runtimeDirectory, 'skills', '.system', 'bundled-skill'), 'utf8'), 'runtime');
  assert.equal(fs.readFileSync(path.join(runtimeDirectory, 'skills', 'user-skill', 'SKILL.md'), 'utf8'), 'unchanged');
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'unchanged');
  for (const filename of protectedFiles) assert.equal(fs.readFileSync(path.join(runtimeDirectory, filename), 'utf8'), 'unchanged');
  assert.deepEqual(fs.readdirSync(siblingDirectory), []);
});

test('门禁、基线及 Claude 不获得 Codex 数据库写权限', { skip: process.platform !== 'darwin' }, context => {
  const root = fixture(context);
  const workingDirectory = path.join(root, 'worktree');
  const runtimeDirectory = path.join(root, 'codex-home');
  fs.mkdirSync(workingDirectory);
  fs.mkdirSync(runtimeDirectory);
  process.env.CODEX_HOME = runtimeDirectory;
  const codex = path.join(root, 'codex-fixture');
  const claude = path.join(root, 'claude-fixture');
  for (const command of [codex, claude]) fs.writeFileSync(command, `#!/bin/sh
if (printf 'blocked' > ${JSON.stringify(path.join(runtimeDirectory, 'state_5.sqlite'))}) 2>/dev/null; then exit 42; fi
`, { mode: 0o700 });
  for (const [command, phase] of [[codex, 'verify'], [codex, 'baseline'], [claude, 'agent'], [claude, 'review']]) {
    const invocation = wrapCommand(command, [], workingDirectory, phase);
    const result = spawnSync(invocation.command, invocation.args, {
      cwd: workingDirectory, env: childEnvironment(phase, command === codex ? 'codex' : 'claude'), encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.equal(fs.existsSync(path.join(runtimeDirectory, 'state_5.sqlite')), false);
});

test('Codex TLS 仅可写系统查询到的证书锁，缓存邻居和钥匙串仍不可写', { skip: process.platform !== 'darwin' }, context => {
  const root = fixture(context);
  const workingDirectory = path.join(root, 'worktree');
  const cacheDirectory = path.join(root, 'system cache');
  const cacheAlias = path.join(root, 'cache-link');
  const lockFile = path.join(cacheDirectory, 'mds', 'mds.lock');
  fs.mkdirSync(workingDirectory);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.symlinkSync(cacheDirectory, cacheAlias);
  fs.writeFileSync(lockFile, 'original');
  const neighborFile = path.join(path.dirname(lockFile), 'mds.lock.other');
  const keychainFile = path.join(root, 'login.keychain-db');
  for (const filename of [neighborFile, keychainFile]) fs.writeFileSync(filename, 'protected');
  const queries = [];
  context.mock.method(childProcess, 'execFileSync', (command, args, options) => {
    assert.equal(command, '/usr/bin/getconf');
    assert.deepEqual(args, ['DARWIN_USER_CACHE_DIR']);
    assert.ok(options.timeout > 0 && options.timeout <= 5000);
    assert.equal(options.env.OPENAI_API_KEY, undefined);
    queries.push(command);
    return `${cacheAlias}/\n`;
  });
  const command = path.join(root, 'codex-tls-fixture');
  fs.writeFileSync(command, `#!/bin/sh
set -eu
printf 'certificate-lock' > "$CERTIFICATE_LOCK"
if (printf 'blocked' > "$CACHE_NEIGHBOR") 2>/dev/null; then exit 42; fi
if (printf 'blocked' > "$KEYCHAIN_FILE") 2>/dev/null; then exit 43; fi
if (printf 'blocked' > "$CACHE_OUTSIDE") 2>/dev/null; then exit 44; fi
`, { mode: 0o700 });
  for (const phase of ['agent', 'review']) {
    const invocation = wrapCommand(command, [], workingDirectory, phase);
    const result = spawnSync(invocation.command, invocation.args, {
      cwd: workingDirectory, env: { ...childEnvironment(phase, 'codex'), CERTIFICATE_LOCK: lockFile,
        CACHE_NEIGHBOR: neighborFile, KEYCHAIN_FILE: keychainFile, CACHE_OUTSIDE: path.join(cacheDirectory, 'outside') },
      encoding: 'utf8', timeout: 10000,
    });
    assert.equal(result.status, 0, result.stderr);
  }
  assert.ok(queries.length > 0);
  assert.equal(fs.readFileSync(lockFile, 'utf8'), 'certificate-lock');
  for (const filename of [neighborFile, keychainFile]) assert.equal(fs.readFileSync(filename, 'utf8'), 'protected');
});

test('证书锁查询失败或返回无效路径时拒绝派发，不放宽沙箱', { skip: process.platform !== 'darwin' }, context => {
  const root = fixture(context);
  const workingDirectory = path.join(root, 'worktree');
  fs.mkdirSync(workingDirectory);
  let cacheDirectory = '';
  context.mock.method(childProcess, 'execFileSync', () => {
    if (cacheDirectory === 'error') throw new Error('getconf failed');
    return cacheDirectory;
  });
  for (cacheDirectory of ['', 'relative/cache', 'error']) {
    assert.throws(() => wrapCommand('codex', [], workingDirectory, 'agent'), /证书.*目录|证书.*锁/);
  }
  for (const [command, phase] of [['codex', 'verify'], ['codex', 'baseline'], ['claude', 'agent'], ['claude', 'review']]) {
    assert.doesNotThrow(() => wrapCommand(command, [], workingDirectory, phase));
  }
});

test('仅外层沙箱包装的 Codex 执行任务使用单层隔离，新建和续跑不继承交互审批', { skip: process.platform !== 'darwin' }, context => {
  const root = fixture(context);
  const workingDirectory = path.join(root, 'worktree');
  fs.mkdirSync(workingDirectory);
  const sessionId = 'abcdabcd-abcd-abcd-abcd-abcdabcdabcd';
  for (const session of ['', sessionId]) {
    const args = Object.freeze(['-s', 'workspace-write', '-a', 'never', 'exec', '--json',
      ...(session ? ['resume'] : []), '--model=configured-model', ...(session ? [session] : []), '--', 'resume']);
    const original = [...args];
    const invocation = wrapCommand('codex', args, workingDirectory, 'agent');
    assert.equal(invocation.command, '/usr/bin/sandbox-exec');
    const commandIndex = invocation.args.indexOf('codex');
    const argumentsAfterWrapper = invocation.args.slice(commandIndex + 1);
    const expected = ['exec', ...(session ? ['--json', 'resume'] : []),
      '--dangerously-bypass-approvals-and-sandbox', '-c', 'approval_policy="never"',
      ...(!session ? ['--json'] : []), '--model=configured-model', ...(session ? [session] : []), '--', 'resume'];
    assert.deepEqual(argumentsAfterWrapper, expected);
    assert.deepEqual(args, original);
    assert.ok(invocation.args[invocation.args.indexOf('-p') + 1].includes('(deny file-write*)'));
  }
});

test('只读审查、非执行命令和未包装路径不添加 Codex 内层隔离关闭选项', { skip: process.platform !== 'darwin' }, context => {
  const root = fixture(context);
  const workingDirectory = path.join(root, 'worktree');
  fs.mkdirSync(workingDirectory);
  const args = ['-s', 'read-only', '-a', 'never', 'exec', '--json', '--', 'prompt'];
  for (const [command, phase] of [['codex', 'review'], ['claude', 'agent'], ['codex', 'verify'], ['codex', 'diagnostics']]) {
    const invocation = wrapCommand(command, args, workingDirectory, phase);
    assert.ok(!invocation.args.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.deepEqual(invocation.args.slice(-args.length), args);
  }
  const status = wrapCommand('codex', ['mcp', 'list', '--json'], workingDirectory, 'agent');
  assert.ok(!status.args.includes('--dangerously-bypass-approvals-and-sandbox'));
});

test('外层沙箱不可用时拒绝执行，不返回关闭内层隔离的裸命令', { skip: process.platform !== 'darwin' }, context => {
  const root = fixture(context);
  const access = fs.accessSync;
  context.mock.method(fs, 'accessSync', (filename, ...args) => {
    if (filename === '/usr/bin/sandbox-exec') throw new Error('fixture sandbox unavailable');
    return access(filename, ...args);
  });
  assert.throws(() => wrapCommand('codex', ['-s', 'workspace-write', '-a', 'never', 'exec', '--json', '--', 'prompt'], root, 'agent'),
    /sandbox-exec 不可用.*阻止未隔离/);
});
