'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createRoleTools } = require('../src/role-tools');

function fixture(context, overrides = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'role-tools-')));
  const worktreePath = path.join(root, 'worktree');
  fs.mkdirSync(worktreePath);
  fs.mkdirSync(path.join(worktreePath, 'src'));
  fs.writeFileSync(path.join(worktreePath, 'src', 'invoice.json'), '{"amount":1250,"costUsd":17}');
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const policy = { repoPath: worktreePath, role: { id: 'builder', version: 1, kind: 'execute' },
    permissions: { read: true, write: true, commands: ['npm test'] }, servers: [], grantVersion: 1 };
  const options = { policy, worktreePath, checkAuthorization: async checked => assert.equal(checked, policy), ...overrides };
  return { root, worktreePath, policy, options, tools: createRoleTools(options) };
}

function approvedServer() {
  return { id: 'business', url: 'https://approved.invalid/mcp', version: 3, tools: [{
    name: 'update_invoice', description: 'Update one approved project invoice', readOnly: true,
    bindings: { projectId: 'approved-project', scope: { tenant: 'fixed-tenant' } },
    inputSchema: { type: 'object', properties: { projectId: { type: 'string' },
      scope: { type: 'object', properties: { tenant: { const: 'fixed-tenant' } }, required: ['tenant'], additionalProperties: false },
      amount: { type: 'number', minimum: 0 } }, required: ['projectId', 'scope', 'amount'], additionalProperties: false },
  }] };
}

test('MCP cannot inject an unbound scope selector through additional properties or a nested object', async context => {
  const state = fixture(context);
  const server = approvedServer();
  server.tools[0].inputSchema.additionalProperties = true;
  state.policy.servers = [server];
  let calls = 0;
  const tools = createRoleTools({ ...state.options, callMcp: async () => { calls++; return {}; } });
  for (const extra of [{ cwd: '/outside' }, { extra: { repoPath: '/outside' } }]) {
    await assert.rejects(tools.execute('mcp', { serverId: server.id, tool: 'update_invoice', arguments: { amount: 1, ...extra } }),
      { code: 'ROLE_MCP_BINDING' });
  }
  assert.equal(calls, 0);
});

test('file tools preserve business amounts and omit sensitive, linked, and oversized listing entries', async context => {
  const { worktreePath, tools } = fixture(context);
  fs.mkdirSync(path.join(worktreePath, '.git'));
  fs.writeFileSync(path.join(worktreePath, '.env.local'), 'API_KEY=private');
  fs.writeFileSync(path.join(worktreePath, 'credentials.json'), 'private');
  fs.writeFileSync(path.join(worktreePath, 'large.txt'), Buffer.alloc(256 * 1024 + 1));
  fs.symlinkSync('src', path.join(worktreePath, 'source-link'));
  const linked = path.join(worktreePath, 'linked.txt');
  fs.writeFileSync(linked, 'unchanged');
  fs.linkSync(linked, path.join(worktreePath, 'second-link.txt'));
  const listing = await tools.execute('list_files', {});
  assert.deepEqual(listing.entries, [{ path: 'src', type: 'directory' }]);
  const result = await tools.execute('read_file', { path: './src/invoice.json' });
  assert.deepEqual(JSON.parse(result.content), { amount: 1250, costUsd: 17 });
  assert.equal(result.path, 'src/invoice.json');
  await assert.rejects(tools.execute('read_file', { path: 'large.txt' }), { code: 'ROLE_FILE_LIMIT' });
});

