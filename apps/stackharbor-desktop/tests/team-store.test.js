'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { loadTeam, saveTeamEntry, saveProjectGrant, compileRolePolicy, assertPolicyCurrent } = require('../src/team-store');

const executeFile = promisify(execFile);

function createFixture(context) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-team-store-')));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userDataDir = path.join(root, 'data');
  const repoPath = path.join(root, 'project');
  const otherRepoPath = path.join(root, 'other-project');
  for (const directory of [userDataDir, repoPath, otherRepoPath]) fs.mkdirSync(directory, { mode: 0o700 });
  const fixture = { root, userDataDir, repoPath, otherRepoPath, filename: path.join(userDataDir, 'ai-team.json') };
  fixture.saveEntry = (kind, input) => saveTeamEntry(userDataDir, kind, input, loadTeam(userDataDir).revision);
  fixture.saveGrant = (input, project = repoPath) => saveProjectGrant(userDataDir, project, input, loadTeam(userDataDir).revision);
  fixture.compile = (selection = { roleId: 'planner' }, project = repoPath, defaults = { provider: 'codex', model: '' }) =>
    compileRolePolicy(userDataDir, project, selection, defaults);
  return fixture;
}

function makeRole(fixture, overrides = {}) {
  return { ...loadTeam(fixture.userDataDir).roles.find(role => role.id === 'developer'),
    id: 'custom-developer', preset: false, instructions: 'Original role instructions.', ...overrides };
}

function makeGrant(overrides = {}) {
  return { roleIds: ['planner'], providers: ['codex'], accountIds: ['codex-cli'], skillIds: [], mcpTools: [],
    permissions: { read: true, write: false, commands: [] }, ...overrides };
}

function makeServer(fixture, overrides = {}) {
  return { id: 'helper', name: 'Approved project tools', url: 'http://127.0.0.1:40999/rpc', enabled: true,
    tools: ['inspect', 'update'].map(name => ({ name, description: `${name} project information`,
      inputSchema: { type: 'object', properties: { project: { type: 'string' }, query: { type: 'string' } },
        required: ['project'], additionalProperties: false },
      readOnly: name === 'inspect', bindings: { project: fixture.repoPath } })), ...overrides };
}

function expectCode(operation, code, field) {
  assert.throws(operation, error => {
    assert.equal(error.code, code, error.stack);
    if (field) assert.equal(error.field, field);
    return true;
  });
}

function authorizeDeveloper(fixture, overrides = {}) {
  fixture.saveGrant(makeGrant({ roleIds: ['custom-developer'], permissions: { read: true, write: true, commands: [] }, ...overrides }));
}

test('missing configuration is side-effect free, presets are detached, and a new project has no authorization', context => {
  const fixture = createFixture(context);
  const missingData = path.join(fixture.root, 'not-created', 'data');
  const initial = loadTeam(missingData);
  assert.deepEqual(Object.keys(initial).sort(), ['accounts', 'projects', 'revision', 'roles', 'servers', 'skills', 'version']);
  assert.equal(initial.version, 1);
  assert.equal(initial.revision, 0);
  assert.deepEqual(initial.projects, {});
  assert.deepEqual(initial.roles.map(role => [role.id, role.kind]), [
    ['planner', 'plan'], ['developer', 'execute'], ['reviewer', 'review'],
    ['preset-product-manager', 'plan'], ['preset-delivery-manager', 'plan'], ['preset-ux-designer', 'plan'], ['preset-architect', 'plan'],
    ['preset-frontend-engineer', 'execute'], ['preset-backend-engineer', 'execute'], ['preset-client-engineer', 'execute'],
    ['preset-data-engineer', 'execute'], ['preset-qa-engineer', 'review'], ['preset-test-automation-engineer', 'execute'],
    ['preset-security-reviewer', 'review'], ['preset-performance-reviewer', 'review'], ['preset-devops-engineer', 'execute'],
    ['preset-sre', 'review'], ['preset-technical-writer', 'execute'],
  ]);
  assert.equal(fs.existsSync(path.dirname(missingData)), false);
  for (const role of initial.roles) {
    assert.equal(role.version, 1);
    assert.equal(role.preset, true);
    assert.equal(role.enabled, true);
    assert.equal(role.provider, 'codex');
    assert.equal(role.accountId, 'codex-cli');
    assert.deepEqual(role.permissions.commands, []);
    assert.deepEqual(role.mcpTools, []);
    assert.deepEqual(role.skillIds, []);
    assert.equal(role.permissions.write, role.kind === 'execute');
  }
  initial.roles[0].permissions.write = true;
  initial.accounts[0].name = 'untrusted';
  assert.equal(loadTeam(missingData).roles[0].permissions.write, false);
  assert.equal(loadTeam(missingData).accounts[0].name, 'Codex CLI');
  expectCode(() => fixture.compile(), 'TEAM_NOT_AUTHORIZED', 'project');
  assert.equal(fs.existsSync(fixture.filename), false);
});

function writeLegacyCatalog(fixture) {
  const document = JSON.parse(fs.readFileSync(fixture.filename, 'utf8'));
  const removedIds = new Set(document.roles.filter(role => role.preset && role.id.startsWith('preset-')).map(role => role.id));
  document.roles = document.roles.filter(role => !removedIds.has(role.id));
  document.rolePins = document.rolePins.filter(pins => !removedIds.has(pins.roleId));
  fs.writeFileSync(fixture.filename, JSON.stringify(document));
  return document;
}

