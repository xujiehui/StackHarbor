'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { AsyncLocalStorage } = require('node:async_hooks');
const { isDeepStrictEqual } = require('node:util');
const { wrapTeamGit } = require('./team-git-policy');
const { dependencyIds } = require('./renderer/local-shift');
const { redactSecrets } = require('./renderer/privacy');
const { getTeamEligibility } = require('./team-plan');

const COMMIT_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const mergeExecution = new AsyncLocalStorage();

async function git(directory, args) {
  const context = mergeExecution.getStore() || {};
  context.signal?.throwIfAborted();
  const invocation = wrapTeamGit(directory, args);
  return new Promise((resolve, reject) => {
    let canceled = false;
    let forceTimer;
    let timeoutTimer;
    const signalGroup = signal => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); }
      catch { try { child.kill(signal); } catch { /* 进程已退出。 */ } }
    };
    const cancel = () => {
      canceled = true;
      signalGroup('SIGTERM');
      forceTimer ||= setTimeout(() => signalGroup('SIGKILL'), 1500);
    };
    const child = execFile(invocation.command, invocation.args, {
      cwd: directory, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024,
      env: invocation.env, detached: true,
    }, (error, stdout) => {
      clearTimeout(forceTimer);
      clearTimeout(timeoutTimer);
      context.signal?.removeEventListener('abort', cancel);
      signalGroup('SIGKILL');
      try { context.onProcess?.({ type: 'process_finished', pid: child.pid, pgid: child.pid, phase: 'team_git' }); }
      catch { return reject(new Error('Git 退出状态未能保存，请人工核对现场。')); }
      if (canceled) return reject(Object.assign(new Error('团队 Git 操作已取消，保留现场，请核对后恢复。'), { name: 'AbortError' }));
      if (error) return reject(error);
      resolve(stdout);
    });
    context.signal?.addEventListener('abort', cancel, { once: true });
    timeoutTimer = setTimeout(cancel, 120000);
    try { context.onProcess?.({ type: 'process_started', pid: child.pid, pgid: child.pid, phase: 'team_git' }); }
    catch { cancel(); }
    if (context.signal?.aborted) cancel();
  });
}

async function resolveCommit(repoPath, reference) {
  if (typeof reference !== 'string' || !COMMIT_PATTERN.test(reference)) throw new Error('A full commit SHA is required for team merging.');
  const resolved = (await git(repoPath, ['rev-parse', '--verify', '--end-of-options', `${reference}^{commit}`])).trim();
  if (resolved !== reference.toLowerCase()) throw new Error('The team reference must identify a commit, not a tag or expression.');
  return resolved;
}

