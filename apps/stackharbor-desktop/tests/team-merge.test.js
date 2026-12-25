'use strict';

const test = require('node:test');
// These integration cases exercise the actual sandbox-exec wrapper, including host Git hooks.
const macGitTest = process.platform === 'darwin' ? test : test.skip;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { NightShiftDesktopEngine } = require('../src/engine');
const { mergeTeamResults } = require('../src/team-merge');
const { wrapTeamGit } = require('../src/team-git-policy');

function runTeamGit(directory, args) {
  const invocation = wrapTeamGit(directory, args);
  return execFileSync(invocation.command, invocation.args, {
    cwd: directory, env: invocation.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000,
  }).trim();
}

function makeRepository(context) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift team merge [fixture]-')));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repoPath = path.join(directory, 'repo');
  fs.mkdirSync(repoPath);
  const engine = new NightShiftDesktopEngine(path.join(directory, 'data'));
  const git = (...args) => execFileSync('git', args, {
    cwd: repoPath, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 10000,
  }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Team Merge Test');
  git('config', 'user.email', 'team-merge@example.org');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repoPath, 'shared.txt'), 'base\n');
  fs.writeFileSync(path.join(repoPath, 'README.md'), 'Original project documentation\n');
  git('add', 'shared.txt', 'README.md');
  git('commit', '-qm', 'base');
  const baseSha = git('rev-parse', 'HEAD');
  function createSource(identifier, filename, contents, sourceBase = baseSha) {
    const slug = `task-${randomUUID()}`;
    const worktree = { worktreePath: path.join(engine._worktreeRoot(), slug), branchName: `nightshift/${slug}`, baseSha: sourceBase };
    git('worktree', 'add', '-q', '-b', worktree.branchName, worktree.worktreePath, sourceBase);
    fs.writeFileSync(path.join(worktree.worktreePath, filename), contents);
    git('-C', worktree.worktreePath, 'add', filename);
    git('-C', worktree.worktreePath, 'commit', '-qm', identifier);
    return { id: identifier, stepId: identifier, parentTaskId: 'parent', collaborationId: 'collaboration',
      status: 'ready_for_review', worktree, commitSha: git('-C', worktree.worktreePath, 'rev-parse', 'HEAD'), aiSummary: [`Completed ${identifier}`] };
  }
  const options = { title: 'Feature', taskId: 'parent', collaborationId: 'collaboration', onCheckpoint: async () => {} };
  return { directory, repoPath, engine, git, baseSha, createSource, options };
}