test('legacy catalogs expose specialists without rewriting configuration or extending an existing grant', context => {
  const fixture = createFixture(context);
  fixture.saveGrant(makeGrant());
  const originalPolicy = fixture.compile();
  const legacy = writeLegacyCatalog(fixture);
  const before = fs.readFileSync(fixture.filename);
  const loaded = loadTeam(fixture.userDataDir);
  assert.equal(loaded.revision, legacy.revision);
  assert.deepEqual(loaded.projects, legacy.projects);
  assert.deepEqual(assertPolicyCurrent(fixture.userDataDir, originalPolicy), originalPolicy);
  const specialist = loaded.roles.find(role => role.id === 'preset-product-manager');
  assert.equal(specialist.preset, true);
  expectCode(() => fixture.compile({ roleId: specialist.id }), 'TEAM_NOT_AUTHORIZED', 'roleId');
  assert.deepEqual(fs.readFileSync(fixture.filename), before);

  fixture.saveGrant(makeGrant({ roleIds: ['planner', specialist.id] }));
  const policy = fixture.compile({ roleId: specialist.id });
  assert.deepEqual(assertPolicyCurrent(fixture.userDataDir, policy), policy);
  assert.deepEqual(policy.permissions, { read: true, write: false, commands: [] });
  assert.match(policy.instructions, /measurable acceptance criteria/);
  expectCode(() => fixture.saveEntry('roles', { ...specialist, name: 'Override' }), 'TEAM_PRESET_IMMUTABLE');
});

test('legacy custom role IDs and frozen policies take precedence over new preset IDs', context => {
  const fixture = createFixture(context);
  const original = makeRole(fixture, { permissions: { read: true, write: false, commands: [] } });
  fixture.saveEntry('roles', original);
  fixture.saveEntry('roles', { ...original, name: 'Existing specialist' });
  fixture.saveGrant(makeGrant({ roleIds: [original.id] }));
  const legacy = writeLegacyCatalog(fixture);
  const overlappingId = 'preset-product-manager';
  for (const role of [...legacy.roles, ...legacy.history.roles]) if (role.id === original.id) role.id = overlappingId;
  for (const pins of legacy.rolePins) if (pins.roleId === original.id) pins.roleId = overlappingId;
  legacy.projects[fixture.repoPath].roleIds = [overlappingId];
  fs.writeFileSync(fixture.filename, JSON.stringify(legacy));

  const matches = loadTeam(fixture.userDataDir).roles.filter(role => role.id === overlappingId);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].name, 'Existing specialist');
  assert.equal(matches[0].preset, false);
  assert.equal(matches[0].version, 2);
  const frozen = fixture.compile({ roleId: overlappingId, roleVersion: 1 });
  fixture.saveEntry('roles', { ...matches[0], name: 'Updated specialist' });
  assert.deepEqual(assertPolicyCurrent(fixture.userDataDir, frozen), frozen);
  assert.equal(fixture.compile({ roleId: overlappingId }).role.version, 3);
});

test('accounts are references only, stored accounts do not read credentials or AI settings', context => {
  const fixture = createFixture(context);
  const settingsFile = path.join(fixture.userDataDir, 'ai-settings.json');
  const credentialsFile = path.join(fixture.userDataDir, 'codex.enc');
  fs.writeFileSync(settingsFile, 'intentionally invalid settings');
  fs.writeFileSync(credentialsFile, 'fixture-only encrypted credential sentinel');
  const accounts = loadTeam(fixture.userDataDir).accounts;
  assert.deepEqual(accounts.map(account => [account.id, account.provider, account.source]), [
    ['codex-cli', 'codex', 'cli'], ['claude-cli', 'claude', 'cli'], ['codex-stored', 'codex', 'stored'], ['claude-stored', 'claude', 'stored'],
  ]);
  fixture.saveEntry('roles', makeRole(fixture, { accountId: 'codex-stored' }));
  authorizeDeveloper(fixture, { accountIds: ['codex-stored'] });
  const policy = fixture.compile({ roleId: 'custom-developer' });
  assert.deepEqual(Object.keys(policy.account).sort(), ['id', 'name', 'provider', 'source']);
  assert.equal(policy.account.id, 'codex-stored');
  assert.equal(fs.readFileSync(settingsFile, 'utf8'), 'intentionally invalid settings');
  assert.equal(fs.readFileSync(credentialsFile, 'utf8'), 'fixture-only encrypted credential sentinel');
  assert.doesNotMatch(fs.readFileSync(fixture.filename, 'utf8'), /fixture-only|encrypted credential sentinel/);
});

test('presets require new IDs and a copied role cannot inherit project authorization', context => {
  const fixture = createFixture(context);
  const preset = loadTeam(fixture.userDataDir).roles.find(role => role.id === 'developer');
  fixture.saveGrant(makeGrant({ roleIds: ['developer'], permissions: { read: true, write: true, commands: [] } }));
  expectCode(() => fixture.saveEntry('roles', { ...preset, instructions: 'Changed preset' }), 'TEAM_PRESET_IMMUTABLE');
  const before = fs.readFileSync(fixture.filename);
  const saved = fixture.saveEntry('roles', { ...preset, id: 'copied-developer', version: 80 });
  const copied = saved.roles.find(role => role.id === 'copied-developer');
  assert.equal(copied.preset, false);
  assert.equal(copied.version, 1);
  assert.deepEqual(saved.projects[fixture.repoPath].roleIds, ['developer']);
  expectCode(() => fixture.compile({ roleId: 'copied-developer' }), 'TEAM_NOT_AUTHORIZED', 'roleId');
  assert.equal(fixture.compile({ roleId: 'developer' }).permissions.write, true);
  assert.notDeepEqual(fs.readFileSync(fixture.filename), before);
});

