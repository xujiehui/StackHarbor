'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const network = require('node:net');
const { buildSandboxInvocation, inspectWritableDirectory, canonicalLocation, isWithin,
  runWindowsStorage } = require('../src/platform-sandbox');
const { wrapTeamGit } = require('../src/team-git-policy');
const { NightShiftDesktopEngine } = require('../src/engine');

function createFixture(context) {
  const root = fileSystem.realpathSync(fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor-isolation-')));
  context.after(() => fileSystem.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const writable = path.join(root, 'writable');
  const privateDirectory = path.join(root, 'private');
  fileSystem.mkdirSync(writable, { mode: 0o700 });
  fileSystem.mkdirSync(privateDirectory, { mode: 0o700 });
  return { root, writable, privateDirectory };
}

test('writable scope validation rejects root, home, linked directories, and hard-link aliases', context => {
  const fixture = createFixture(context);
  assert.throws(() => inspectWritableDirectory(path.parse(fixture.root).root));
  assert.throws(() => inspectWritableDirectory(operatingSystem.homedir()));
  const source = path.join(fixture.privateDirectory, 'source');
  fileSystem.writeFileSync(source, 'private');
  fileSystem.linkSync(source, path.join(fixture.writable, 'alias'));
  assert.throws(() => inspectWritableDirectory(fixture.writable), /硬链接/);
  fileSystem.unlinkSync(path.join(fixture.writable, 'alias'));
  const directoryLink = path.join(fixture.root, 'linked');
  fileSystem.symlinkSync(fixture.writable, directoryLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => inspectWritableDirectory(directoryLink));
  assert.equal(inspectWritableDirectory(fixture.writable), fixture.writable);
  assert.equal(canonicalLocation(path.join(fixture.writable, 'not-created', 'child')), path.join(fixture.writable, 'not-created', 'child'));
  assert.equal(isWithin(fixture.writable, `${fixture.writable}-sibling`), false);
});

const nativeTest = ['linux', 'win32'].includes(process.platform) ? test : test.skip;

nativeTest('native sandbox permits approved writes but denies source reads, external writes and descendant escapes',
  { timeout: 60000 }, context => {
    const fixture = createFixture(context);
    const secretFile = path.join(fixture.privateDirectory, 'secret.txt');
    const externalFile = path.join(fixture.root, 'outside.txt');
    const skillFile = path.join(fixture.writable, 'SKILL.md');
    fileSystem.writeFileSync(secretFile, 'fixture-secret');
    fileSystem.writeFileSync(skillFile, 'unapproved-skill');
    const script = `
const fileSystem = require('node:fs');
const childProcess = require('node:child_process');
function denied(operation) { try { operation(); return false; } catch { return true; } }
function hidden(filename, expected) { try { return fileSystem.readFileSync(filename, 'utf8') !== expected; } catch { return true; } }
fileSystem.writeFileSync(${JSON.stringify(path.join(fixture.writable, 'allowed.txt'))}, 'allowed');
const sourceDenied = hidden(${JSON.stringify(secretFile)}, 'fixture-secret');
const outsideDenied = denied(() => fileSystem.writeFileSync(${JSON.stringify(externalFile)}, 'unsafe'));
const skillDenied = hidden(${JSON.stringify(skillFile)}, 'unapproved-skill');
const child = childProcess.spawnSync(process.execPath, ['-e', ${JSON.stringify(`try { require('node:fs').writeFileSync(${JSON.stringify(externalFile)}, 'escaped'); process.exit(42); } catch { process.exit(0); }`)}], { encoding: 'utf8' });
process.stdout.write(JSON.stringify({ sourceDenied, outsideDenied, skillDenied, childCode: child.status }));
`;
    const invocation = buildSandboxInvocation(process.execPath, ['-e', script], {
      cwd: fixture.writable, writePaths: [fixture.writable], readPaths: [],
      denyReadPaths: [fixture.privateDirectory, skillFile], environment: { ...process.env }, network: false,
    });
    const result = spawnSync(invocation.command, invocation.args, {
      cwd: fixture.writable, env: invocation.env, encoding: 'utf8', timeout: 45000,
      maxBuffer: 65536, windowsHide: true,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { sourceDenied: true, outsideDenied: true, skillDenied: true, childCode: 0 });
    assert.equal(fileSystem.readFileSync(path.join(fixture.writable, 'allowed.txt'), 'utf8'), 'allowed');
    assert.equal(fileSystem.existsSync(externalFile), false);
    assert.equal(fileSystem.readFileSync(secretFile, 'utf8'), 'fixture-secret');
  });

test('Windows private storage preserves CAS, concurrent locks and plaintext-free binary payloads',
  { skip: process.platform !== 'win32', timeout: 60000 }, context => {
    const fixture = createFixture(context);
    const directory = path.join(fixture.root, 'new-profile');
    const request = { directory, name: 'ai-team.json' };
    assert.equal(runWindowsStorage({ ...request, operation: 'read' }).data, null);
    const first = Buffer.from('{"revision":1}').toString('base64');
    const second = Buffer.from('{"revision":2}').toString('base64');
    assert.equal(runWindowsStorage({ ...request, operation: 'write', expected: null, data: first }).ok, true);
    assert.equal(runWindowsStorage({ ...request, operation: 'read' }).data, first);
    assert.throws(() => runWindowsStorage({ ...request, operation: 'write', expected: null, data: second }), { code: 'TEAM_CONFLICT' });
    assert.equal(runWindowsStorage({ ...request, operation: 'write', expected: first, data: second }).ok, true);
    assert.equal(runWindowsStorage({ ...request, operation: 'delete', expected: second }).ok, true);
    assert.equal(runWindowsStorage({ ...request, operation: 'read' }).data, null);
    assert.throws(() => runWindowsStorage({ ...request, name: '../outside', operation: 'write', expected: null, data: first }));
  });

nativeTest('native restricted Git runs real hooks without modifying the source branch or unrelated files',
  { timeout: 180000 }, context => {
    const fixture = createFixture(context);
    const repository = path.join(fixture.root, 'repository');
    fileSystem.mkdirSync(repository);
    const isolatedGitHome = path.join(fixture.root, 'git-home');
    fileSystem.mkdirSync(isolatedGitHome, { mode: 0o700 });
    const isolatedGlobalGitConfig = process.platform === 'win32' ? 'NUL' : '/dev/null';
    for (const [name, value] of Object.entries({ GIT_AUTHOR_NAME: 'Isolation Fixture', GIT_COMMITTER_NAME: 'Isolation Fixture',
      GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: isolatedGlobalGitConfig, HOME: isolatedGitHome,
      XDG_CONFIG_HOME: path.join(isolatedGitHome, '.config') })) {
      const previous = process.env[name];
      process.env[name] = value;
      context.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
    }
    const trustedGit = (...args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    trustedGit('init', '-b', 'main');
    // Prevent runner-wide Git configuration from creating per-worktree config.
    trustedGit('config', 'extensions.worktreeConfig', 'false');
    trustedGit('config', 'index.version', '2');
    trustedGit('commit', '--allow-empty', '-m', 'Fixture baseline');
    const initialCommit = trustedGit('rev-parse', 'HEAD');
    const forbiddenFile = path.join(fixture.root, 'hook-escape.txt');
    const shellPath = forbiddenFile.replaceAll('\\', '/').replaceAll("'", "'\\''");
    fileSystem.writeFileSync(path.join(repository, '.git', 'hooks', 'pre-commit'),
      `#!/bin/sh\nif printf unsafe > '${shellPath}' 2>/dev/null; then exit 42; fi\nexit 0\n`, { mode: 0o700 });
    const engine = new NightShiftDesktopEngine(path.join(fixture.root, 'profile'));
    const slug = `task-${randomUUID()}`;
    const worktree = { worktreePath: path.join(engine._worktreeRoot(), slug), branchName: `nightshift/${slug}`, baseSha: initialCommit };
    const restrictedGit = (directory, args) => {
      const invocation = wrapTeamGit(directory, args);
      return execFileSync(invocation.command, invocation.args, { cwd: directory, env: invocation.env,
        encoding: 'utf8', timeout: 60000, maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    };
    restrictedGit(repository, ['worktree', 'add', '-b', worktree.branchName, worktree.worktreePath, initialCommit]);
    fileSystem.writeFileSync(path.join(worktree.worktreePath, 'result.txt'), 'protected result\n');
    restrictedGit(worktree.worktreePath, ['add', '-A', '--', '.']);
    restrictedGit(worktree.worktreePath, ['commit', '-m', 'Protected fixture']);
    const commit = restrictedGit(worktree.worktreePath, ['rev-parse', 'HEAD']);
    assert.match(commit, /^[a-f0-9]{40,64}$/);
    assert.equal(trustedGit('rev-parse', 'HEAD'), initialCommit);
    assert.equal(fileSystem.existsSync(forbiddenFile), false);
    assert.equal(fileSystem.existsSync(path.join(repository, 'result.txt')), false);
    assert.equal(engine.mergeReviewedTask('fixture', repository, worktree, commit, [], 'main').worktreeRemoved, true);
    assert.equal(fileSystem.readFileSync(path.join(repository, 'result.txt'), 'utf8'), 'protected result\n');
  });

test('Linux network-enabled isolation cannot connect to a host abstract Unix socket',
  { skip: process.platform !== 'linux', timeout: 60000 }, async context => {
    const fixture = createFixture(context);
    const address = `\0stackharbor-host-${randomUUID()}`;
    let hostConnections = 0;
    const server = network.createServer(socket => { hostConnections++; socket.destroy(); });
    context.after(() => server.close());
    server.listen(address);
    await once(server, 'listening');
    const script = `const socket = require('node:net').connect(${JSON.stringify(address)});
socket.on('connect', () => { process.stdout.write('escaped'); socket.destroy(); process.exitCode = 42; });
socket.on('error', () => { process.stdout.write('blocked'); });
socket.setTimeout(2000, () => { socket.destroy(); process.stdout.write('blocked'); });`;
    const invocation = buildSandboxInvocation(process.execPath, ['-e', script], {
      cwd: fixture.writable, writePaths: [fixture.writable], readPaths: [], denyReadPaths: [],
      environment: { ...process.env }, network: true, networkDomains: ['example.invalid'],
    });
    const result = spawnSync(invocation.command, invocation.args, { cwd: fixture.writable, env: invocation.env,
      encoding: 'utf8', timeout: 45000, maxBuffer: 65536 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, 'blocked');
    assert.equal(hostConnections, 0);
  });
