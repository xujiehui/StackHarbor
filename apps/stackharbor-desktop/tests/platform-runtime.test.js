'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const virtualMachine = require('node:vm');
const { execFileSync } = require('node:child_process');
const { KeepAwakeManager, NightShiftDesktopEngine, inspectGitRepo } = require('../src/engine');
const { listWorktrees } = require('../src/worktree-manager');
const { readActiveScope } = require('../src/conflicts');
const { preflight } = require('../src/preflight');
const { createRoleModel } = require('../src/role-cli');
const { runTextCli } = require('../src/text-cli');

test('native power blockers are acquired once and always released, including identifier zero', () => {
  const activeIdentifiers = new Set();
  let acquisitions = 0;
  const manager = new KeepAwakeManager({
    start(kind) {
      assert.equal(kind, 'prevent-display-sleep');
      const identifier = acquisitions++;
      activeIdentifiers.add(identifier);
      return identifier;
    },
    isStarted(identifier) { return activeIdentifiers.has(identifier); },
    stop(identifier) { activeIdentifiers.delete(identifier); },
  });
  assert.equal(manager.isActive(), false);
  assert.equal(manager.acquire().active, true);
  assert.equal(manager.acquire().active, true);
  assert.equal(acquisitions, 1);
  manager.release();
  manager.release();
  assert.equal(manager.isActive(), false);
  assert.equal(activeIdentifiers.size, 0);
  assert.equal(manager.acquire().active, true);
  manager.release();
});

function loadCredentialPolicy(platform, storage) {
  const module = { exports: {} };
  virtualMachine.runInNewContext(fileSystem.readFileSync(require.resolve('../src/execution-policy'), 'utf8'), {
    module, Buffer, process: { platform, env: {} },
    require(name) {
      if (name === 'electron') return { safeStorage: storage };
      // This suite checks encrypted envelopes; real ACL enforcement is tested by test:isolation on Windows.
      if (name === './platform-sandbox') return { runWindowsStorage(request) {
        const filename = path.join(request.directory, request.name);
        const previous = fileSystem.existsSync(filename) ? fileSystem.readFileSync(filename).toString('base64') : null;
        if (request.operation === 'read') return { data: previous };
        assert.equal(previous, request.expected);
        if (request.operation === 'delete') fileSystem.rmSync(filename, { force: true });
        else {
          fileSystem.mkdirSync(request.directory, { recursive: true, mode: 0o700 });
          fileSystem.writeFileSync(filename, Buffer.from(request.data, 'base64'), { mode: 0o600 });
        }
        return { ok: true };
      } };
      return require(name);
    },
  });
  return module.exports;
}

for (const platform of ['darwin', 'win32', 'linux']) {
  test(`${platform} stores credentials only through encrypted system storage`, context => {
    const directory = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor-credentials-'));
    context.after(() => fileSystem.rmSync(directory, { recursive: true, force: true }));
    const encryptedRecords = new Map();
    const policy = loadCredentialPolicy(platform, {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString(value) {
        const identifier = `encrypted-record-${encryptedRecords.size}`;
        encryptedRecords.set(identifier, value);
        return Buffer.from(identifier);
      },
      decryptString(value) { return encryptedRecords.get(value.toString()); },
    });
    policy.configureCredentials(directory, 'codex', 'private-fixture-token');
    policy.initializeCredentials(directory);
    assert.equal(policy.hasStoredCredential('codex'), true);
    assert.doesNotMatch(fileSystem.readFileSync(path.join(directory, 'codex.enc'), 'utf8'), /private-fixture-token/);
    policy.configureToolCredential(directory, 'fixture', 'private-mcp-token', 'https://fixture.invalid/mcp');
    assert.equal(policy.readToolCredential(directory, 'fixture', 'https://fixture.invalid/mcp'), 'private-mcp-token');
    assert.throws(() => policy.readToolCredential(directory, 'fixture', 'https://different.invalid/mcp'));
    policy.configureCredentials(directory, 'codex', '');
    assert.equal(policy.hasStoredCredential('codex'), false);
  });
}

test('Linux basic_text storage is rejected even if Electron reports encryption available', () => {
  const policy = loadCredentialPolicy('linux', {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'basic_text',
    encryptString() { assert.fail('plaintext backend must never receive a token'); },
  });
  assert.throws(() => policy.configureCredentials(operatingSystem.tmpdir(), 'codex', 'private-token'), /safeStorage/);
});