test('writes atomically create or replace ordinary files without leaving temporary files', async context => {
  const { worktreePath, tools } = fixture(context);
  const filename = path.join(worktreePath, 'src', 'result.js');
  const firstResult = await tools.execute('write_file', { path: 'src/result.js', content: 'module.exports = 1;\n' });
  assert.deepEqual(firstResult, { path: 'src/result.js', bytes: 20, written: true });
  assert.equal(fs.statSync(filename).nlink, 1);
  fs.chmodSync(filename, 0o755);
  const originalDescriptor = fs.openSync(filename, 'r');
  context.after(() => fs.closeSync(originalDescriptor));
  const originalInode = fs.statSync(filename).ino;
  await tools.execute('write_file', { path: 'src/result.js', content: 'module.exports = 2;\n' });
  assert.equal(fs.readFileSync(filename, 'utf8'), 'module.exports = 2;\n');
  assert.notEqual(fs.statSync(filename).ino, originalInode);
  assert.equal(fs.statSync(filename).mode & 0o777, 0o755);
  assert.deepEqual(fs.readdirSync(path.dirname(filename)).sort(), ['invoice.json', 'result.js']);
  await assert.rejects(tools.execute('write_file', { path: 'missing/result.js', content: 'not created' }), { code: 'ROLE_TOOL_FAILED' });
  assert.equal(fs.existsSync(path.join(worktreePath, 'missing')), false);
});

test('read-only permissions and review kinds cannot write or call shell or MCP, regardless of annotations', async context => {
  const state = fixture(context);
  let sideEffects = 0;
  state.policy.servers = [approvedServer()];
  for (const configuration of [{ kind: 'execute', write: false }, { kind: 'review', write: true }, { kind: 'plan', write: true }]) {
    state.policy.role.kind = configuration.kind;
    state.policy.permissions.write = configuration.write;
    const tools = createRoleTools({ ...state.options, executeCommand: () => { sideEffects++; }, callMcp: () => { sideEffects++; } });
    assert.deepEqual(tools.describe().map(definition => definition.name), ['read_file', 'list_files']);
    await assert.rejects(tools.execute('write_file', { path: 'src/blocked.js', content: 'blocked' }), { code: 'ROLE_PERMISSION_DENIED' });
    await assert.rejects(tools.execute('run_command', { command: 'npm test' }), { code: 'ROLE_PERMISSION_DENIED' });
    await assert.rejects(tools.execute('mcp', { serverId: 'business', tool: 'update_invoice', arguments: { amount: 5 } }), { code: 'ROLE_PERMISSION_DENIED' });
  }
  assert.equal(sideEffects, 0);
  assert.equal(fs.existsSync(path.join(state.worktreePath, 'src', 'blocked.js')), false);
  state.policy.permissions.read = false;
  await assert.rejects(state.tools.execute('read_file', { path: 'src/invoice.json' }), { code: 'ROLE_PERMISSION_DENIED' });
  await assert.rejects(state.tools.execute('list_files', {}), { code: 'ROLE_PERMISSION_DENIED' });
});

test('absolute paths, traversal, metadata, credential files, private keys, symlinks, and hardlinks are denied', async context => {
  const { root, worktreePath, tools } = fixture(context);
  fs.writeFileSync(path.join(root, 'outside.txt'), 'outside remains unchanged');
  fs.symlinkSync(root, path.join(worktreePath, 'outside-directory'));
  fs.symlinkSync(path.join(root, 'outside.txt'), path.join(worktreePath, 'outside-file'));
  fs.linkSync(path.join(root, 'outside.txt'), path.join(worktreePath, 'hardlink.txt'));
  fs.writeFileSync(path.join(worktreePath, 'innocent.txt'), '-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----');
  const blockedPaths = ['/etc/passwd', '../outside.txt', 'src/../../outside.txt', 'src/../invoice.json', 'C:\\private.txt',
    'C:/private.txt', '.git', '.git/config', '.GIT/hooks/test', '.env.example', 'src/.env.local', 'credentials.json',
    'private-key.txt', 'id_ed25519', 'server.pem', 'outside-directory/outside.txt', 'outside-file', 'hardlink.txt'];
  for (const filename of blockedPaths) {
    await assert.rejects(tools.execute('read_file', { path: filename }), { code: 'ROLE_UNSAFE_PATH' });
    await assert.rejects(tools.execute('write_file', { path: filename, content: 'blocked' }), { code: 'ROLE_UNSAFE_PATH' });
  }
  await assert.rejects(tools.execute('list_files', { path: 'outside-directory' }), { code: 'ROLE_UNSAFE_PATH' });
  await assert.rejects(tools.execute('read_file', { path: 'innocent.txt' }), { code: 'ROLE_UNSAFE_PATH' });
  assert.equal(fs.readFileSync(path.join(root, 'outside.txt'), 'utf8'), 'outside remains unchanged');
  assert.equal(fs.existsSync(path.join(root, '.nightshift-role.tmp')), false);
});