async function isAncestor(repoPath, ancestor, descendant) {
  try {
    await git(repoPath, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch (error) {
    if (error.code === 1) return false;
    throw error;
  }
}

function declaredDependencyIds(engine, repoPath, taskId) {
  const tasks = engine.loadState?.()?.repositories?.[repoPath]?.queue.tasks || [];
  const index = new Map(tasks.map(task => [task.id, task]));
  const recipient = index.get(taskId);
  const pending = recipient ? [...dependencyIds(recipient), ...(recipient.teamBusinessDependsOn || []), ...(recipient.codeSourceIds || [])] : [];
  const reached = new Set();
  while (pending.length) {
    const identifier = pending.pop();
    if (reached.has(identifier)) continue;
    reached.add(identifier);
    const dependency = index.get(identifier);
    if (dependency) pending.push(...dependencyIds(dependency), ...(dependency.codeSourceIds || []));
  }
  return reached;
}

function checkPersistedOwnership(engine, repoPath, sources, options) {
  const queue = engine.loadState?.()?.repositories?.[repoPath]?.queue;
  if (!queue) return;
  if (!Array.isArray(queue.tasks)) throw new Error('The persisted team queue is invalid.');
  const recipients = options.taskId ? queue.tasks.filter(task => task.id === options.taskId) : [];
  if (options.taskId && recipients.length !== 1) throw new Error('The receiving team task is not uniquely owned by this queue.');
  const recipient = recipients[0];
  const declared = declaredDependencyIds(engine, repoPath, options.taskId);
  const allowedIds = recipient && new Set([...(recipient.mergeSourceIds || []), ...(recipient.codeSourceIds || []), ...dependencyIds(recipient)]);
  for (const source of sources) {
    const owners = queue.tasks.filter(task => task.id === source.id);
    const saved = owners[0];
    if (owners.length !== 1 || saved.commitSha !== source.commitSha || saved.status !== source.status ||
        saved.collaborationId !== source.collaborationId || saved.inputCommitSha !== source.inputCommitSha ||
        !isDeepStrictEqual(saved.worktree, source.worktree) || !isDeepStrictEqual(saved.artifact, source.artifact) ||
        (allowedIds && !allowedIds.has(source.id)) ||
        (recipient?.collaborationId && source.collaborationId && recipient.collaborationId !== source.collaborationId && !declared.has(source.id)) ||
        (source.worktree && queue.tasks.some(other => other.id !== source.id &&
          other.worktree?.worktreePath === source.worktree.worktreePath))) {
      throw new Error('A team source does not match its persisted owner or authorized dependency.');
    }
  }
}

async function checkSource(engine, repoPath, source, protectedPaths) {
  if (engine.activeRuns?.has(source.id)) throw new Error('A running team source cannot be merged.');
  if (!source.worktree) {
    if (source.commitSha) throw new Error('A code source requires its original managed worktree; cleaned sources are not accepted.');
    return;
  }
  const { worktreePath, branchName, baseSha } = source.worktree;
  if (typeof engine.confirmReview !== 'function' && typeof engine._checkWorktree !== 'function') {
    throw new Error('The engine cannot validate source worktree ownership.');
  }
  const verifiedSha = await resolveCommit(repoPath, source.commitSha || source.inputCommitSha || baseSha);
  await resolveCommit(repoPath, baseSha);
  if (typeof engine.confirmReview === 'function') {
    const result = await engine.confirmReview(source.id, repoPath, source.worktree, verifiedSha, protectedPaths, true);
    if (result === false || result?.ok === false) throw new Error('The team source failed review validation.');
  } else {
    const result = await engine._checkWorktree(repoPath, source.worktree);
    if (!result) throw new Error('The team source worktree could not be validated.');
    // Load lazily: the engine can itself call this module during task execution.
    const { evaluateDiffGuard } = require('./engine');
    const touched = (await git(worktreePath, ['log', '--format=', '--name-only', '--no-renames', '-m', '-z',
      `${baseSha}..${verifiedSha}`, '--'])).split('\0').filter(Boolean);
    const changed = (await git(worktreePath, ['diff', '--name-only', '--no-renames', '-z', baseSha, verifiedSha, '--']))
      .split('\0').filter(Boolean);
    const guard = evaluateDiffGuard([...new Set([...touched, ...changed])], protectedPaths);
    if (!guard.ok) throw new Error(guard.detail);
  }
  const repositoryMetadata = fs.realpathSync(path.resolve(repoPath, (await git(repoPath, ['rev-parse', '--git-common-dir'])).trim()));
  const sourceMetadata = fs.realpathSync(path.resolve(worktreePath, (await git(worktreePath, ['rev-parse', '--git-common-dir'])).trim()));
  if (repositoryMetadata !== sourceMetadata ||
      (await git(worktreePath, ['symbolic-ref', 'HEAD'])).trim() !== `refs/heads/${branchName}` ||
      (await git(worktreePath, ['rev-parse', 'HEAD'])).trim() !== verifiedSha ||
      (await git(worktreePath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])).trim() ||
      !(await isAncestor(repoPath, baseSha, verifiedSha))) {
    throw new Error('The team source is dirty, detached, unrelated, or no longer matches its verified commit.');
  }
}

async function selectBase(repoPath, codeSources, baseRef) {
  if (baseRef != null && baseRef !== '') {
    const baseSha = await resolveCommit(repoPath, baseRef);
    for (const source of codeSources) {
      if (!(await isAncestor(repoPath, baseSha, source.commitSha))) throw new Error('The team base is not an ancestor of every source commit.');
    }
    return baseSha;
  }
  // Including source starting points keeps earlier step changes visible to the final gates.
  const references = [...new Set(codeSources.flatMap(source => [source.worktree.baseSha, source.commitSha]))];
  if (references.length === 1) return resolveCommit(repoPath, references[0]);
  const candidates = (await git(repoPath, ['merge-base', '--all', '--octopus', ...references])).trim().split(/\s+/).filter(Boolean);
  if (candidates.length !== 1) throw new Error('The team has no unambiguous common starting commit; select an explicit base.');
  return resolveCommit(repoPath, candidates[0]);
}

function formatCommitMessage(options, source) {
  const clean = value => redactSecrets(value).replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 120);
  const title = clean(options.title) || 'team results';
  const identifier = clean(source.stepId || source.id);
  return `\u6c47\u5408 ${title} / ${identifier}${options.taskId ? ` (${clean(options.taskId)})` : ''}`;
}