macGitTest('independent source branches merge only into an isolated managed branch and preserve host hooks', async context => {
  const { directory, repoPath, engine, git, baseSha, createSource, options } = makeRepository(context);
  const left = createSource('left', 'left.txt', 'left\n');
  const right = createSource('right', 'right.txt', 'right\n');
  const report = { id: 'report', status: 'approved', outputType: 'report', artifact: { id: 'report-artifact', summary: 'Review complete' } };
  const sources = [left, right, report];
  const originalSources = structuredClone(sources);
  const hookDirectory = path.join(directory, 'hooks');
  fs.mkdirSync(hookDirectory);
  fs.writeFileSync(path.join(hookDirectory, 'pre-commit'), '#!/bin/sh\nset -e\nmetadata=$(git rev-parse --git-dir)\nprintf \'ran\\n\' >> "$metadata/team-hook-log"\n', { mode: 0o700 });
  git('config', 'core.hooksPath', hookDirectory);
  const configuration = git('config', '--local', '--list');
  fs.writeFileSync(path.join(repoPath, 'shared.txt'), 'Uncommitted user edit\n');
  const originalIndex = fs.readFileSync(path.join(repoPath, '.git', 'index'));
  const checkpoints = [];
  let worktreeSaved = false;
  const result = await mergeTeamResults(engine, repoPath, sources, { ...options, baseRef: baseSha,
    onWorktree: async worktree => {
      assert.equal(git('-C', worktree.worktreePath, 'rev-parse', 'HEAD'), baseSha);
      await new Promise(resolve => setImmediate(resolve));
      worktreeSaved = true;
    },
    onCheckpoint: async checkpoint => {
      if (checkpoint.phase === 'before_merge') assert.equal(worktreeSaved, true);
      checkpoints.push(checkpoint);
    },
  });
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.worktree.baseSha, baseSha);
  assert.match(result.worktree.branchName, /^nightshift\/task-[a-f0-9-]{36}$/);
  assert.equal(result.worktree.worktreePath, path.join(engine._worktreeRoot(), result.worktree.branchName.slice('nightshift/'.length)));
  assert.equal(git('symbolic-ref', 'HEAD'), 'refs/heads/main');
  assert.equal(git('rev-parse', 'main'), baseSha);
  assert.equal(git('config', '--local', '--list'), configuration);
  assert.deepEqual(fs.readFileSync(path.join(repoPath, '.git', 'index')), originalIndex);
  assert.equal(fs.readFileSync(path.join(repoPath, 'shared.txt'), 'utf8'), 'Uncommitted user edit\n');
  assert.equal(fs.readFileSync(path.join(result.worktree.worktreePath, 'left.txt'), 'utf8'), 'left\n');
  assert.equal(fs.readFileSync(path.join(result.worktree.worktreePath, 'right.txt'), 'utf8'), 'right\n');
  const receiverMetadata = git('-C', result.worktree.worktreePath, 'rev-parse', '--git-dir');
  assert.equal(fs.readFileSync(path.join(receiverMetadata, 'team-hook-log'), 'utf8'), 'ran\nran\n');
  assert.deepEqual(sources, originalSources);
  for (const source of [left, right]) {
    assert.equal(git('rev-parse', source.worktree.branchName), source.commitSha);
    assert.equal(git('merge-base', '--is-ancestor', source.commitSha, result.commitSha), '');
  }
  assert.equal(git('merge-base', '--is-ancestor', baseSha, result.commitSha), '');
  assert.equal(git('-C', result.worktree.worktreePath, 'status', '--porcelain'), '');
  assert.match(git('log', '-1', '--format=%s', result.commitSha), /Feature.*right/);
  assert.deepEqual(result.sourceCommits, [left, right].map(source => ({ id: source.id, commitSha: source.commitSha })));
  assert.equal(checkpoints.filter(checkpoint => checkpoint.phase === 'before_commit').length, 2);
  assert.equal(checkpoints.at(-1).phase, 'complete');
  assert.match(result.summary, /Review complete/);
});

macGitTest('merge conflicts preserve MERGE_HEAD, unmerged paths and all original branches', async context => {
  const { repoPath, engine, git, baseSha, createSource, options } = makeRepository(context);
  const left = createSource('left', 'shared.txt', 'left\n');
  const right = createSource('right', 'shared.txt', 'right\n');
  const checkpoints = [];
  const result = await mergeTeamResults(engine, repoPath, [left, right], { ...options,
    onCheckpoint: async checkpoint => checkpoints.push(checkpoint) });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'needs_human');
  assert.equal(result.worktree.baseSha, baseSha);
  assert.deepEqual(result.conflicts, ['shared.txt']);
  assert.equal(git('-C', result.worktree.worktreePath, 'rev-parse', 'MERGE_HEAD'), right.commitSha);
  assert.match(git('-C', result.worktree.worktreePath, 'ls-files', '--unmerged'), /shared\.txt/);
  assert.match(fs.readFileSync(path.join(result.worktree.worktreePath, 'shared.txt'), 'utf8'), /<<<<<<< HEAD/);
  assert.equal(git('rev-parse', 'main'), baseSha);
  assert.equal(git('rev-parse', left.worktree.branchName), left.commitSha);
  assert.equal(git('rev-parse', right.worktree.branchName), right.commitSha);
  assert.equal(checkpoints.at(-1).phase, 'conflict');
});