test('writes use a CAS revision, versions are host assigned, and public data cannot modify internal history', context => {
  const fixture = createFixture(context);
  const original = { id: 'guidance', version: 200, name: 'Guidance', body: 'First version.', enabled: true };
  const saved = saveTeamEntry(fixture.userDataDir, 'skills', original, 0);
  assert.equal(saved.revision, 1);
  assert.equal(saved.skills[0].version, 1);
  assert.equal(original.version, 200);
  const before = fs.readFileSync(fixture.filename);
  expectCode(() => saveTeamEntry(fixture.userDataDir, 'skills', { ...original, body: 'Stale' }, 0), 'TEAM_CONFLICT', 'expectedRevision');
  assert.deepEqual(fs.readFileSync(fixture.filename), before);
  const updated = fixture.saveEntry('skills', { ...original, body: 'Second version.' });
  assert.equal(updated.revision, 2);
  assert.equal(updated.skills[0].version, 2);
  assert.equal(Object.hasOwn(updated, 'history'), false);
  assert.equal(Object.hasOwn(updated, 'rolePins'), false);
  expectCode(() => fixture.saveEntry('skills', { ...original, history: [] }), 'TEAM_INVALID_INPUT');
  expectCode(() => saveTeamEntry(fixture.userDataDir, 'skills', original), 'TEAM_INVALID_INPUT', 'expectedRevision');
  expectCode(() => saveTeamEntry(fixture.userDataDir, 'accounts', {}, 2), 'TEAM_INVALID_INPUT', 'kind');
  updated.skills[0].body = 'Mutation after return';
  assert.equal(loadTeam(fixture.userDataDir).skills[0].body, 'Second version.');
});

test('concurrent processes cannot overwrite a successful CAS commit', async context => {
  const fixture = createFixture(context);
  const modulePath = require.resolve('../src/team-store');
  const program = `const { saveTeamEntry } = require(process.argv[1]);
    try {
      const saved = saveTeamEntry(process.argv[2], 'skills', { id: process.argv[3], name: 'Writer', body: 'Approved', enabled: true }, 0);
      process.stdout.write(JSON.stringify({ ok: true, revision: saved.revision }));
    } catch (error) { process.stdout.write(JSON.stringify({ ok: false, code: error.code })); }`;
  const results = await Promise.all(['writer-one', 'writer-two'].map(identifier =>
    executeFile(process.execPath, ['-e', program, modulePath, fixture.userDataDir, identifier], { timeout: 10000 })
      .then(result => JSON.parse(result.stdout))));
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.ok(['TEAM_CONFLICT', 'TEAM_BUSY'].includes(results.find(result => !result.ok).code));
  const team = loadTeam(fixture.userDataDir);
  assert.equal(team.revision, 1);
  assert.equal(team.skills.length, 1);
});

test('all role permissions and exact complete commands require explicit project authorization', context => {
  const fixture = createFixture(context);
  const command = 'node --test tests/focused.test.js';
  fixture.saveEntry('roles', makeRole(fixture, { permissions: { read: true, write: true, commands: [command] } }));
  for (const [permissions, missingField] of [
    [{ read: false, write: true, commands: [command] }, 'permissions.read'],
    [{ read: true, write: false, commands: [command] }, 'permissions.write'],
    [{ read: true, write: true, commands: ['node'] }, 'permissions.commands'],
    [{ read: true, write: true, commands: ['node --test *'] }, 'permissions.commands'],
  ]) {
    authorizeDeveloper(fixture, { permissions });
    expectCode(() => fixture.compile({ roleId: 'custom-developer' }), 'TEAM_NOT_AUTHORIZED', missingField);
  }
  authorizeDeveloper(fixture, { permissions: { read: true, write: true, commands: [command, 'node --version'] } });
  assert.deepEqual(fixture.compile({ roleId: 'custom-developer' }).permissions, { read: true, write: true, commands: [command] });
});

test('role versions remain immutable and old versions compile after reload without adopting current permissions', context => {
  const fixture = createFixture(context);
  const original = makeRole(fixture, { permissions: { read: true, write: false, commands: [] } });
  fixture.saveEntry('roles', original);
  authorizeDeveloper(fixture, { permissions: { read: true, write: false, commands: [] } });
  const originalPolicy = fixture.compile({ roleId: original.id, roleVersion: 1 });
  fixture.saveEntry('roles', { ...original, instructions: 'Second instructions.', permissions: { read: true, write: true, commands: [] } });
  assert.equal(loadTeam(fixture.userDataDir).roles.find(role => role.id === original.id).version, 2);
  expectCode(() => fixture.compile({ roleId: original.id }), 'TEAM_NOT_AUTHORIZED', 'permissions.write');
  const frozen = fixture.compile({ roleId: original.id, roleVersion: 1 });
  assert.deepEqual(frozen, originalPolicy);
  assert.match(frozen.instructions, /Original role instructions/);
  assert.doesNotMatch(frozen.instructions, /Second instructions/);
  assert.deepEqual(assertPolicyCurrent(fixture.userDataDir, originalPolicy), originalPolicy);
  expectCode(() => fixture.compile({ roleId: original.id, roleVersion: 3 }), 'TEAM_REFERENCE_INVALID', 'roleVersion');
});

