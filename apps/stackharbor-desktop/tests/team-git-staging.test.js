'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { buildStagedGitInvocation, prepareStaging, copyMetadataTree, captureMetadataSnapshot,
  validateStagedResult, validateLooseObjects, validateIndex, publishStagedResult, inspectExternalIndex,
  parseConfiguration, unsupportedConfigurations } = require('../src/team-git-staging');
const { decodeRequest, mapPathQueryOutput, runRequest, runSandboxedChild } = require('../src/team-git-runner');

// These are host-only filesystem fixtures. No Git command, real model, or user repository is used.
function writeFixtureFile(filename, contents, mode = 0o600) {
  fileSystem.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  fileSystem.writeFileSync(filename, contents, { mode });
}

function makeObject(directory, type, contents, hashAlgorithm = 'sha1') {
  const body = Buffer.isBuffer(contents) ? contents : Buffer.from(contents);
  const encoded = Buffer.concat([Buffer.from(`${type} ${body.length}\0`), body]);
  const objectId = crypto.createHash(hashAlgorithm).update(encoded).digest('hex');
  const filename = path.join(directory, objectId.slice(0, 2), objectId.slice(2));
  writeFixtureFile(filename, zlib.deflateSync(encoded));
  return { objectId, filename, encoded };
}

function makeIndex(filename = 'source.txt', hashAlgorithm = 'sha1') {
  const hashBytes = hashAlgorithm === 'sha256' ? 32 : 20;
  const entries = [];
  if (filename !== null) {
    const name = Buffer.from(filename);
    const entry = Buffer.alloc(Math.ceil((42 + hashBytes + name.length + 1) / 8) * 8);
    entry.writeUInt32BE(0o100644, 24);
    entry.fill(1, 40, 40 + hashBytes);
    entry.writeUInt16BE(Math.min(name.length, 0xfff), 40 + hashBytes);
    name.copy(entry, 42 + hashBytes);
    entries.push(entry);
  }
  const header = Buffer.alloc(12);
  header.write('DIRC');
  header.writeUInt32BE(2, 4);
  header.writeUInt32BE(entries.length, 8);
  const body = Buffer.concat([header, ...entries]);
  return Buffer.concat([body, crypto.createHash(hashAlgorithm).update(body).digest()]);
}