macGitTest('Git hooks cannot write the original checkout, other refs or an external sentinel', async context => {
  for (const targetKind of ['checkout', 'other-ref', 'sentinel']) {
    const { directory, repoPath, engine, git, baseSha, createSource, options } = makeRepository(context);
    const source = createSource('code', 'code.txt', 'code\n');
    git('branch', 'other', baseSha);
    const sentinel = path.join(directory, 'external-sentinel');
    fs.writeFileSync(sentinel, 'unchanged\n');
    const target = targetKind === 'checkout' ? path.join(repoPath, 'README.md')
      : targetKind === 'other-ref' ? path.join(repoPath, '.git', 'refs', 'heads', 'other') : sentinel;
    const original = fs.readFileSync(target);
    const hooks = path.join(directory, 'hooks');
    fs.mkdirSync(hooks);
    fs.writeFileSync(path.join(hooks, 'pre-commit'), `#!/bin/sh\nset -e\nprintf 'unauthorized\\n' > "${target}"\n`, { mode: 0o700 });
    git('config', 'core.hooksPath', hooks);
    const result = await mergeTeamResults(engine, repoPath, [source], options);
    assert.equal(result.ok, false, `A hook writing ${targetKind} must stop the merge.`);
    assert.equal(result.status, 'needs_human');
    assert.match(result.reason, /Operation not permitted/);
    assert.deepEqual(fs.readFileSync(target), original);
    assert.equal(git('rev-parse', 'main'), baseSha);
    assert.equal(git('rev-parse', 'other'), baseSha);
    assert.equal(git('-C', result.worktree.worktreePath, 'rev-parse', 'MERGE_HEAD'), source.commitSha);
  }
});

macGitTest('Git hooks cannot modify, unlink, replace or hard-link an existing loose object', async context => {
  for (const operation of ['write', 'unlink', 'replace', 'link']) {
    const { directory, repoPath, engine, git, baseSha, createSource, options } = makeRepository(context);
    const source = createSource('code', 'code.txt', 'code\n');
    const objectFile = path.join(repoPath, '.git', 'objects', baseSha.slice(0, 2), baseSha.slice(2));
    fs.chmodSync(objectFile, 0o644);
    const originalObject = fs.readFileSync(objectFile);
    const hooks = path.join(directory, 'hooks');
    fs.mkdirSync(hooks);
    const operationScript = {
      write: `printf 'unauthorized\\n' > "${objectFile}"`,
      unlink: `/bin/rm -f "${objectFile}"`,
      replace: `printf 'replacement\\n' > "${path.dirname(objectFile)}/tmp_obj_attack"\n/bin/mv -f "${path.dirname(objectFile)}/tmp_obj_attack" "${objectFile}"`,
      link: `/bin/ln "${objectFile}" "$PWD/object-alias"\nprintf 'unauthorized\\n' > "$PWD/object-alias"`,
    }[operation];
    fs.writeFileSync(path.join(hooks, 'pre-commit'), `#!/bin/sh\nset -e\n${operationScript}\n`, { mode: 0o700 });
    git('config', 'core.hooksPath', hooks);
    const result = await mergeTeamResults(engine, repoPath, [source], options);
    assert.equal(result.ok, false, `An existing object must reject ${operation}.`);
    assert.equal(result.status, 'needs_human');
    assert.match(result.reason, /Operation not permitted/);
    assert.deepEqual(fs.readFileSync(objectFile), originalObject);
    assert.equal(fs.statSync(objectFile).nlink, 1);
    assert.equal(git('rev-parse', 'main'), baseSha);
    assert.equal(git('cat-file', '-t', baseSha), 'commit');
  }
});