test('provider overrides select only an authorized matching account and explicit model overrides win', context => {
  const fixture = createFixture(context);
  fixture.saveEntry('roles', makeRole(fixture, { model: 'role-model' }));
  authorizeDeveloper(fixture, { providers: [] });
  expectCode(() => fixture.compile({ roleId: 'custom-developer' }), 'TEAM_NOT_AUTHORIZED', 'provider');
  authorizeDeveloper(fixture, { providers: ['codex', 'claude'] });
  expectCode(() => fixture.compile({ roleId: 'custom-developer', provider: 'claude' }), 'TEAM_NOT_AUTHORIZED', 'accountId');
  authorizeDeveloper(fixture, { providers: ['codex', 'claude'], accountIds: ['codex-cli', 'claude-cli'] });
  const selected = fixture.compile({ roleId: 'custom-developer', provider: 'claude', model: 'explicit-model' }, fixture.repoPath,
    { provider: 'codex', model: 'default-model' });
  assert.equal(selected.provider, 'claude');
  assert.equal(selected.account.id, 'claude-cli');
  assert.equal(selected.account.provider, selected.provider);
  assert.equal(selected.model, 'explicit-model');
  assert.equal(fixture.compile({ roleId: 'custom-developer' }).model, 'role-model');
  assert.equal(fixture.compile({ roleId: 'custom-developer', model: '' }).model, '');
  expectCode(() => fixture.saveEntry('roles', makeRole(fixture, { provider: 'claude', accountId: 'codex-cli' })), 'TEAM_INVALID_INPUT', 'role.accountId');
  expectCode(() => fixture.compile({ roleId: 'custom-developer', provider: 'unknown' }), 'TEAM_INVALID_INPUT');
});

test('empty role models use matching provider defaults without leaking another provider model', context => {
  const fixture = createFixture(context);
  fixture.saveGrant(makeGrant({ providers: ['codex', 'claude'], accountIds: ['codex-cli', 'claude-cli'] }));
  assert.equal(fixture.compile({ roleId: 'planner' }, fixture.repoPath, { provider: 'codex', model: 'configured-default' }).model, 'configured-default');
  assert.equal(fixture.compile({ roleId: 'planner', provider: 'claude' }, fixture.repoPath, { provider: 'codex', model: 'codex-only' }).model, '');
});

test('skills must be granted, enter the compiled instructions, and version changes invalidate old capability pins', context => {
  const fixture = createFixture(context);
  const skill = { id: 'guidance', name: 'Project guidance', body: 'Use the approved focused workflow.', enabled: true };
  fixture.saveEntry('skills', skill);
  const role = makeRole(fixture, { skillIds: ['guidance'], input: 'Approved input contract.', output: 'Evidence report.' });
  fixture.saveEntry('roles', role);
  authorizeDeveloper(fixture);
  expectCode(() => fixture.compile({ roleId: role.id }), 'TEAM_NOT_AUTHORIZED', 'skillIds');
  authorizeDeveloper(fixture, { skillIds: ['guidance'] });
  const policy = fixture.compile({ roleId: role.id });
  assert.equal(policy.skills[0].body, skill.body);
  for (const expected of [role.instructions, role.input, role.output, skill.body]) assert.ok(policy.instructions.includes(expected));
  fixture.saveEntry('skills', { ...skill, body: 'Explicit new skill instructions.' });
  expectCode(() => assertPolicyCurrent(fixture.userDataDir, policy), 'TEAM_CAPABILITY_CHANGED');
  authorizeDeveloper(fixture, { skillIds: ['guidance'] });
  expectCode(() => fixture.compile({ roleId: role.id, roleVersion: 1 }), 'TEAM_CAPABILITY_CHANGED');
  fixture.saveEntry('roles', role);
  const refreshed = fixture.compile({ roleId: role.id, roleVersion: 2 });
  assert.equal(refreshed.skills[0].version, 2);
  assert.match(refreshed.instructions, /Explicit new skill instructions/);
});

test('MCP requires explicit server-version/tool grants and exposes only requested tools with fixed project bindings', context => {
  const fixture = createFixture(context);
  const server = makeServer(fixture);
  fixture.saveEntry('servers', server);
  const role = makeRole(fixture, { mcpTools: ['helper:inspect'] });
  fixture.saveEntry('roles', role);
  authorizeDeveloper(fixture);
  expectCode(() => fixture.compile({ roleId: role.id }), 'TEAM_NOT_AUTHORIZED', 'mcpTools');
  authorizeDeveloper(fixture, { mcpTools: ['helper:inspect', 'helper:update'] });
  const policy = fixture.compile({ roleId: role.id });
  assert.equal(policy.servers.length, 1);
  assert.equal(policy.servers[0].version, 1);
  assert.deepEqual(policy.servers[0].tools.map(tool => tool.name), ['inspect']);
  assert.deepEqual(policy.servers[0].tools[0].bindings, { project: fixture.repoPath });
  assert.deepEqual(assertPolicyCurrent(fixture.userDataDir, policy), policy);
  const changed = structuredClone(server);
  changed.tools[0].description = 'Same name with a changed definition';
  fixture.saveEntry('servers', changed);
  expectCode(() => assertPolicyCurrent(fixture.userDataDir, policy), 'TEAM_CAPABILITY_CHANGED');
  authorizeDeveloper(fixture, { mcpTools: ['helper:inspect'] });
  expectCode(() => fixture.compile({ roleId: role.id, roleVersion: 1 }), 'TEAM_CAPABILITY_CHANGED');
  fixture.saveEntry('roles', role);
  assert.equal(fixture.compile({ roleId: role.id }).servers[0].version, 2);
});