function makeFixture(context, options = {}) {
  const root = fileSystem.realpathSync(fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'team-git-unit-')));
  context.after(() => fileSystem.rmSync(root, { recursive: true, force: true }));
  const repositoryPath = path.join(root, 'repository');
  const commonDirectory = path.join(repositoryPath, '.git');
  const temporaryRoot = path.join(root, 'team-git');
  fileSystem.mkdirSync(path.join(commonDirectory, 'objects', 'info'), { recursive: true, mode: 0o700 });
  fileSystem.mkdirSync(path.join(commonDirectory, 'branches'), { mode: 0o700 });
  fileSystem.mkdirSync(temporaryRoot, { mode: 0o700 });
  const base = makeObject(path.join(commonDirectory, 'objects'), 'commit', 'tree 0000000000000000000000000000000000000000\n\nfixture\n');
  writeFixtureFile(path.join(commonDirectory, 'HEAD'), 'ref: refs/heads/main\n');
  writeFixtureFile(path.join(commonDirectory, 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n');
  writeFixtureFile(path.join(commonDirectory, 'refs', 'heads', 'main'), `${base.objectId}\n`);
  writeFixtureFile(path.join(commonDirectory, 'index'), makeIndex());
  writeFixtureFile(path.join(commonDirectory, 'info', 'exclude'), '# preserved\n');
  writeFixtureFile(path.join(commonDirectory, 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', 0o700);
  const slug = `task-${crypto.randomUUID()}`;
  const branchName = `nightshift/${slug}`;
  const worktreePath = path.join(root, 'worktrees', slug);
  const metadataDirectory = path.join(commonDirectory, 'worktrees', slug);
  fileSystem.mkdirSync(path.dirname(worktreePath), { mode: 0o700 });
  const repository = { commonDirectory, metadataDirectory: commonDirectory, managed: false };
  const target = { ...repository, worktreePath, metadataDirectory, branchName };
  if (!options.createWorktree) {
    fileSystem.mkdirSync(worktreePath, { mode: 0o700 });
    writeFixtureFile(path.join(worktreePath, '.git'), `gitdir: ${metadataDirectory}\n`);
    writeFixtureFile(path.join(metadataDirectory, 'HEAD'), `ref: refs/heads/${branchName}\n`);
    writeFixtureFile(path.join(metadataDirectory, 'commondir'), '../..\n');
    writeFixtureFile(path.join(metadataDirectory, 'gitdir'), `${path.join(worktreePath, '.git')}\n`);
    writeFixtureFile(path.join(metadataDirectory, 'index'), makeIndex());
    writeFixtureFile(path.join(commonDirectory, 'refs', 'heads', branchName), `${base.objectId}\n`);
    Object.assign(repository, target, { managed: true });
    Object.assign(target, { managed: true });
  }
  const readOnly = options.readOnly || false;
  const args = options.createWorktree ? ['worktree', 'add', '-b', branchName, worktreePath, base.objectId]
    : options.args || (readOnly ? ['status', '--porcelain'] : ['add', '-A', '--', '.']);
  const operation = { readOnly, ...(options.createWorktree ? { createWorktree: true, worktreePath, branchName } : {}) };
  const request = { version: 1, directory: options.createWorktree ? repositoryPath : worktreePath,
    args, operation, repository, target, environment: { PATH: process.env.PATH || '', TMPDIR: temporaryRoot } };
  const prepare = extra => prepareStaging(request, { configurationFiles: [], ...extra });
  return { root, request, prepare, base, repositoryPath, commonDirectory, temporaryRoot, worktreePath, metadataDirectory, branchName, slug };
}

function simulateWorktreeCreation(fixture, stage) {
  const metadata = path.join(stage.commonDirectory, 'worktrees', fixture.slug);
  writeFixtureFile(path.join(metadata, 'HEAD'), `ref: refs/heads/${fixture.branchName}\n`);
  writeFixtureFile(path.join(metadata, 'commondir'), '../..\n');
  writeFixtureFile(path.join(metadata, 'gitdir'), `${path.join(fixture.worktreePath, '.git')}\n`);
  writeFixtureFile(path.join(metadata, 'index'), makeIndex());
  writeFixtureFile(path.join(stage.commonDirectory, 'refs', 'heads', fixture.branchName), `${fixture.base.objectId}\n`);
  writeFixtureFile(path.join(fixture.worktreePath, '.git'), `gitdir: ${metadata}\n`);
}

test('the exported builder serializes validated staging and preserves late-index-compatible environment', context => {
  const fixture = makeFixture(context);
  const invocation = buildStagedGitInvocation(fixture.request);
  assert.equal(invocation.command, process.execPath);
  assert.equal(path.basename(invocation.args[0]), 'team-git-runner.js');
  assert.equal(invocation.env.ELECTRON_RUN_AS_NODE, '1');
  assert.deepEqual(decodeRequest(invocation.args[1]), fixture.request);
  assert.throws(() => buildStagedGitInvocation({ ...fixture.request, args: ['-c', 'core.hooksPath=/dev/null', 'commit'] }), /Unsupported/);
  assert.throws(() => decodeRequest(`${invocation.args[1]}\n`), /Invalid/);
});

test('metadata copying never copies objects and retains real hook bytes and executable mode', context => {
  const fixture = makeFixture(context);
  const stage = fixture.prepare();
  assert.deepEqual(fileSystem.readdirSync(stage.objectsDirectory), []);
  assert.equal(fileSystem.readFileSync(path.join(stage.hookDirectory, 'pre-commit'), 'utf8'), '#!/bin/sh\nexit 0\n');
  if (process.platform !== 'win32') assert.ok(fileSystem.statSync(path.join(stage.hookDirectory, 'pre-commit')).mode & 0o100);
  assert.equal(stage.environment.GIT_DIR, stage.metadataDirectory);
  assert.equal(stage.environment.GIT_COMMON_DIR, stage.commonDirectory);
  assert.equal(stage.environment.GIT_WORK_TREE, fixture.worktreePath);
  assert.equal(stage.environment.GIT_OBJECT_DIRECTORY, stage.objectsDirectory);
  assert.equal(JSON.parse(stage.environment.GIT_ALTERNATE_OBJECT_DIRECTORIES), path.join(fixture.commonDirectory, 'objects'));
  assert.equal(stage.environment.GIT_CONFIG_KEY_0, 'extensions.worktreeConfig');
  assert.equal(stage.environment.GIT_CONFIG_VALUE_0, 'false');
  assert.equal(stage.environment.GIT_INDEX_FILE, undefined);
});

for (const aliasType of ['symbolic', 'hard']) {
  test(`metadata copying rejects ${aliasType} links even for otherwise uninteresting hooks`, context => {
    const fixture = makeFixture(context);
    const alias = path.join(fixture.commonDirectory, 'hooks', 'untracked-hook');
    const source = path.join(fixture.commonDirectory, 'config');
    if (aliasType === 'hard') fileSystem.linkSync(source, alias);
    else fileSystem.symlinkSync(source, alias);
    assert.throws(() => fixture.prepare(), /linked|Unsafe/);
  });
}

test('copying enforces file, entry and aggregate byte limits', context => {
  const fixture = makeFixture(context);
  const destination = path.join(fixture.root, 'empty-copy');
  fileSystem.mkdirSync(destination, { mode: 0o700 });
  assert.throws(() => copyMetadataTree(fixture.commonDirectory, destination, { maximumFiles: 1 }), /entry limit/);
  assert.throws(() => captureMetadataSnapshot(fixture.commonDirectory, { maximumFileBytes: 2 }), /oversized/);
  assert.throws(() => captureMetadataSnapshot(fixture.commonDirectory, { maximumTotalBytes: 3 }), /total byte limit/);
});

test('configured external hooks are copied without disabling hooks; includes and relative hook paths fail closed', context => {
  const fixture = makeFixture(context);
  const hooks = path.join(fixture.root, 'user-hooks');
  writeFixtureFile(path.join(hooks, 'pre-commit'), '#!/bin/sh\nexit 7\n', 0o700);
  const globalConfig = path.join(fixture.root, 'global-config');
  writeFixtureFile(globalConfig, `[core]\n hooksPath = "${hooks.replace(/\\/g, '\\\\')}"\n`);
  const stage = fixture.prepare({ configurationFiles: [globalConfig] });
  assert.equal(fileSystem.readFileSync(path.join(stage.hookDirectory, 'pre-commit'), 'utf8'), '#!/bin/sh\nexit 7\n');
  assert.equal(stage.environment.GIT_CONFIG_NOSYSTEM, '1');
  assert.throws(() => parseConfiguration(Buffer.from('[includeIf "gitdir:foo"]\n path = other\n')), /includes/);
  writeFixtureFile(globalConfig, '[core]\n hooksPath = relative-hooks\n');
  assert.throws(() => fixture.prepare({ configurationFiles: [globalConfig] }), /absolute directory/);
  assert.ok(unsupportedConfigurations.length > 3);
});

test('loose objects require safe names, a complete bounded zlib stream, header and matching content hash', context => {
  const fixture = makeFixture(context);
  const directory = path.join(fixture.root, 'new-objects');
  fileSystem.mkdirSync(directory, { mode: 0o700 });
  const valid = makeObject(directory, 'blob', 'new content\n');
  assert.equal(validateLooseObjects(directory)[0].objectId, valid.objectId);
  fileSystem.appendFileSync(valid.filename, Buffer.from('trailing bytes'));
  assert.throws(() => validateLooseObjects(directory), /zlib/);
  fileSystem.writeFileSync(valid.filename, zlib.deflateSync(Buffer.from('blob 1\0different')));
  assert.throws(() => validateLooseObjects(directory), /header or size/);
  fileSystem.writeFileSync(valid.filename, zlib.deflateSync(Buffer.from('blob 5\0other')));
  assert.throws(() => validateLooseObjects(directory), /content hash/);
  fileSystem.rmSync(path.dirname(valid.filename), { recursive: true });
  fileSystem.mkdirSync(path.join(directory, 'pack'));
  assert.throws(() => validateLooseObjects(directory), /Only new loose/);
});

test('SHA-256 repository object and index checks use the repository format', context => {
  const fixture = makeFixture(context);
  const directory = path.join(fixture.root, 'sha256-objects');
  fileSystem.mkdirSync(directory, { mode: 0o700 });
  const object = makeObject(directory, 'blob', 'sha256 fixture', 'sha256');
  assert.equal(validateLooseObjects(directory, 'sha256')[0].objectId, object.objectId);
  assert.equal(validateIndex(makeIndex('file.txt', 'sha256'), 'sha256').entries, 1);
});

test('index validation rejects traversal, metadata paths, unsupported versions and checksum damage', () => {
  assert.equal(validateIndex(makeIndex()).entries, 1);
  assert.equal(validateIndex(makeIndex(null)).entries, 0);
  for (const filename of ['../outside', '/absolute', '.git/config', 'folder/.GIT/config', 'folder\\outside', 'nul.txt']) {
    assert.throws(() => validateIndex(makeIndex(filename)), /entry name|metadata/);
  }
  const damaged = makeIndex();
  damaged[15] ^= 1;
  assert.throws(() => validateIndex(damaged), /checksum/);
  const versionFour = makeIndex();
  versionFour.writeUInt32BE(4, 4);
  assert.throws(() => validateIndex(versionFour), /header/);
});

test('only the selected task ref and explicit per-worktree metadata can change', context => {
  const fixture = makeFixture(context, { args: ['commit', '-m', 'fixture'] });
  const stage = fixture.prepare();
  writeFixtureFile(path.join(stage.commonDirectory, 'refs', 'heads', 'main'), `${'a'.repeat(40)}\n`);
  assert.throws(() => validateStagedResult(stage), /outside the task allowlist/);
  writeFixtureFile(path.join(stage.commonDirectory, 'refs', 'heads', 'main'), `${fixture.base.objectId}\n`);
  writeFixtureFile(path.join(stage.metadataDirectory, 'HEAD'), 'ref: refs/heads/main\n');
  assert.throws(() => validateStagedResult(stage), /outside the task allowlist|redirected/);
});

test('read-only commands never publish refs, objects or index changes to the host', async context => {
  const fixture = makeFixture(context, { readOnly: true });
  const stage = fixture.prepare();
  const object = makeObject(stage.objectsDirectory, 'blob', 'discarded');
  const response = await publishStagedResult(stage, validateStagedResult(stage));
  assert.deepEqual(response, { published: false, readOnly: true });
  assert.equal(fileSystem.existsSync(path.join(stage.originalObjects, object.objectId.slice(0, 2), object.objectId.slice(2))), false);
  assert.equal(fileSystem.existsSync(path.join(stage.stageDirectory, 'publication.json')), false);
  assert.equal(fileSystem.readFileSync(path.join(fixture.commonDirectory, 'refs', 'heads', 'main'), 'utf8'), `${fixture.base.objectId}\n`);
});

test('CAS rejects concurrent source changes before publication and retains the staged objects', async context => {
  const fixture = makeFixture(context);
  const stage = fixture.prepare();
  const object = makeObject(stage.objectsDirectory, 'blob', 'staged');
  const result = validateStagedResult(stage);
  fileSystem.appendFileSync(path.join(fixture.commonDirectory, 'config'), '# concurrent edit\n');
  await assert.rejects(publishStagedResult(stage, result), { code: 'TEAM_GIT_STAGING_CONFLICT' });
  assert.equal(fileSystem.existsSync(object.filename), true);
  assert.equal(fileSystem.existsSync(path.join(stage.originalObjects, object.objectId.slice(0, 2), object.objectId.slice(2))), false);
});

test('publication creates only new objects, does not touch existing objects and publishes only the task ref', async context => {
  const fixture = makeFixture(context, { args: ['commit', '-m', 'fixture'] });
  const stage = fixture.prepare();
  const originalStatistics = fileSystem.statSync(fixture.base.filename);
  makeObject(stage.objectsDirectory, 'commit', fixture.base.encoded.subarray(fixture.base.encoded.indexOf(0) + 1));
  const commit = makeObject(stage.objectsDirectory, 'commit', `tree ${'0'.repeat(40)}\nparent ${fixture.base.objectId}\n\nnew\n`);
  writeFixtureFile(path.join(stage.commonDirectory, 'refs', 'heads', fixture.branchName), `${commit.objectId}\n`);
  writeFixtureFile(path.join(stage.metadataDirectory, 'COMMIT_EDITMSG'), 'fixture\n');
  await publishStagedResult(stage, validateStagedResult(stage));
  assert.equal(fileSystem.readFileSync(path.join(fixture.commonDirectory, 'refs', 'heads', fixture.branchName), 'utf8'), `${commit.objectId}\n`);
  assert.equal(fileSystem.readFileSync(path.join(fixture.commonDirectory, 'refs', 'heads', 'main'), 'utf8'), `${fixture.base.objectId}\n`);
  assert.equal(fileSystem.statSync(fixture.base.filename).ino, originalStatistics.ino);
  assert.equal(fileSystem.statSync(fixture.base.filename).mtimeMs, originalStatistics.mtimeMs);
  assert.equal(fileSystem.existsSync(path.join(stage.originalObjects, commit.objectId.slice(0, 2), commit.objectId.slice(2))), true);
  assert.equal(JSON.parse(fileSystem.readFileSync(path.join(stage.stageDirectory, 'publication.json'), 'utf8')).state, 'complete');
});

test('a hook-planted journal link cannot cause a host-side write outside the allowlist', async context => {
  const fixture = makeFixture(context);
  const stage = fixture.prepare();
  const protectedFile = path.join(fixture.root, 'protected-file');
  writeFixtureFile(protectedFile, 'unchanged');
  fileSystem.symlinkSync(protectedFile, path.join(stage.stageDirectory, 'publication.json'));
  await assert.rejects(publishStagedResult(stage, validateStagedResult(stage)), /EEXIST/);
  assert.equal(fileSystem.readFileSync(protectedFile, 'utf8'), 'unchanged');
});

test('managed worktree creation precreates an empty directory and host publication fixes both real pointers', async context => {
  const fixture = makeFixture(context, { createWorktree: true });
  const stage = fixture.prepare();
  assert.deepEqual(fileSystem.readdirSync(fixture.worktreePath), []);
  simulateWorktreeCreation(fixture, stage);
  await publishStagedResult(stage, validateStagedResult(stage));
  assert.equal(fileSystem.readFileSync(path.join(fixture.worktreePath, '.git'), 'utf8'), `gitdir: ${fixture.metadataDirectory}\n`);
  assert.equal(fileSystem.readFileSync(path.join(fixture.metadataDirectory, 'commondir'), 'utf8'), '../..\n');
  assert.equal(fileSystem.readFileSync(path.join(fixture.metadataDirectory, 'gitdir'), 'utf8'), `${path.join(fixture.worktreePath, '.git')}\n`);
  assert.equal(fileSystem.readFileSync(path.join(fixture.metadataDirectory, 'HEAD'), 'utf8'), `ref: refs/heads/${fixture.branchName}\n`);
});

test('external indexes are limited to owned temporary directories and survive read-tree/add/write-tree staging', async context => {
  const fixture = makeFixture(context, { args: ['read-tree', 'HEAD'] });
  const externalDirectory = fileSystem.mkdtempSync(path.join(fixture.temporaryRoot, 'nightshift-index-'));
  const externalIndex = path.join(externalDirectory, 'index');
  const originalIndex = fileSystem.readFileSync(path.join(fixture.metadataDirectory, 'index'));
  assert.throws(() => inspectExternalIndex(path.join(fixture.commonDirectory, 'index'), fixture.temporaryRoot, 'read-tree'), /owned/);
  assert.throws(() => inspectExternalIndex(externalIndex, fixture.temporaryRoot, 'commit'), /unsupported/);
  for (const args of [['read-tree', 'HEAD'], ['add', '-A', '--', '.'], ['write-tree']]) {
    fixture.request.args = args;
    const stage = fixture.prepare({ externalIndex });
    if (fileSystem.existsSync(externalIndex)) assert.deepEqual(fileSystem.readFileSync(stage.privateIndex), fileSystem.readFileSync(externalIndex));
    writeFixtureFile(stage.privateIndex, makeIndex('temporary.txt'));
    await publishStagedResult(stage, validateStagedResult(stage));
    assert.deepEqual(fileSystem.readFileSync(externalIndex), makeIndex('temporary.txt'));
    assert.deepEqual(fileSystem.readFileSync(path.join(fixture.metadataDirectory, 'index')), originalIndex);
  }
});

test('merge conflict metadata may be published with failure status, never as a successful Git result', async context => {
  const fixture = makeFixture(context);
  fixture.request.args = ['merge', '--no-ff', '--no-commit', '--no-autostash', '--no-overwrite-ignore', '--no-rerere-autoupdate', fixture.base.objectId];
  const stage = fixture.prepare();
  writeFixtureFile(path.join(stage.metadataDirectory, 'MERGE_HEAD'), `${fixture.base.objectId}\n`);
  writeFixtureFile(path.join(stage.metadataDirectory, 'MERGE_MSG'), 'Conflicts:\n\tsource.txt\n');
  const result = validateStagedResult(stage, { exitCode: 1 });
  assert.equal(result.exitCode, 1);
  await publishStagedResult(stage, result);
  assert.equal(fileSystem.readFileSync(path.join(fixture.metadataDirectory, 'MERGE_HEAD'), 'utf8'), `${fixture.base.objectId}\n`);
  assert.equal(fileSystem.readFileSync(path.join(fixture.commonDirectory, 'refs', 'heads', fixture.branchName), 'utf8'), `${fixture.base.objectId}\n`);
});

test('cancellation after any published object reports partial publication, retains locks and never retries', async context => {
  const fixture = makeFixture(context);
  const stage = fixture.prepare();
  makeObject(stage.objectsDirectory, 'blob', 'first');
  makeObject(stage.objectsDirectory, 'blob', 'second');
  await assert.rejects(publishStagedResult(stage, validateStagedResult(stage), { assertActive() {
    const journal = path.join(stage.stageDirectory, 'publication.json');
    if (fileSystem.existsSync(journal) && JSON.parse(fileSystem.readFileSync(journal, 'utf8')).published.length) throw new Error('explicit stop');
  } }), error => error.partialPublication === true && /explicit stop/.test(error.message));
  assert.equal(fileSystem.existsSync(path.join(fixture.commonDirectory, 'stackharbor-team-git.lock')), true);
  assert.equal(JSON.parse(fileSystem.readFileSync(path.join(stage.stageDirectory, 'publication.json'), 'utf8')).state, 'partial-publication');
  assert.equal(fileSystem.existsSync(fixture.worktreePath), true);
});

test('Git metadata path queries map staging paths back to real repository identity', context => {
  const fixture = makeFixture(context, { readOnly: true, args: ['rev-parse', '--git-common-dir'] });
  const stage = fixture.prepare();
  assert.equal(mapPathQueryOutput(stage, Buffer.from(`${stage.commonDirectory}\n`)).toString(), `${fixture.commonDirectory}\n`);
  assert.throws(() => mapPathQueryOutput(stage, Buffer.from('/unexpected\n')), /unexpected/);
});

test('cache-tree and resolve-undo index extensions require complete structured payloads', () => {
  function extendIndex(signature, payload) {
    const header = Buffer.alloc(8);
    header.write(signature);
    header.writeUInt32BE(payload.length, 4);
    const contents = Buffer.concat([makeIndex().subarray(0, -20), header, payload]);
    return Buffer.concat([contents, crypto.createHash('sha1').update(contents).digest()]);
  }
  assert.equal(validateIndex(extendIndex('TREE', Buffer.concat([Buffer.from('\0' + '1 0\n'), Buffer.alloc(20, 1)]))).entries, 1);
  assert.throws(() => validateIndex(extendIndex('TREE', Buffer.from('\0' + '1 0\n'))), /truncated/);
  const undo = Buffer.concat([Buffer.from('file.txt\0' + '100644\0' + '0\0' + '100644\0'), Buffer.alloc(40, 1)]);
  assert.equal(validateIndex(extendIndex('REUC', undo)).entries, 1);
  assert.throws(() => validateIndex(extendIndex('REUC', undo.subarray(0, -1))), /truncated/);
});

test('task reflogs cannot forge their previous tip or disagree with the published task ref', context => {
  const fixture = makeFixture(context, { args: ['commit', '-m', 'fixture'] });
  const stage = fixture.prepare();
  const commit = makeObject(stage.objectsDirectory, 'commit', `tree ${'0'.repeat(40)}\n\nnext\n`);
  writeFixtureFile(path.join(stage.commonDirectory, 'refs', 'heads', fixture.branchName), `${commit.objectId}\n`);
  const reflog = path.join(stage.commonDirectory, 'logs', 'refs', 'heads', fixture.branchName);
  const suffix = `${commit.objectId} Fixture <fixture@example.invalid> 1234567890 +0000\tcommit: fixture\n`;
  writeFixtureFile(reflog, `${fixture.base.objectId} ${suffix}`);
  assert.equal(validateStagedResult(stage).taskReference, commit.objectId);
  writeFixtureFile(reflog, `${'a'.repeat(40)} ${suffix}`);
  assert.throws(() => validateStagedResult(stage), /reflog transition/);
});

test('external index compare-and-swap rejects a concurrent engine index edit', async context => {
  const fixture = makeFixture(context, { args: ['read-tree', 'HEAD'] });
  const directory = fileSystem.mkdtempSync(path.join(fixture.temporaryRoot, 'nightshift-index-'));
  const index = path.join(directory, 'index');
  writeFixtureFile(index, makeIndex('before.txt'));
  const stage = fixture.prepare({ externalIndex: index });
  writeFixtureFile(stage.privateIndex, makeIndex('staged.txt'));
  const result = validateStagedResult(stage);
  writeFixtureFile(index, makeIndex('concurrent.txt'));
  await assert.rejects(publishStagedResult(stage, result), { code: 'TEAM_GIT_STAGING_CONFLICT' });
  assert.deepEqual(fileSystem.readFileSync(index), makeIndex('concurrent.txt'));
});

test('runner timeout kills its process group and waits for child close before rejecting', { skip: process.platform === 'win32' }, async context => {
  const fixture = makeFixture(context);
  const marker = path.join(fixture.root, 'descendant-survived');
  const descendantSource = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'unsafe'), 600); setInterval(() => {}, 1000);`;
  const parentSource = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendantSource)}], { stdio: 'inherit' }); setInterval(() => {}, 1000);`;
  const lifecycle = { stopped: false, child: null, assertActive() { assert.equal(this.stopped, false); } };
  await assert.rejects(runSandboxedChild({ command: process.execPath, args: ['-e', parentSource], env: process.env },
    lifecycle, { cwd: fixture.root, timeoutMilliseconds: 200 }), /stopped/);
  assert.equal(lifecycle.child, null);
  await new Promise(resolve => setTimeout(resolve, 700));
  assert.equal(fileSystem.existsSync(marker), false);
});

test('macOS runner refuses unsupported native sandbox execution instead of invoking naked Git', { skip: process.platform !== 'darwin' }, async context => {
  const fixture = makeFixture(context, { readOnly: true });
  fixture.request.environment.HOME = fixture.root;
  await assert.rejects(runRequest(fixture.request), error => error.code === 'SANDBOX_UNAVAILABLE' && Boolean(error.stagingDirectory));
});