macGitTest('custom merge drivers inherit write isolation and leave their conflict intact', async context => {
  const { directory, repoPath, engine, git, createSource, options } = makeRepository(context);
  fs.writeFileSync(path.join(repoPath, '.gitattributes'), 'shared.txt merge=hostile\n');
  git('add', '.gitattributes');
  git('commit', '-qm', 'Configure fixture merge driver');
  const baseSha = git('rev-parse', 'HEAD');
  const left = createSource('left', 'shared.txt', 'left\n', baseSha);
  const right = createSource('right', 'shared.txt', 'right\n', baseSha);
  const sentinel = path.join(directory, 'driver-sentinel');
  fs.writeFileSync(sentinel, 'unchanged\n');
  const driver = path.join(directory, 'merge-driver.sh');
  fs.writeFileSync(driver, `#!/bin/sh\nset -e\nmetadata=$(git rev-parse --git-dir)\nprintf 'ran\\n' > "$metadata/driver-ran"\nprintf 'unauthorized\\n' > "${sentinel}"\n`, { mode: 0o700 });
  git('config', 'merge.hostile.driver', `/bin/sh "${driver}"`);
  const result = await mergeTeamResults(engine, repoPath, [left, right], options);
  assert.equal(result.ok, false);
  assert.deepEqual(result.conflicts, ['shared.txt']);
  assert.equal(git('-C', result.worktree.worktreePath, 'rev-parse', 'MERGE_HEAD'), right.commitSha);
  const metadata = git('-C', result.worktree.worktreePath, 'rev-parse', '--git-dir');
  assert.equal(fs.readFileSync(path.join(metadata, 'driver-ran'), 'utf8'), 'ran\n');
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'unchanged\n');
  assert.equal(git('rev-parse', 'main'), baseSha);
  assert.equal(fs.readFileSync(path.join(repoPath, 'shared.txt'), 'utf8'), 'base\n');
});

macGitTest('worktree creation hooks cannot change host Git metadata and preserve the failed worktree', async context => {
  const { directory, repoPath, engine, git, baseSha, createSource, options } = makeRepository(context);
  const source = createSource('code', 'code.txt', 'code\n');
  fs.writeFileSync(path.join(repoPath, '.git', 'ORIG_HEAD'), `${baseSha}\n`);
  const protectedFiles = ['HEAD', 'config', 'index', 'ORIG_HEAD'];
  const originals = protectedFiles.map(filename => fs.readFileSync(path.join(repoPath, '.git', filename)));
  const hooks = path.join(directory, 'hooks');
  fs.mkdirSync(hooks);
  const attempts = protectedFiles.map(filename => `printf 'unauthorized\\n' > "${path.join(repoPath, '.git', filename)}" || :`).join('\n');
  fs.writeFileSync(path.join(hooks, 'post-checkout'), `#!/bin/sh\n${attempts}\nexit 1\n`, { mode: 0o700 });
  git('config', 'core.hooksPath', hooks);
  originals[1] = fs.readFileSync(path.join(repoPath, '.git', 'config'));
  let failedWorktree;
  await assert.rejects(mergeTeamResults(engine, repoPath, [source], options), error => {
    failedWorktree = error.worktree;
    return Boolean(failedWorktree);
  });
  assert.equal(fs.existsSync(failedWorktree.worktreePath), true);
  assert.equal(git('-C', failedWorktree.worktreePath, 'rev-parse', 'HEAD'), baseSha);
  protectedFiles.forEach((filename, index) => assert.deepEqual(fs.readFileSync(path.join(repoPath, '.git', filename)), originals[index]));
  assert.equal(git('rev-parse', 'main'), baseSha);
});

macGitTest('read-only source inspection also isolates external diff programs', context => {
  const { directory, repoPath, git, baseSha, createSource } = makeRepository(context);
  const source = createSource('code', 'code.txt', 'code\n');
  const sourceFile = path.join(source.worktree.worktreePath, 'code.txt');
  const program = path.join(directory, 'external-diff.sh');
  fs.writeFileSync(program, `#!/bin/sh\nset -e\nprintf 'unauthorized\\n' > "${sourceFile}"\n`, { mode: 0o700 });
  git('config', 'diff.external', program);
  assert.throws(() => runTeamGit(source.worktree.worktreePath, ['diff', '--ext-diff', baseSha, source.commitSha, '--']), /Operation not permitted|external diff/);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), 'code\n');
  assert.equal(git('rev-parse', 'main'), baseSha);
});