test('cross-project grants and unscoped or mismatched MCP project bindings are rejected', context => {
  const fixture = createFixture(context);
  fixture.saveEntry('servers', makeServer(fixture));
  const role = makeRole(fixture, { mcpTools: ['helper:inspect'] });
  fixture.saveEntry('roles', role);
  const grant = makeGrant({ roleIds: [role.id], mcpTools: ['helper:inspect'], permissions: { read: true, write: true, commands: [] } });
  fixture.saveGrant(grant);
  expectCode(() => fixture.compile({ roleId: role.id }, fixture.otherRepoPath), 'TEAM_NOT_AUTHORIZED', 'project');
  fixture.saveGrant(grant, fixture.otherRepoPath);
  expectCode(() => fixture.compile({ roleId: role.id }, fixture.otherRepoPath), 'TEAM_PROJECT_SCOPE_MISMATCH');
  const policy = fixture.compile({ roleId: role.id });
  policy.repoPath = fixture.otherRepoPath;
  expectCode(() => assertPolicyCurrent(fixture.userDataDir, policy), 'TEAM_PROJECT_SCOPE_MISMATCH');
  const unscoped = makeServer(fixture);
  unscoped.tools[0].bindings = {};
  fixture.saveEntry('servers', unscoped);
  fixture.saveEntry('roles', role);
  fixture.saveGrant(grant);
  expectCode(() => fixture.compile({ roleId: role.id }), 'TEAM_PROJECT_SCOPE_MISMATCH');
});

test('read-only roles never gain write, shell, or MCP from a broad grant or a readOnly server annotation', context => {
  const fixture = createFixture(context);
  fixture.saveEntry('servers', makeServer(fixture));
  const readOnly = makeRole(fixture, { id: 'read-only', kind: 'review', permissions: { read: true, write: false, commands: [] } });
  expectCode(() => fixture.saveEntry('roles', { ...readOnly, permissions: { read: true, write: true, commands: [] } }), 'TEAM_INVALID_INPUT');
  expectCode(() => fixture.saveEntry('roles', { ...readOnly, permissions: { read: true, write: false, commands: ['node --version'] } }), 'TEAM_INVALID_INPUT');
  fixture.saveEntry('roles', readOnly);
  fixture.saveGrant(makeGrant({ roleIds: [readOnly.id], mcpTools: ['helper:inspect'], permissions: { read: true, write: true, commands: ['node --version'] } }));
  const policy = fixture.compile({ roleId: readOnly.id });
  assert.deepEqual(policy.permissions, readOnly.permissions);
  assert.deepEqual(policy.servers, []);
  fixture.saveEntry('roles', { ...readOnly, mcpTools: ['helper:inspect'] });
  expectCode(() => fixture.compile({ roleId: readOnly.id }), 'TEAM_READ_ONLY_MCP_UNSUPPORTED');
});

test('grant revisions, account revocation, disabling roles, and forged snapshots prevent stale dispatch', context => {
  const fixture = createFixture(context);
  const role = makeRole(fixture);
  fixture.saveEntry('roles', role);
  authorizeDeveloper(fixture);
  const first = fixture.compile({ roleId: role.id });
  authorizeDeveloper(fixture);
  expectCode(() => assertPolicyCurrent(fixture.userDataDir, first), 'TEAM_POLICY_STALE');
  const current = fixture.compile({ roleId: role.id });
  for (const mutate of [
    policy => { policy.permissions.commands = ['unapproved command']; },
    policy => { policy.instructions += '\nUnapproved instruction'; },
    policy => { policy.account.id = 'codex-stored'; },
    policy => { policy.role.instructions = 'Forged immutable role'; },
  ]) {
    const forged = structuredClone(current);
    mutate(forged);
    expectCode(() => assertPolicyCurrent(fixture.userDataDir, forged), 'TEAM_POLICY_STALE');
  }
  authorizeDeveloper(fixture, { accountIds: [] });
  expectCode(() => assertPolicyCurrent(fixture.userDataDir, current), 'TEAM_NOT_AUTHORIZED', 'accountId');
  authorizeDeveloper(fixture);
  const beforeDisable = fixture.compile({ roleId: role.id });
  fixture.saveEntry('roles', { ...role, enabled: false });
  expectCode(() => assertPolicyCurrent(fixture.userDataDir, beforeDisable), 'TEAM_DISABLED');
  fixture.saveGrant(makeGrant({ roleIds: [] }));
  expectCode(() => fixture.compile({ roleId: role.id, roleVersion: 1 }), 'TEAM_NOT_AUTHORIZED', 'roleId');
});

test('unrelated catalog edits preserve a policy while disabling a referenced skill or server revokes it', context => {
  const fixture = createFixture(context);
  const skill = { id: 'guidance', name: 'Guidance', body: 'Approved', enabled: true };
  fixture.saveEntry('skills', skill);
  fixture.saveEntry('servers', makeServer(fixture));
  const role = makeRole(fixture, { skillIds: ['guidance'], mcpTools: ['helper:inspect'] });
  fixture.saveEntry('roles', role);
  authorizeDeveloper(fixture, { skillIds: ['guidance'], mcpTools: ['helper:inspect'] });
  const policy = fixture.compile({ roleId: role.id });
  fixture.saveEntry('skills', { ...skill, id: 'unrelated' });
  assert.deepEqual(assertPolicyCurrent(fixture.userDataDir, policy), policy);
  fixture.saveEntry('skills', { ...skill, enabled: false });
  expectCode(() => assertPolicyCurrent(fixture.userDataDir, policy), 'TEAM_DISABLED', 'skillIds');
  fixture.saveEntry('skills', skill);
  fixture.saveEntry('roles', role);
  authorizeDeveloper(fixture, { skillIds: ['guidance'], mcpTools: ['helper:inspect'] });
  const refreshed = fixture.compile({ roleId: role.id });
  fixture.saveEntry('servers', makeServer(fixture, { enabled: false }));
  expectCode(() => assertPolicyCurrent(fixture.userDataDir, refreshed), 'TEAM_DISABLED', 'mcpTools');
});