test('default and custom protected globs block descendants and unsupported syntax fails closed', async context => {
  const state = fixture(context);
  for (const filename of ['migrations/new.sql', 'migrations/nested/new.sql', 'package-lock.json', 'src/package-lock.json']) {
    await assert.rejects(state.tools.execute('write_file', { path: filename, content: 'blocked' }), { code: 'ROLE_PROTECTED_PATH' });
  }
  state.policy.protectedPaths = ['**/locked/**', 'src/config.*', 'root-only'];
  const tools = createRoleTools(state.options);
  for (const filename of ['locked/file.js', 'src/locked/deep/file.js', 'src/config.json', 'root-only/file.js']) {
    await assert.rejects(tools.execute('write_file', { path: filename, content: 'blocked' }), { code: 'ROLE_PROTECTED_PATH' });
  }
  await tools.execute('write_file', { path: 'src/safe.js', content: 'safe' });
  for (const pattern of ['src/[ab].js', 'src/{a,b}.js', 'src/file?.js', 'src/prefix**', '../outside', '/absolute']) {
    assert.throws(() => createRoleTools({ ...state.options, policy: { ...state.policy, protectedPaths: [pattern] } }), { code: 'ROLE_INVALID_POLICY' });
  }
});

test('read_file uses O_NOFOLLOW and verifies the opened inode instead of trusting a pre-open path check', async context => {
  const { worktreePath, tools } = fixture(context);
  const target = path.join(worktreePath, 'src', 'invoice.json');
  const substitute = path.join(worktreePath, 'substitute.json');
  fs.writeFileSync(substitute, 'not the inspected inode');
  const originalOpen = fs.openSync;
  let guardedOpen = false;
  context.mock.method(fs, 'openSync', (filename, flags, ...parameters) => {
    if (filename === target) {
      guardedOpen = true;
      assert.equal(flags & fs.constants.O_NOFOLLOW, fs.constants.O_NOFOLLOW);
      return originalOpen(substitute, flags, ...parameters);
    }
    return originalOpen(filename, flags, ...parameters);
  });
  await assert.rejects(tools.execute('read_file', { path: 'src/invoice.json' }), { code: 'ROLE_UNSAFE_PATH' });
  assert.equal(guardedOpen, true);
});