test('unavailable role runtime never starts an unconfined CLI', { skip: process.platform === 'darwin' }, async context => {
  const sourceHome = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor-missing-role-'));
  const previousKey = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = 'fixture-key';
  context.after(() => {
    if (previousKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = previousKey;
    fileSystem.rmSync(sourceHome, { recursive: true, force: true });
  });
  await assert.rejects(createRoleModel({
    policy: { provider: 'codex', account: { id: 'fixture', provider: 'codex', source: 'cli' } },
    sourceHome, commands: { codex: path.join(sourceHome, 'missing-cli') },
    execute() { assert.fail('unsupported sandbox must block subprocess creation'); },
  }), { kind: 'platform' });
});

test('native CLI and quality gate complete an isolated Git task and fast-forward acceptance', { timeout: 30000 }, async context => {
  const directory = fileSystem.realpathSync(fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor runtime ')));
  context.after(() => fileSystem.rmSync(directory, { recursive: true, force: true, maxRetries: 3 }));
  for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 'Platform Fixture', GIT_COMMITTER_NAME: 'Platform Fixture',
    GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' })) {
    const previous = process.env[name];
    process.env[name] = value;
    context.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const repoPath = path.join(directory, 'repository with spaces');
  fileSystem.mkdirSync(repoPath);
  const git = (...args) => execFileSync('git', args, { cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-b', 'main');
  git('commit', '--allow-empty', '-m', 'Fixture baseline');
  const originalCommit = git('rev-parse', 'HEAD');
  const script = path.join(directory, 'fixture.cjs');
  fileSystem.writeFileSync(script, `#!/usr/bin/env node
function finish(input = '') {
  if (process.platform === 'win32' && !input.includes('Literal prompt with "quotes" & metacharacters %PATH% !')) process.exit(42);
  require('node:fs').writeFileSync('result.txt', 'platform result\\n');
}
if (process.platform === 'win32') {
  let input = '';
  process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk; }).on('end', () => finish(input));
} else finish();
`, { mode: 0o700 });
  let command = script;
  if (process.platform === 'win32') {
    command = path.join(directory, 'fixture.cmd');
    fileSystem.writeFileSync(command, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  }
  const engine = new NightShiftDesktopEngine(path.join(directory, 'profile'));
  const config = { repoPath, branch: 'main', codexCmd: command,
    verifyCmd: 'node -e "require(\'node:fs\').accessSync(\'result.txt\')"' };
  assert.equal(inspectGitRepo(repoPath).repoPath, repoPath);
  assert.deepEqual((await preflight(config)).errors, []);
  const result = await engine.runLocalTask({ id: 'PLATFORM-1', runtime: 'codex', title: 'Platform fixture',
    prompt: 'Literal prompt with "quotes" & metacharacters %PATH% !' }, config);
  assert.equal(result.status, 'pr_ready', result.reason);
  assert.equal(git('rev-parse', 'HEAD'), originalCommit);
  assert.ok(result.diffs[0].lines.some(line => line.s === '+platform result'));
  const task = { id: 'PLATFORM-1', title: 'Platform fixture', status: 'ready_for_review', worktree: result };
  const saved = engine.saveState({ version: 1, selectedRepo: repoPath, repositories: {
    [repoPath]: { repo: { repoPath }, queue: { tasks: [task] } },
  } });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(engine.loadState().repositories[repoPath].queue.tasks[0].id, task.id);
  const entries = await listWorktrees(engine, repoPath);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].canOpen, true);
  engine.activeRuns.set(task.id, { canceled: false });
  try { assert.deepEqual(await readActiveScope(engine, repoPath, task.id, result), ['result.txt']); }
  finally { engine.activeRuns.delete(task.id); }
  assert.equal(engine.mergeReviewedTask(task.id, repoPath, result, result.commitSha, [], 'main').worktreeRemoved, true);
  assert.equal(git('rev-parse', 'HEAD'), result.commitSha);
  assert.equal(fileSystem.readFileSync(path.join(repoPath, 'result.txt'), 'utf8').trim(), 'platform result');
});

test('Windows Claude text requests use stdin and a private file for multiline instructions',
  { skip: process.platform !== 'win32' }, async context => {
    const directory = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor text fixture '));
    const previousPath = process.env.PATH;
    context.after(() => {
      process.env.PATH = previousPath;
      fileSystem.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
    });
    process.env.PATH = `${directory}${path.delimiter}${previousPath}`;
    const script = path.join(directory, 'claude.cjs');
    fileSystem.writeFileSync(script, `
const fileSystem = require('node:fs');
const flagIndex = process.argv.indexOf('--system-prompt-file');
if (flagIndex < 0 || fileSystem.readFileSync(process.argv[flagIndex + 1], 'utf8') !== 'first line\\nsecond line') process.exit(42);
let input = '';
process.stdin.setEncoding('utf8').on('data', chunk => { input += chunk; }).on('end', () => {
  if (input !== 'input\\nwith "quotes" & %PATH%') process.exit(43);
  process.stdout.write(JSON.stringify({ subtype: 'success', result: 'fixture reply' }));
});
`);
    fileSystem.writeFileSync(path.join(directory, 'claude.cmd'), `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
    const result = await runTextCli({ provider: 'claude', instructions: 'first line\nsecond line',
      input: 'input\nwith "quotes" & %PATH%', timeout: 10000 });
    assert.equal(result.text, 'fixture reply');
  });

test('Windows state shards do not require Unix permissions or directory descriptors', context => {
  const directory = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor-windows-state-'));
  context.after(() => fileSystem.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'state.json');
  const module = { exports: {} };
  const windowsFileSystem = {
    ...fileSystem,
    lstatSync(location, options) {
      const statistics = fileSystem.lstatSync(location, options);
      return statistics?.isDirectory() ? Object.assign(statistics, { mode: 0o40777 }) : statistics;
    },
    openSync(location, ...options) {
      assert.notEqual(location, `${filename}.parts`, 'Windows cannot open a directory as a file');
      return fileSystem.openSync(location, ...options);
    },
  };
  virtualMachine.runInNewContext(fileSystem.readFileSync(require.resolve('../src/state-parts'), 'utf8'), {
    module, Buffer, process: { platform: 'win32' },
    require(name) { return name === 'node:fs' ? windowsFileSystem : require(name); },
  });
  const state = { version: 1, repositories: { fixture: { queue: { tasks: [{ id: 'persisted', logs: ['fixture'] }] } } } };
  const manifest = JSON.parse(module.exports.encodeState(filename, state));
  const restored = module.exports.decodeState(filename, manifest);
  assert.deepEqual(JSON.parse(JSON.stringify(restored)), state);
});