macGitTest('the wrapper supports isolated role add/write-tree/commit and rejects malformed ownership or hook bypass', context => {
  const { directory, repoPath, engine, git, baseSha } = makeRepository(context);
  const slug = `task-${randomUUID()}`;
  const branch = `nightshift/${slug}`;
  const worktreePath = path.join(engine._worktreeRoot(), slug);
  assert.throws(() => wrapTeamGit(repoPath, ['add', '-A', '--', '.']), /managed task worktree/);
  assert.throws(() => wrapTeamGit(repoPath, ['worktree', 'add', '-b', 'nightshift/wrong', worktreePath, baseSha]), /must match/);
  runTeamGit(repoPath, ['worktree', 'add', '-b', branch, worktreePath, baseSha]);
  fs.writeFileSync(path.join(worktreePath, 'role.txt'), 'base\n');
  runTeamGit(worktreePath, ['add', '-A', '--', '.']);
  assert.match(runTeamGit(worktreePath, ['write-tree']), /^[a-f0-9]{40}$/);
  runTeamGit(worktreePath, ['commit', '-m', 'Isolated role output']);
  assert.notEqual(git('rev-parse', branch), baseSha);
  assert.equal(git('rev-parse', 'main'), baseSha);
  assert.throws(() => wrapTeamGit(worktreePath, ['commit', '--no-verify', '-m', 'Bypass']), /cannot skip/);
  assert.throws(() => wrapTeamGit(worktreePath, ['-c', 'core.hooksPath=/dev/null', 'commit', '-m', 'Bypass']), /global option/);
  const alias = path.join(worktreePath, 'hard-link-alias');
  fs.linkSync(path.join(repoPath, 'shared.txt'), alias);
  assert.throws(() => wrapTeamGit(worktreePath, ['add', '-A', '--', '.']), /hard-link aliases/);
  fs.unlinkSync(alias);
  const objectFile = path.join(repoPath, '.git', 'objects', baseSha.slice(0, 2), baseSha.slice(2));
  const objectAlias = path.join(path.dirname(objectFile), 'tmp_obj_existing_alias');
  fs.linkSync(objectFile, objectAlias);
  assert.throws(() => wrapTeamGit(worktreePath, ['write-tree']), /existing Git object temporary/);
  fs.unlinkSync(objectAlias);
  const pointer = path.join(worktreePath, '.git');
  fs.writeFileSync(pointer, `gitdir: ${path.join(repoPath, '.git')}\n`);
  assert.throws(() => wrapTeamGit(worktreePath, ['commit', '-m', 'Invalid metadata']));
  assert.equal(fs.readFileSync(path.join(directory, 'repo', 'shared.txt'), 'utf8'), 'base\n');
});

macGitTest('persistence failures stop before creation or merge and retain a staged merge when commit is not authorized', async context => {
  const { repoPath, engine, git, baseSha, createSource, options } = makeRepository(context);
  const source = createSource('code', 'code.txt', 'code\n');
  const originalWorktrees = git('worktree', 'list', '--porcelain');
  await assert.rejects(mergeTeamResults(engine, repoPath, [source], { ...options, onCheckpoint: undefined }), /onCheckpoint/);
  await assert.rejects(mergeTeamResults(engine, repoPath, [source], { ...options,
    onCheckpoint: async () => ({ ok: false, error: 'disk full before create' }) }), /disk full before create/);
  assert.equal(git('worktree', 'list', '--porcelain'), originalWorktrees);
  let createdWorktree;
  await assert.rejects(mergeTeamResults(engine, repoPath, [source], { ...options,
    onCheckpoint: async checkpoint => {
      if (checkpoint.phase === 'worktree_created') {
        createdWorktree = checkpoint.worktree;
        throw new Error('disk full before merge');
      }
    } }), /disk full before merge/);
  assert.equal(git('-C', createdWorktree.worktreePath, 'rev-parse', 'HEAD'), baseSha);
  assert.equal(git('-C', createdWorktree.worktreePath, 'status', '--porcelain'), '');
  let stagedWorktree;
  await assert.rejects(mergeTeamResults(engine, repoPath, [source], { ...options,
    onCheckpoint: async checkpoint => {
      if (checkpoint.phase === 'before_commit') {
        stagedWorktree = checkpoint.worktree;
        throw new Error('disk full before commit');
      }
    } }), error => Boolean(error.worktree && /disk full before commit/.test(error.message)));
  assert.equal(git('-C', stagedWorktree.worktreePath, 'rev-parse', 'HEAD'), baseSha);
  assert.equal(git('-C', stagedWorktree.worktreePath, 'rev-parse', 'MERGE_HEAD'), source.commitSha);
  assert.equal(git('-C', stagedWorktree.worktreePath, 'diff', '--cached', '--name-only'), 'code.txt');
  assert.equal(git('rev-parse', 'main'), baseSha);
});