test('grant writes realpath absolute directories without reading source or leaking authorization to another project', context => {
  const fixture = createFixture(context);
  const alias = path.join(fixture.root, 'repo-alias');
  fs.symlinkSync(fixture.repoPath, alias, 'dir');
  fs.writeFileSync(path.join(fixture.repoPath, 'unread-source'), 'fixture-source-sentinel', { mode: 0o000 });
  const team = fixture.saveGrant(makeGrant(), alias);
  assert.deepEqual(Object.keys(team.projects), [fixture.repoPath]);
  assert.equal(fixture.compile({ roleId: 'planner' }, alias).repoPath, fixture.repoPath);
  assert.equal(fixture.saveGrant(makeGrant(), `${alias}/`).projects[fixture.repoPath].version, 2);
  expectCode(() => fixture.compile({ roleId: 'planner' }, fixture.otherRepoPath), 'TEAM_NOT_AUTHORIZED');
  for (const invalid of ['relative/project', path.join(fixture.root, 'missing'), path.join(fixture.repoPath, 'unread-source')]) {
    assert.throws(() => fixture.saveGrant(makeGrant(), invalid));
  }
  assert.deepEqual(Object.keys(loadTeam(fixture.userDataDir).projects), [fixture.repoPath]);
  assert.doesNotMatch(fs.readFileSync(fixture.filename, 'utf8'), /fixture-source-sentinel/);
});

test('strict schemas reject unknown, secret, fee, invalid version, prototype, and non-JSON fields without overwriting', context => {
  const fixture = createFixture(context);
  fixture.saveEntry('skills', { id: 'guidance', name: 'Guidance', body: 'Approved', enabled: true });
  const before = fs.readFileSync(fixture.filename);
  const role = makeRole(fixture);
  const invalidRoles = [
    { ...role, history: [] }, { ...role, rolePins: {} }, { ...role, apiKey: 'fixture-secret' }, { ...role, budget: 1 },
    { ...role, costUsd: 1 }, { ...role, version: 0 }, { ...role, version: 1.5 }, { ...role, enabled: 'true' },
    { ...role, permissions: { ...role.permissions, unlimited: true } },
    { ...role, skillIds: ['guidance', 'guidance'] }, { ...role, skillIds: ['missing'] },
    { ...role, mcpTools: ['missing:tool'] }, { ...role, model: '--unsafe-option' }, { ...role, model: 'bad\nmodel' },
    { ...role, instructions: undefined }, { ...role, permissions: { read: true, write: true, commands: ['node\necho unsafe'] } },
    JSON.parse(`{"__proto__":{},${JSON.stringify(role).slice(1)}`),
  ];
  for (const invalid of invalidRoles) assert.throws(() => fixture.saveEntry('roles', invalid));
  const accessorRole = { ...role };
  Object.defineProperty(accessorRole, 'instructions', { enumerable: true, get() { assert.fail('Accessor must not execute'); } });
  expectCode(() => fixture.saveEntry('roles', accessorRole), 'TEAM_INVALID_INPUT');
  for (const invalid of [
    { ...makeGrant(), token: 'fixture-secret' }, { ...makeGrant(), version: -1 },
    { ...makeGrant(), accountIds: ['arbitrary-account'] }, { ...makeGrant(), roleIds: ['missing'] },
  ]) assert.throws(() => fixture.saveGrant(invalid));
  assert.deepEqual(fs.readFileSync(fixture.filename), before);
  assert.doesNotMatch(before.toString('utf8'), /fixture-secret|costUsd|"budget"/);
});

test('MCP schema accepts only HTTPS/loopback JSON-RPC and rejects credential or sensitive bindings', context => {
  const fixture = createFixture(context);
  for (const url of ['https://tools.example.test/rpc', 'http://127.0.0.1:40999/rpc', 'http://localhost:40999/rpc', 'http://[::1]:40999/rpc']) {
    fixture.saveEntry('servers', makeServer(fixture, { url }));
  }
  const before = fs.readFileSync(fixture.filename);
  for (const url of ['http://tools.example.test/rpc', 'file:///tmp/mcp', 'stdio://tool',
    'https://user:fixture-secret@tools.example.test/rpc', 'https://tools.example.test/rpc?token=fixture-secret',
    'https://tools.example.test/rpc#fixture-secret']) {
    expectCode(() => fixture.saveEntry('servers', makeServer(fixture, { url })), 'TEAM_INVALID_INPUT');
  }
  for (const invalidTool of [
    { ...makeServer(fixture).tools[0], bindings: { project: fixture.repoPath, secret: 'fixture-secret' } },
    { ...makeServer(fixture).tools[0], inputSchema: { type: 'object', properties: { token: { type: 'string' } } } },
    { ...makeServer(fixture).tools[0], bindings: { project: fixture.repoPath, nested: { budget: 123 } } },
    { ...makeServer(fixture).tools[0], readOnly: 'true' },
    { ...makeServer(fixture).tools[0], bindings: { project: fixture.repoPath, query: NaN } },
    { ...makeServer(fixture).tools[0], inputSchema: { type: 'object', properties: [] } },
    { ...makeServer(fixture).tools[0], inputSchema: { type: 'object', required: 'project' } },
    { ...makeServer(fixture).tools[0], inputSchema: { type: 'object', additionalProperties: 'true' } },
  ]) expectCode(() => fixture.saveEntry('servers', makeServer(fixture, { tools: [invalidTool] })), 'TEAM_INVALID_INPUT');
  assert.deepEqual(fs.readFileSync(fixture.filename), before);
});