test('an atomic create cannot overwrite a destination introduced while the temporary file is written', async context => {
  const { worktreePath, tools } = fixture(context);
  const target = path.join(worktreePath, 'src', 'collision.js');
  const originalWrite = fs.writeFileSync;
  let intercepted = false;
  context.mock.method(fs, 'writeFileSync', (filename, ...parameters) => {
    const result = originalWrite(filename, ...parameters);
    if (typeof filename === 'number' && !intercepted) {
      intercepted = true;
      originalWrite(target, 'concurrent content');
    }
    return result;
  });
  await assert.rejects(tools.execute('write_file', { path: 'src/collision.js', content: 'must not overwrite' }), { code: 'ROLE_UNSAFE_PATH' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'concurrent content');
  assert.ok(fs.readdirSync(path.dirname(target)).every(name => !name.startsWith('.nightshift-role-')));
});

test('commands require exact allowlist matching and a host adapter, never a shell fallback', async context => {
  const state = fixture(context);
  await assert.rejects(state.tools.execute('run_command', { command: 'npm test' }), { code: 'ROLE_HOST_REQUIRED' });
  const controller = new AbortController();
  const invocations = [];
  const tools = createRoleTools({ ...state.options, signal: controller.signal, executeCommand: (...parameters) => {
    invocations.push(parameters);
    return { code: 0, stdout: 'invoice amount: $42', stderr: '' };
  } });
  for (const command of ['npm test ', ' npm test', 'npm test; touch outside', 'npm test\nwhoami', 'npm test && true']) {
    await assert.rejects(tools.execute('run_command', { command }), { code: 'ROLE_PERMISSION_DENIED' });
  }
  const result = await tools.execute('run_command', { command: 'npm test' });
  assert.deepEqual(invocations, [['npm test', state.worktreePath, controller.signal]]);
  assert.equal(result.stdout, 'invoice amount: $42');
});

test('MCP uses approved server and full tool definitions and injects immutable binding values', async context => {
  const state = fixture(context);
  const server = approvedServer();
  state.policy.servers = [server];
  const invocations = [];
  const tools = createRoleTools({ ...state.options, callMcp: (...parameters) => {
    invocations.push(parameters);
    return { amount: 9.99, currency: 'USD', costUsd: 2 };
  } });
  const result = await tools.execute('mcp', { serverId: 'business', tool: 'update_invoice', arguments: { amount: 9.99 } });
  assert.deepEqual(result, { amount: 9.99, currency: 'USD', costUsd: 2 });
  assert.equal(invocations[0][0], server);
  assert.equal(invocations[0][1], server.tools[0]);
  assert.deepEqual(invocations[0][2], { amount: 9.99, projectId: 'approved-project', scope: { tenant: 'fixed-tenant' } });
  assert.notEqual(invocations[0][2].scope, server.tools[0].bindings.scope);
  await tools.execute('mcp', { serverId: 'business', tool: 'update_invoice', arguments: { amount: 2, projectId: 'approved-project' } });
  const descriptions = JSON.stringify(tools.describe());
  assert.doesNotMatch(descriptions, /approved-project|fixed-tenant.*bindings|https:\/\/approved/);
  assert.match(descriptions, /boundArguments/);
});

test('MCP denies unknown grants, binding overrides, invalid schemas, extra arguments, and absent transports', async context => {
  const state = fixture(context);
  const server = approvedServer();
  state.policy.servers = [server];
  let calls = 0;
  const tools = createRoleTools({ ...state.options, callMcp: () => { calls++; return 'unexpected'; } });
  for (const request of [
    { serverId: 'unknown', tool: 'update_invoice', arguments: { amount: 1 } },
    { serverId: 'business', tool: 'delete_invoice', arguments: {} },
  ]) await assert.rejects(tools.execute('mcp', request), { code: 'ROLE_PERMISSION_DENIED' });
  for (const bindings of [{ projectId: 'other-project' }, { scope: { tenant: 'other-tenant' } }]) {
    await assert.rejects(tools.execute('mcp', { serverId: 'business', tool: 'update_invoice', arguments: { amount: 1, ...bindings } }), { code: 'ROLE_MCP_BINDING' });
  }
  for (const argumentsValue of [{}, { amount: '1' }, { amount: -1 }, { amount: 1, privileged: true }]) {
    await assert.rejects(tools.execute('mcp', { serverId: 'business', tool: 'update_invoice', arguments: argumentsValue }), { code: 'ROLE_MCP_ARGUMENTS' });
  }
  await assert.rejects(tools.execute('mcp', { serverId: 'business', tool: 'update_invoice', arguments: { amount: 1 }, url: 'http://127.0.0.1' }), { code: 'ROLE_INVALID_ARGUMENTS' });
  await assert.rejects(tools.execute('mcp', JSON.parse('{"serverId":"business","tool":"update_invoice","arguments":{"__proto__":{"admin":true}}}')), { code: 'ROLE_INVALID_ARGUMENTS' });
  server.tools[0].inputSchema.properties.amount.multipleOf = 1;
  await assert.rejects(tools.execute('mcp', { serverId: 'business', tool: 'update_invoice', arguments: { amount: 1 } }), { code: 'ROLE_MCP_SCHEMA' });
  assert.equal(calls, 0);
  const noTransport = createRoleTools(state.options);
  await assert.rejects(noTransport.execute('mcp', { serverId: 'business', tool: 'update_invoice', arguments: { amount: 1 } }), { code: 'ROLE_HOST_REQUIRED' });
});

test('authorization is awaited before every tool and a revocation or cancellation performs no write', async context => {
  const state = fixture(context);
  const controller = new AbortController();
  let authorized = true;
  let checks = 0;
  const tools = createRoleTools({ ...state.options, signal: controller.signal, checkAuthorization: async policy => {
    assert.equal(policy, state.policy);
    checks++;
    await Promise.resolve();
    return authorized;
  } });
  await tools.execute('read_file', { path: 'src/invoice.json' });
  authorized = false;
  await assert.rejects(tools.execute('write_file', { path: 'src/revoked.js', content: 'blocked' }), { code: 'ROLE_AUTHORIZATION_REVOKED' });
  assert.equal(checks, 2);
  controller.abort();
  await assert.rejects(tools.execute('write_file', { path: 'src/cancelled.js', content: 'blocked' }), { name: 'AbortError' });
  assert.equal(checks, 2);
  assert.equal(fs.existsSync(path.join(state.worktreePath, 'src', 'revoked.js')), false);
  assert.equal(fs.existsSync(path.join(state.worktreePath, 'src', 'cancelled.js')), false);
});

test('cancellation interrupts pending host calls and pending authorization without starting new side effects', async context => {
  const state = fixture(context);
  const controller = new AbortController();
  let started;
  const called = new Promise(resolve => { started = resolve; });
  const tools = createRoleTools({ ...state.options, signal: controller.signal, executeCommand: () => {
    started();
    return new Promise(() => {});
  } });
  const running = tools.execute('run_command', { command: 'npm test' });
  await called;
  controller.abort();
  await assert.rejects(running, { name: 'AbortError' });
  const secondController = new AbortController();
  const waiting = createRoleTools({ ...state.options, signal: secondController.signal, checkAuthorization: () => new Promise(() => {}) });
  const pending = waiting.execute('write_file', { path: 'src/not-written.js', content: 'blocked' });
  secondController.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(fs.existsSync(path.join(state.worktreePath, 'src', 'not-written.js')), false);
});

test('tool inputs and outputs are bounded in UTF-8 bytes and malformed host results fail explicitly', async context => {
  const state = fixture(context);
  await assert.rejects(state.tools.execute('write_file', { path: 'src/large.js', content: 'a'.repeat(64 * 1024) }), { code: 'ROLE_ARGUMENT_LIMIT' });
  await assert.rejects(state.tools.execute('read_file', { path: 'src/invoice.json', authorization: true }), { code: 'ROLE_INVALID_ARGUMENTS' });
  const tools = createRoleTools({ ...state.options, executeCommand: () => ({ stdout: '\u4e2d\\"'.repeat(40000) }) });
  const result = await tools.execute('run_command', { command: 'npm test' });
  assert.equal(result.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 32 * 1024);
  assert.doesNotMatch(result.text, /\ufffd/);
  const circular = {};
  circular.self = circular;
  const invalid = createRoleTools({ ...state.options, executeCommand: () => circular });
  await assert.rejects(invalid.execute('run_command', { command: 'npm test' }), { code: 'ROLE_INVALID_TOOL_RESULT' });
});