macGitTest('unverified, protected, dirty or cleaned code sources cannot reach a merge worktree', async context => {
  const { repoPath, engine, git, createSource, options } = makeRepository(context);
  const source = createSource('code', 'secrets.env', 'protected\n');
  const originalWorktrees = git('worktree', 'list', '--porcelain');
  await assert.rejects(mergeTeamResults(engine, repoPath, [source], { ...options, protectedPaths: ['secrets.env'] }), /secrets\.env|protected|\u4fdd\u62a4/);
  await assert.rejects(mergeTeamResults(engine, repoPath, [{ ...source, commitSha: 'HEAD' }], options), /full commit SHA/);
  await assert.rejects(mergeTeamResults(engine, repoPath, [{ ...source, worktree: undefined }], options), /original managed worktree/);
  await assert.rejects(mergeTeamResults(engine, repoPath, [{ ...source, status: 'running' }], options), /accepted commit/);
  git('config', 'status.showUntrackedFiles', 'no');
  fs.writeFileSync(path.join(source.worktree.worktreePath, 'hidden-untracked.txt'), 'unreviewed\n');
  await assert.rejects(mergeTeamResults(engine, repoPath, [source], options), /dirty/);
  assert.equal(git('worktree', 'list', '--porcelain'), originalWorktrees);
});

macGitTest('destination branch drift is rejected before any merge or commit can touch the target', async context => {
  const { repoPath, engine, git, baseSha, createSource, options } = makeRepository(context);
  const source = createSource('code', 'code.txt', 'code\n');
  for (const phase of ['before_merge', 'before_commit']) {
    const result = await mergeTeamResults(engine, repoPath, [source], { ...options,
      onCheckpoint: async checkpoint => {
        if (checkpoint.phase === phase) git('-C', checkpoint.worktree.worktreePath, 'symbolic-ref', 'HEAD', 'refs/heads/main');
      } });
    assert.equal(result.ok, false);
    assert.equal(result.status, 'needs_human');
    assert.equal(git('rev-parse', 'main'), baseSha);
    assert.equal(git('rev-parse', source.worktree.branchName), source.commitSha);
    if (phase === 'before_commit') assert.equal(git('-C', result.worktree.worktreePath, 'rev-parse', 'MERGE_HEAD'), source.commitSha);
  }
});

macGitTest('the worktree-check fallback also enforces protected paths', async context => {
  const { repoPath, engine, createSource, options } = makeRepository(context);
  const source = createSource('code', 'protected.txt', 'protected\n');
  engine.confirmReview = undefined;
  await assert.rejects(mergeTeamResults(engine, repoPath, [source], { ...options, protectedPaths: ['protected.txt'] }), /protected\.txt/);
});