test('private atomic storage rejects symlinks and hardlinks, including linked parent directories and lock paths', context => {
  const fixture = createFixture(context);
  const outside = path.join(fixture.root, 'outside.json');
  fs.writeFileSync(outside, 'outside fixture remains unchanged', { mode: 0o600 });
  fs.symlinkSync(outside, fixture.filename);
  expectCode(() => loadTeam(fixture.userDataDir), 'TEAM_UNSAFE_PATH');
  expectCode(() => fixture.saveGrant(makeGrant()), 'TEAM_UNSAFE_PATH');
  fs.unlinkSync(fixture.filename);
  fs.linkSync(outside, fixture.filename);
  expectCode(() => loadTeam(fixture.userDataDir), 'TEAM_UNSAFE_PATH');
  fs.unlinkSync(fixture.filename);
  const linkedData = path.join(fixture.root, 'linked-data');
  fs.symlinkSync(fixture.userDataDir, linkedData, 'dir');
  expectCode(() => loadTeam(linkedData), 'TEAM_UNSAFE_PATH');
  expectCode(() => loadTeam(path.join(linkedData, 'nested')), 'TEAM_UNSAFE_PATH');
  const lockfile = `${fixture.filename}.lock`;
  fs.symlinkSync(outside, lockfile);
  expectCode(() => fixture.saveGrant(makeGrant()), 'TEAM_UNSAFE_PATH');
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside fixture remains unchanged');
  fs.unlinkSync(lockfile);
  fixture.saveGrant(makeGrant());
  assert.equal(fs.statSync(fixture.filename).mode & 0o777, 0o600);
  fs.chmodSync(fixture.filename, 0o644);
  expectCode(() => loadTeam(fixture.userDataDir), 'TEAM_UNSAFE_PATH');
});

test('corrupt, invalid UTF-8, and future-schema stores are never replaced with defaults', context => {
  const fixture = createFixture(context);
  fixture.saveGrant(makeGrant());
  const approved = JSON.parse(fs.readFileSync(fixture.filename, 'utf8'));
  const future = { ...approved, version: 2 };
  const injectedHistory = structuredClone(approved);
  injectedHistory.rolePins[0].servers.helper = 1;
  for (const bytes of [Buffer.from('{broken'), Buffer.from([0xff, 0xfe, 0x7b]), Buffer.from(JSON.stringify(future)),
    Buffer.from(JSON.stringify({ ...approved, cost: 123 })), Buffer.from(JSON.stringify(injectedHistory))]) {
    fs.writeFileSync(fixture.filename, bytes, { mode: 0o600 });
    expectCode(() => loadTeam(fixture.userDataDir), 'TEAM_CORRUPT_STORE');
    expectCode(() => saveProjectGrant(fixture.userDataDir, fixture.repoPath, makeGrant(), 1), 'TEAM_CORRUPT_STORE');
    assert.deepEqual(fs.readFileSync(fixture.filename), bytes);
  }
});

test('rename failures leave the previous file byte-for-byte intact and clean private temporary files and locks', context => {
  const fixture = createFixture(context);
  fixture.saveGrant(makeGrant());
  const before = fs.readFileSync(fixture.filename);
  const originalRename = fs.renameSync;
  fs.renameSync = (source, destination) => {
    assert.equal(destination, fixture.filename);
    assert.equal(fs.statSync(source).mode & 0o777, 0o600);
    throw Object.assign(new Error('Injected atomic rename failure'), { code: 'EIO' });
  };
  try {
    assert.throws(() => fixture.saveEntry('skills', { id: 'uncommitted', name: 'Uncommitted', body: 'Not committed', enabled: true }), { code: 'EIO' });
  } finally { fs.renameSync = originalRename; }
  assert.deepEqual(fs.readFileSync(fixture.filename), before);
  assert.deepEqual(fs.readdirSync(fixture.userDataDir), ['ai-team.json']);
  assert.equal(loadTeam(fixture.userDataDir).revision, 1);
});

test('file sync failures before initial rename create no primary store and leave no partial authorization', context => {
  const fixture = createFixture(context);
  const originalSync = fs.fsyncSync;
  fs.fsyncSync = () => { throw Object.assign(new Error('Injected disk sync failure'), { code: 'ENOSPC' }); };
  try { assert.throws(() => fixture.saveGrant(makeGrant()), { code: 'ENOSPC' }); }
  finally { fs.fsyncSync = originalSync; }
  assert.equal(fs.existsSync(fixture.filename), false);
  assert.deepEqual(fs.readdirSync(fixture.userDataDir), []);
  expectCode(() => fixture.compile(), 'TEAM_NOT_AUTHORIZED');
});

test('an out-of-band write detected before rename is not overwritten even when it bypasses the lock', context => {
  const fixture = createFixture(context);
  fixture.saveGrant(makeGrant());
  const competing = JSON.parse(fs.readFileSync(fixture.filename, 'utf8'));
  competing.revision += 1;
  const competingBytes = Buffer.from(JSON.stringify(competing));
  const originalSync = fs.fsyncSync;
  let injected = false;
  fs.fsyncSync = descriptor => {
    if (!injected) {
      injected = true;
      fs.writeFileSync(fixture.filename, competingBytes);
    }
    return originalSync(descriptor);
  };
  try {
    expectCode(() => saveTeamEntry(fixture.userDataDir, 'skills', { id: 'loser', name: 'Loser', body: 'Not committed', enabled: true }, 1), 'TEAM_CONFLICT');
  } finally { fs.fsyncSync = originalSync; }
  assert.deepEqual(fs.readFileSync(fixture.filename), competingBytes);
  assert.deepEqual(fs.readdirSync(fixture.userDataDir), ['ai-team.json']);
  assert.equal(loadTeam(fixture.userDataDir).skills.length, 0);
});