async function mergeTeamResultsInternal(engine, repoPath, inputSources, options = {}) {
  if (typeof repoPath !== 'string' || !path.isAbsolute(repoPath) || !Array.isArray(inputSources) ||
      !inputSources.length || inputSources.length > 128 || inputSources.some(source => !source || typeof source.id !== 'string' || !source.id) ||
      new Set(inputSources.map(source => source.id)).size !== inputSources.length) {
    throw new Error('Invalid repository or team sources.');
  }
  const sources = structuredClone(inputSources);
  const eligibility = getTeamEligibility({ teamMerge: true, status: 'queued', dependsOn: sources.map(source => source.id) }, sources);
  if (!eligibility.ready) throw new Error('Every team source must have an accepted commit or report artifact.');
  const declared = declaredDependencyIds(engine, repoPath, options.taskId);
  if (options.collaborationId && sources.some(source => source.collaborationId && source.collaborationId !== options.collaborationId && !declared.has(source.id))) {
    throw new Error('A source belongs to another collaboration.');
  }
  if (new Set(sources.filter(source => source.worktree).map(source => source.worktree.worktreePath)).size !==
      sources.filter(source => source.worktree).length) throw new Error('Team sources must use independent worktrees.');
  checkPersistedOwnership(engine, repoPath, sources, options);
  for (const source of sources) await checkSource(engine, repoPath, source, options.protectedPaths);
  const codeSources = sources.filter(source => source.commitSha);
  const summary = eligibility.artifactInputs.map(artifact => `${artifact.id}: ${artifact.summary}`).join('\n\n').slice(0, 65536);
  if (!codeSources.length) return { ok: true, reportOnly: true, summary, artifactInputs: eligibility.artifactInputs };
  if (typeof options.onCheckpoint !== 'function') throw new Error('Code merging requires an awaited onCheckpoint persistence callback.');
  const baseSha = await selectBase(repoPath, codeSources, options.baseRef);
  const root = engine._worktreeRoot();
  if (!path.isAbsolute(root) || fs.realpathSync(root) !== root) throw new Error('The managed worktree root is not canonical.');
  const slug = `task-${randomUUID()}`;
  const worktree = { worktreePath: path.join(root, slug), branchName: `nightshift/${slug}`, baseSha };
  const sourceCommits = codeSources.map(source => ({ id: source.id, commitSha: source.commitSha }));
  const completedSourceIds = [];
  async function checkpoint(phase, details = {}) {
    try {
      const result = await options.onCheckpoint(structuredClone({ phase, worktree, sourceCommits, completedSourceIds, ...details }));
      if (result === false || result?.ok === false) throw new Error(result?.error || 'Team merge checkpoint could not be persisted.');
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      error.worktree = structuredClone(worktree);
      error.sourceCommits = structuredClone(sourceCommits);
      error.checkpointPhase = phase;
      throw error;
    }
  }
  async function needsHuman(reason) {
    let conflicts = [];
    try {
      conflicts = [...new Set((await git(worktree.worktreePath, ['diff', '--name-only', '--diff-filter=U', '-z']))
        .split('\0').filter(Boolean))];
    } catch (error) {
      reason = `${reason}\nConflict inspection was blocked: ${error.message}`;
    }
    const result = { ok: false, status: 'needs_human', worktree, sourceCommits, completedSourceIds: [...completedSourceIds],
      conflicts, reason: redactSecrets(reason), summary };
    await checkpoint(conflicts.length ? 'conflict' : 'needs_human', { conflicts, reason: result.reason });
    return result;
  }
  async function checkDestination(expectedSha, stagedTree) {
    if (typeof engine._checkWorktree === 'function') await engine._checkWorktree(repoPath, worktree);
    if ((await git(worktree.worktreePath, ['symbolic-ref', 'HEAD'])).trim() !== `refs/heads/${worktree.branchName}` ||
        (await git(worktree.worktreePath, ['rev-parse', 'HEAD'])).trim() !== expectedSha ||
        !(await isAncestor(repoPath, baseSha, expectedSha))) {
      throw new Error('The team merge destination branch or starting commit changed.');
    }
    if (stagedTree) {
      if ((await git(worktree.worktreePath, ['write-tree'])).trim() !== stagedTree ||
          (await git(worktree.worktreePath, ['diff', '--name-only', '--no-ext-diff', '--no-textconv'])).trim()) {
        throw new Error('The staged team merge changed before commit authorization.');
      }
    } else if ((await git(worktree.worktreePath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])).trim()) {
      throw new Error('The team merge destination contains unexpected local changes.');
    }
  }
  await checkpoint('before_create');
  try {
    await git(repoPath, ['worktree', 'add', '-b', worktree.branchName, worktree.worktreePath, baseSha]);
  } catch (error) {
    error.worktree = structuredClone(worktree);
    throw error;
  }
  if (options.onWorktree) {
    try {
      const result = await options.onWorktree(structuredClone(worktree));
      if (result === false || result?.ok === false) throw new Error(result?.error || 'The new team worktree could not be persisted.');
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      error.worktree = structuredClone(worktree);
      throw error;
    }
  }
  await checkpoint('worktree_created');
  let expectedSha = baseSha;
  for (const source of codeSources) {
    await checkpoint('before_merge', { sourceId: source.id });
    checkPersistedOwnership(engine, repoPath, sources, options);
    await checkSource(engine, repoPath, source, options.protectedPaths);
    try {
      await checkDestination(expectedSha);
    } catch (error) {
      return needsHuman(error.message);
    }
    const previousSha = expectedSha;
    if (!(await isAncestor(repoPath, source.commitSha, previousSha))) {
      try {
        await git(worktree.worktreePath, ['merge', '--no-ff', '--no-commit', '--no-autostash', '--no-overwrite-ignore',
          '--no-rerere-autoupdate', source.commitSha]);
      } catch (error) {
        return needsHuman(error.stderr || error.message);
      }
      const mergedTree = (await git(worktree.worktreePath, ['write-tree'])).trim();
      await checkpoint('before_commit', { sourceId: source.id, mergedTree });
      try {
        await checkDestination(previousSha, mergedTree);
        await git(worktree.worktreePath, ['commit', '-m', formatCommitMessage(options, source)]);
      } catch (error) {
        return needsHuman(error.stderr || error.message);
      }
      const currentSha = (await git(worktree.worktreePath, ['rev-parse', 'HEAD'])).trim();
      if ((await git(worktree.worktreePath, ['symbolic-ref', 'HEAD'])).trim() !== `refs/heads/${worktree.branchName}` ||
          (await git(worktree.worktreePath, ['rev-parse', 'HEAD^{tree}'])).trim() !== mergedTree ||
          (await git(worktree.worktreePath, ['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])).trim() ||
          !(await isAncestor(repoPath, previousSha, currentSha)) || !(await isAncestor(repoPath, source.commitSha, currentSha))) {
        return needsHuman('The merge or a Git hook changed the verified tree, branch or ancestry.');
      }
    }
    completedSourceIds.push(source.id);
    expectedSha = (await git(worktree.worktreePath, ['rev-parse', 'HEAD'])).trim();
    await checkpoint('source_merged', { sourceId: source.id, commitSha: expectedSha });
  }
  const commitSha = (await git(worktree.worktreePath, ['rev-parse', 'HEAD'])).trim();
  if (!(await isAncestor(repoPath, baseSha, commitSha))) return needsHuman('The final commit no longer contains the team starting commit.');
  await checkpoint('complete', { commitSha });
  return { ok: true, worktree, commitSha, sourceCommits, summary, artifactInputs: eligibility.artifactInputs,
    branchName: worktree.branchName, worktreePath: worktree.worktreePath, baseSha };
}

async function mergeTeamResults(engine, repoPath, inputSources, options = {}) {
  return mergeExecution.run({ signal: options.signal, onProcess: options.onProcess },
    () => mergeTeamResultsInternal(engine, repoPath, inputSources, options));
}

module.exports = { mergeTeamResults };