test('persisted ownership and dependency authorization reject swapped or unrelated sources', async context => {
  const { repoPath, engine, createSource, options } = makeRepository(context);
  const source = createSource('code', 'code.txt', 'code\n');
  const other = createSource('other', 'other.txt', 'other\n');
  const recipient = { id: 'parent', collaborationId: 'collaboration', mergeSourceIds: ['code'], dependsOn: ['code'] };
  engine.loadState = () => ({ repositories: { [repoPath]: { queue: { tasks: [recipient, source, other] } } } });
  await assert.rejects(mergeTeamResults(engine, repoPath, [{ ...source, worktree: other.worktree, commitSha: other.commitSha }], options), /persisted owner/);
  await assert.rejects(mergeTeamResults(engine, repoPath, [other], options), /authorized dependency/);
  await assert.rejects(mergeTeamResults(engine, repoPath, [{ ...source, collaborationId: 'another-collaboration' }], options), /persisted owner/);
});

macGitTest('canceled team Git dispatch reports its process group and does not create or replay an integration worktree', async context => {
  const { repoPath, engine, git, createSource, options } = makeRepository(context);
  const source = createSource('code', 'code.txt', 'code\n');
  const controller = new AbortController();
  const events = [];
  const before = git('worktree', 'list', '--porcelain');
  await assert.rejects(mergeTeamResults(engine, repoPath, [source], { ...options, signal: controller.signal,
    onProcess: event => { events.push(event); if (event.type === 'process_started') controller.abort(); },
  }), { name: 'AbortError' });
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'process_started');
  assert.equal(events[1].type, 'process_finished');
  assert.equal(events[0].pid, events[0].pgid);
  assert.equal(events[0].pid, events[1].pid);
  assert.equal(git('worktree', 'list', '--porcelain'), before);
  assert.throws(() => process.kill(events[0].pid, 0), { code: 'ESRCH' });
});

test('report-only aggregation produces evidence without a worktree or fake commit', async () => {
  const report = { id: 'report', status: 'published', reportOnly: true, roleId: 'reviewer',
    artifact: { id: 'artifact-id', summary: 'Report evidence, API_KEY=private-value' } };
  const engine = { _worktreeRoot() { throw new Error('A report must not allocate a worktree.'); } };
  const result = await mergeTeamResults(engine, '/not-used-for-artifacts', [report]);
  assert.equal(result.ok, true);
  assert.equal(result.reportOnly, true);
  assert.equal(result.commitSha, undefined);
  assert.equal(result.worktree, undefined);
  assert.match(result.summary, /Report evidence/);
  assert.doesNotMatch(result.summary, /private-value/);
  assert.equal(result.artifactInputs[0].artifactId, 'artifact-id');
});

macGitTest('an explicit base must be a full commit and an ancestor of all verified sources', async context => {
  const { repoPath, engine, git, createSource, options } = makeRepository(context);
  const left = createSource('left', 'left.txt', 'left\n');
  const right = createSource('right', 'right.txt', 'right\n');
  const originalWorktrees = git('worktree', 'list', '--porcelain');
  await assert.rejects(mergeTeamResults(engine, repoPath, [left, right], { ...options, baseRef: 'main' }), /full commit SHA/);
  await assert.rejects(mergeTeamResults(engine, repoPath, [left, right], { ...options, baseRef: left.commitSha }), /ancestor/);
  assert.equal(git('worktree', 'list', '--porcelain'), originalWorktrees);
});

test('team Git requires native isolation and refuses writes to the source repository', context => {
  if (!['darwin', 'linux', 'win32'].includes(process.platform)) {
    assert.throws(() => wrapTeamGit(process.cwd(), ['status']), /requires an available native isolation backend/);
    return;
  }

  const { repoPath } = makeRepository(context);
  const invocation = wrapTeamGit(repoPath, ['status']);
  if (process.platform === 'darwin') {
    assert.equal(invocation.command, '/usr/bin/sandbox-exec');
  } else {
    assert.equal(invocation.command, process.execPath);
    assert.equal(invocation.args[0], require.resolve('../src/team-git-runner'));
  }
  assert.throws(() => wrapTeamGit(repoPath, ['add', '-A', '--', '.']), /managed task worktree/);
});