test('a destination symlink introduced during directory sync is rejected without modifying its target', context => {
  const fixture = createFixture(context);
  fixture.saveGrant(makeGrant());
  const outside = path.join(fixture.root, 'outside.json');
  fs.writeFileSync(outside, 'outside fixture', { mode: 0o600 });
  const originalSync = fs.fsyncSync;
  let syncCount = 0;
  fs.fsyncSync = descriptor => {
    syncCount += 1;
    if (syncCount === 2) {
      fs.unlinkSync(fixture.filename);
      fs.symlinkSync(outside, fixture.filename);
    }
    return originalSync(descriptor);
  };
  try {
    expectCode(() => saveTeamEntry(fixture.userDataDir, 'skills', { id: 'uncommitted', name: 'Uncommitted', body: 'Not committed', enabled: true }, 1),
      'TEAM_UNSAFE_PATH');
  } finally { fs.fsyncSync = originalSync; }
  assert.equal(fs.lstatSync(fixture.filename).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside fixture');
  assert.deepEqual(fs.readdirSync(fixture.userDataDir), ['ai-team.json']);
});

test('all declared project scope selectors must be fixed, not just the first matching binding', context => {
  const fixture = createFixture(context);
  const server = makeServer(fixture);
  server.tools[0].inputSchema.properties.cwd = { type: 'string' };
  fixture.saveEntry('servers', server);
  fixture.saveEntry('roles', makeRole(fixture, { mcpTools: ['helper:inspect'] }));
  authorizeDeveloper(fixture, { mcpTools: ['helper:inspect'] });
  expectCode(() => fixture.compile({ roleId: 'custom-developer' }), 'TEAM_PROJECT_SCOPE_MISMATCH');
});

test('an explicit local project mapping keeps a real remote project ID fixed without sending a fake filesystem ID', context => {
  const fixture = createFixture(context);
  const server = makeServer(fixture);
  server.tools = [{ name: 'inspect', description: 'Remote project evidence', readOnly: false,
    projectRepoPath: fixture.repoPath, bindings: { projectId: 1234 }, inputSchema: {
      type: 'object', properties: { projectId: { type: 'integer' }, query: { type: 'string' } },
      required: ['projectId'], additionalProperties: false,
    } }];
  fixture.saveEntry('servers', server);
  fixture.saveEntry('roles', makeRole(fixture, { mcpTools: ['helper:inspect'] }));
  authorizeDeveloper(fixture, { mcpTools: ['helper:inspect'] });
  const policy = fixture.compile({ roleId: 'custom-developer' });
  assert.deepEqual(policy.servers[0].tools[0].bindings, { projectId: 1234 });
  fixture.saveGrant(makeGrant({ roleIds: ['custom-developer'], mcpTools: ['helper:inspect'],
    permissions: { read: true, write: true, commands: [] } }), fixture.otherRepoPath);
  expectCode(() => fixture.compile({ roleId: 'custom-developer' }, fixture.otherRepoPath), 'TEAM_PROJECT_SCOPE_MISMATCH');
});

test('private locks are not stolen, and swapping the active lock cancels the pending commit', context => {
  const fixture = createFixture(context);
  fixture.saveGrant(makeGrant());
  const before = fs.readFileSync(fixture.filename);
  const lockfile = `${fixture.filename}.lock`;
  fs.writeFileSync(lockfile, 'other host operation', { mode: 0o600 });
  expectCode(() => saveProjectGrant(fixture.userDataDir, fixture.repoPath, makeGrant(), 1), 'TEAM_BUSY');
  assert.equal(fs.readFileSync(lockfile, 'utf8'), 'other host operation');
  fs.unlinkSync(lockfile);
  const displacedLock = path.join(fixture.root, 'displaced-lock');
  const originalSync = fs.fsyncSync;
  let syncCount = 0;
  fs.fsyncSync = descriptor => {
    syncCount += 1;
    if (syncCount === 2) {
      fs.renameSync(lockfile, displacedLock);
      fs.writeFileSync(lockfile, 'replacement host lock', { mode: 0o600 });
    }
    return originalSync(descriptor);
  };
  try {
    expectCode(() => saveProjectGrant(fixture.userDataDir, fixture.repoPath, makeGrant(), 1), 'TEAM_CONFLICT');
  } finally { fs.fsyncSync = originalSync; }
  assert.deepEqual(fs.readFileSync(fixture.filename), before);
  assert.equal(fs.readFileSync(lockfile, 'utf8'), 'replacement host lock');
  assert.deepEqual(fs.readdirSync(fixture.userDataDir).sort(), ['ai-team.json', 'ai-team.json.lock']);
});

test('post-rename sync failures report a committed but uncertain outcome so callers reload rather than retry blindly', context => {
  const fixture = createFixture(context);
  fixture.saveGrant(makeGrant());
  const originalSync = fs.fsyncSync;
  let syncCount = 0;
  fs.fsyncSync = descriptor => {
    syncCount += 1;
    if (syncCount === 3) throw Object.assign(new Error('Injected directory sync failure'), { code: 'EIO' });
    return originalSync(descriptor);
  };
  try {
    assert.throws(() => saveProjectGrant(fixture.userDataDir, fixture.repoPath, makeGrant(), 1), error => {
      assert.equal(error.code, 'TEAM_DURABILITY_UNCERTAIN');
      assert.equal(error.committed, true);
      assert.equal(error.currentRevision, 2);
      return true;
    });
  } finally { fs.fsyncSync = originalSync; }
  assert.equal(loadTeam(fixture.userDataDir).revision, 2);
  assert.equal(loadTeam(fixture.userDataDir).projects[fixture.repoPath].version, 2);
  expectCode(() => saveProjectGrant(fixture.userDataDir, fixture.repoPath, makeGrant(), 1), 'TEAM_CONFLICT');
  assert.deepEqual(fs.readdirSync(fixture.userDataDir), ['ai-team.json']);
});
