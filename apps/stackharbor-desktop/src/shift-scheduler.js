'use strict';

const { randomUUID } = require('node:crypto');
const { getDeadline, getQueueEligibility, dependencyIds } = require('./renderer/local-shift');
const { hasScopeConflict } = require('./renderer/task-scope');
const { createReport } = require('./renderer/review-tools');
const { redactReport, redactSecrets } = require('./renderer/privacy');
const { sampleResources } = require('./diagnostics');
const { preflight } = require('./preflight');
const { resolveDependencyBase } = require('./dependency-base');
const { readActiveScope } = require('./conflicts');
const { saveReport } = require('./shift-history');
const { prepareShiftPlan, appendRound } = require('./shift-plan');
const { getTeamEligibility } = require('./team-plan');
const { compileRolePolicy, assertPolicyCurrent } = require('./team-store');
const { prepareTeamQueue } = require('./team-preparation');

const statusMeta = {
  queued: { label: '排队中' }, cooling_down: { label: '限流退避' }, ready_for_review: { label: '全绿待验收' },
  needs_human: { label: '需人工介入' }, budget_halted: { label: '历史中断' }, approved: { label: '已本地验收' },
  merged: { label: '已合入本地' }, published: { label: '已创建 PR' }, discarded: { label: '已丢弃' },
};

function addLog(task, type, message) {
  if (!message) return;
  task.logs ??= [];
  task.logs.push({ type, ts: new Date().toTimeString().slice(0, 8), msg: redactSecrets(message) });
  if (task.logs.length > 250) task.logs.splice(0, task.logs.length - 250);
}

function beginRecord(run, startedAt) {
  const { task, provider, verifyOnly } = run;
  const id = randomUUID();
  run.record = {
    id, runId: id, taskId: task.id, shiftStartedAt: task.shiftStartedAt, startedAt, finishedAt: null,
    requirementId: task.requirementId ?? null, requirementVersion: task.requirementVersion ?? null,
    conversationId: task.conversationId ?? null, provider, model: task.model, verifyOnly,
    projectContext: verifyOnly ? null : structuredClone(task.projectContext ?? null),
    status: 'running', attempt: task.attempt, baseSha: task.worktree?.baseSha ?? null,
    worktree: structuredClone(task.worktree ?? null),
    ...(task.roleAuthorization ? { roleSnapshot: structuredClone(task.roleAuthorization) } : {}),
    ...(task.collaborationId ? { collaborationId: task.collaborationId, stepId: task.stepId, parentTaskId: task.parentTaskId } : {}),
  };
  task.runs ??= [];
  task.runs.push(run.record);
}

function createShiftScheduler({ engine, dispatchGuard, send, isOnline, trackOperation }) {
  let current = null;

  function start(snapshot, options = {}) {
    if (current) throw new Error('上一批次尚未结束');
    const state = structuredClone(snapshot);
    const { repo, queue } = state.repositories[state.selectedRepo];
    if (!queue.shiftActive || !Number.isFinite(queue.shiftStartedAt)) throw new Error('缺少有效的执行状态');
    const { tasks, index: taskIndex, dates } = prepareShiftPlan(queue, options);
    const templates = dates.length > 1 ? structuredClone(tasks.filter(task => !task.parentTaskId)) : null;
    let scopedTasks = tasks;
    let awaitingStart = dates.length > 0;
    let completedRound = false;
    const grant = structuredClone(options.fallbackGrant);
    const authorized = new Set(grant?.tasks);
    const runs = new Map();
    const blockedProviders = new Set();
    const failures = new Map();
    let deadline = getDeadline(queue.stopTime, new Date(queue.shiftStartedAt));
    let paused = false;
    let saveError = '';
    let ending = '';
    let resourceNotice = '';
    let resourceLimit = 0;
    let offlineSince = null;
    let reconnectAttempts = 0;
    let nextSample = 0;
    let sampling = false;
    let nextPoll = 0;
    let polling = false;
    let logTimer;

    function notify(message = '') {
      clearTimeout(logTimer);
      logTimer = null;
      const schedule = awaitingStart && queue.shiftActive && !ending
        ? { mode: options.schedule.mode, nextAt: dates[0], remaining: dates.length, paused } : null;
      send({ type: 'shift_snapshot', snapshot: structuredClone(state), paused, saveError, message, resourceNotice,
        schedule, selectedTaskIds: scopedTasks.map(task => task.id) });
    }

    // The state store writes synchronously. Never give the guard a live, mutable queue.
    function persist() {
      if (saveError) return false;
      try {
        const saved = structuredClone(state);
        const result = engine.saveState(saved);
        if (!result.ok) throw new Error(result.error || '保存失败');
        dispatchGuard.observeSave(saved, awaitingStart ? [] : scopedTasks.map(task => task.id));
        return true;
      } catch (error) {
        saveError = redactSecrets(error.message) || '保存失败';
        dispatchGuard.observeSave(null);
        return false;
      }
    }

    function finish(message, allowRepeat = false) {
      ending = message;
      if (runs.size || saveError) return notify();
      if (awaitingStart) return closeShift(message);
      queue.rateLimited = false;
      queue.lastShiftReport = redactReport(createReport({ ...queue, tasks: scopedTasks }, repo.name, statusMeta));
      for (const row of queue.lastShiftReport.rows) {
        const records = taskIndex.get(row.id)?.runs?.filter(record => record.shiftStartedAt === queue.shiftStartedAt);
        if (!records?.length) continue;
        const { requirementId, requirementVersion, conversationId, runId } = records.at(-1);
        Object.assign(row, redactReport({ requirementId, requirementVersion, conversationId, runId,
          runIds: records.map(record => record.runId) }));
      }
      if (allowRepeat && dates.length && !blockedProviders.size &&
          scopedTasks.every(task => task.status === 'ready_for_review') && dates[0] > Date.now()) {
        completedRound = awaitingStart = true;
        resourceLimit = nextSample = 0;
        resourceNotice = ending = '';
        if (!persist()) { ending = '保存失败，已停止后续计划。'; return notify(); }
        return notify(archiveReport('本轮已结束，等待下次执行。'));
      }
      closeShift(message);
    }

    function archiveReport(message) {
      if (queue.lastShiftReport.rows.length) {
        try { saveReport(engine.userDataDir, repo.repoPath, queue.lastShiftReport); }
        catch (error) { message += ` 报告归档失败：${redactSecrets(error.message)}`; }
      }
      return message;
    }

    function closeShift(message) {
      queue.shiftActive = false;
      if (!persist()) {
        queue.shiftActive = true;
        return notify();
      }
      clearInterval(timer);
      engine.off('event', handleEvent);
      dispatchGuard.stop();
      current = null;
      paused = false;
      resourceNotice = '';
      notify(awaitingStart ? message : archiveReport(message));
    }

    function stop(message = '已停止执行，剩余任务已保留。') {
      if (!ending) {
        ending = message || '已停止执行。';
        for (const run of runs.values()) run.canceled = true;
        for (const task of scopedTasks.filter(task => !awaitingStart && task.status === 'cooling_down')) {
          task.status = 'needs_human';
          task.reason = '限流退避已取消，可手动重新入队。';
        }
        engine.stopAll();
        if (!runs.size) finish(ending);
        else { persist(); notify('正在停止执行。'); }
      }
      return Promise.allSettled([...runs.values()].map(run => run.completion));
    }

    function stopTask(taskId) {
      if (awaitingStart || !scopedTasks.includes(taskIndex.get(taskId))) return false;
      const run = runs.get(taskId);
      const task = taskIndex.get(taskId);
      if (task?.teamMerge && task.collaborationId) {
        const members = scopedTasks.filter(candidate => candidate.collaborationId === task.collaborationId);
        let stopped = false;
        for (const member of members) {
          const active = runs.get(member.id);
          if (active) {
            active.canceled = true;
            if (!active.pending) engine.stopTask(member.id);
            stopped = true;
          } else if (['queued', 'cooling_down'].includes(member.status)) {
            member.status = 'needs_human';
            member.reason = '团队执行已停止，保留已完成成果和未执行步骤。';
            stopped = true;
          }
        }
        if (stopped) { persist(); notify('正在停止此团队，不影响其他任务。'); tick(); }
        return stopped;
      }
      if (!run && task?.status === 'cooling_down') {
        task.status = 'needs_human';
        task.reason = '已取消退避，请人工核对后重新入队。';
        persist();
        notify();
        tick();
        return true;
      }
      if (!run || run.canceled) return false;
      run.canceled = true;
      if (!run.pending) engine.stopTask(taskId);
      return true;
    }

    function handleEvent(event) {
      if (['cost', 'review_cost'].includes(event.type)) return;
      const run = runs.get(event.taskId);
      if (!run || run.pending || (event.runId && event.runId !== run.record.id) ||
          (event.dispatchId && event.dispatchId !== run.dispatchId)) return;
      const { task } = run;
      if (event.sideEffects) { task.sideEffects = true; run.record.sideEffects = true; }
      if (event.type === 'team_checkpoint' && event.checkpoint) {
        task.teamCheckpoint = redactReport(event.checkpoint);
        run.record.teamCheckpoint = structuredClone(task.teamCheckpoint);
        if (event.checkpoint.conflicts) task.conflicts = [...event.checkpoint.conflicts];
      }
      const checkpoint = { worktree_created: '隔离目录已创建', agent_started: 'AI 执行中', verify_started: '执行门禁中' }[event.type];
      if (checkpoint) task.checkpoint = checkpoint;
      if (event.worktree) {
        task.worktree = event.worktree;
        task.branch = event.worktree.branchName;
        run.record.worktree = structuredClone(event.worktree);
        run.record.baseSha = event.worktree.baseSha;
      }
      if (event.sessionId) task.sessionId = event.sessionId;
      if (event.type === 'process_started') {
        task.processInfo = { pid: event.pid, pgid: event.pgid, phase: event.phase };
        task.checkpoint = { agent: 'AI 执行中', verify: '门禁执行中', baseline: '基线检查中', review: '交叉审查中' }[event.phase] || task.checkpoint;
      }
      if (event.type === 'process_finished') delete task.processInfo;
      if (event.type === 'agent_started' && !run.verifyOnly) {
        if (run.startedAgent) {
          if (!(event.attempt > task.attempt)) return;
          const now = Date.now();
          Object.assign(run.record, { status: 'failed', finishedAt: now, failureKind: 'verify', reason: '独立门禁未通过，自动重试。' });
          beginRecord(run, now);
          run.record.autoRepair = true;
        }
        run.startedAgent = true;
        run.record.attempt = event.attempt;
        task.attempt = event.attempt;
        task.status = 'running';
      }
      if (event.type === 'verify_started') run.record.status = task.status = 'verifying';
      const type = event.phase === 'verify' || event.type === 'verify_started' ? 'verify' : event.type === 'stdout' ? 'tool' : 'text';
      addLog(task, type, event.message);
      if (['stdout', 'stderr'].includes(event.type)) logTimer ??= setTimeout(notify, 200);
      else { persist(); notify(); }
    }

    function scheduleFallback(run, result) {
      const { task } = run;
      const shift = queue.shiftStartedAt;
      if (!authorized.has(task.id) || ending || paused || saveError || run.canceled ||
          shift === grant.beforeShift || (grant.shift && grant.shift !== shift) || !((grant.used || 0) < grant.limit)) return false;
      const limited = result.status === 'cooling_down' && (!result.failureKind || result.failureKind === 'rate_limit');
      const unavailable = result.status === 'needs_human' && result.failureKind === 'service';
      if ((!limited && !unavailable) || task.provider !== 'claude' || !task.worktree ||
          result.sideEffects || task.sideEffects ||
          result.canceled || result.deferred || result.commitSha ||
          result.guard?.ok === false || result.verifyPassed != null || result.gateResults?.length || result.verifyOutput) return false;
      let fallbackPolicy;
      if (task.roleId) {
        try {
          fallbackPolicy = compileRolePolicy(engine.userDataDir, repo.repoPath,
            { roleId: task.roleId, roleVersion: task.roleVersion, provider: grant.provider, model: grant.model },
            { provider: grant.provider, model: grant.model });
        } catch { return false; }
      }
      const cooldownUntil = Date.now() + grant.seconds * 1000;
      if (!(cooldownUntil < deadline) || blockedProviders.has(grant.provider) ||
          (grant.provider === task.provider && grant.model === task.model)) return false;
      authorized.delete(task.id);
      grant.used = (grant.used || 0) + 1;
      const cause = limited ? '限流' : '服务不可用';
      Object.assign(task, {
        status: 'cooling_down', cooldownUntil, fallbackShiftStartedAt: shift,
        provider: grant.provider, model: grant.model, sessionId: '',
        ...(fallbackPolicy ? { roleAuthorization: fallbackPolicy } : {}),
        feedback: redactSecrets([task.feedback, `Claude 因${cause}停止。请先检查当前 Worktree 的已有改动，再继续原任务；保留原门禁及保护规则。`].filter(Boolean).join('\n')),
        reason: `Claude ${cause}，${grant.seconds} 秒后由调度器复核备用模型 ${grant.provider}/${grant.model}（本批次 ${grant.used}/${grant.limit}）。`,
      });
      return true;
    }

    function applyResult(run, result) {
      const { task, provider } = run;
      delete task.verifyOnly;
      Object.assign(task, {
        status: ({ pr_ready: 'ready_for_review', canceled: 'needs_human' })[result.status] || result.status,
        reason: redactSecrets(result.reason), failureKind: result.failureKind || '',
        checkpoint: result.commitSha ? '已生成隔离提交' : `结束前阶段：${task.checkpoint || '未记录'}`,
        gateResults: redactReport(result.gateResults || []), reviewResults: redactReport(result.reviewResults || []),
        commitSha: result.commitSha, diffs: result.diffs,
        verifyTail: redactSecrets(result.verifyOutput), aiSummary: result.summary ? [redactSecrets(result.summary)] : [],
        verify: { test: result.verifyPassed == null ? 'pending' : result.verifyPassed ? 'pass' : 'fail',
          diffGuard: result.guard ? (result.guard.ok ? 'pass' : 'fail') : 'pending' },
        ...(result.roleSnapshot ? { roleSnapshot: result.roleSnapshot } : {}),
        ...(result.artifact ? { artifact: result.artifact } : {}),
        ...(result.reportOnly ? { reportOnly: true } : {}),
        ...(result.inputCommitSha ? { inputCommitSha: result.inputCommitSha } : {}),
        ...(result.sideEffects ? { sideEffects: true } : {}),
      });
      if (!run.verifyOnly) {
        task.sessionId = result.sessionId;
        task.attempt = result.attempt ?? task.attempt;
        failures.set(provider, result.failureKind ? (failures.get(provider) || 0) + 1 : 0);
        if (['auth', 'missing', 'proxy', 'service', 'network'].includes(result.failureKind) || failures.get(provider) >= 3) {
          blockedProviders.add(provider);
          notify(`${provider} 已暂停分发任务：${task.reason || result.failureKind}。处理后重新开始执行。`);
        }
        if (scheduleFallback(run, result)) return;
      }
      if (task.status !== 'cooling_down') return;
      if (task.sideEffects || result.sideEffects) {
        task.status = 'needs_human';
        task.reason = '该角色已请求可能产生副作用的工具；请核对结果后手动恢复，不会自动退避重放。';
        return;
      }
      task.rateRetries = (task.rateRetries || 0) + 1;
      if (task.rateRetries > 2 || ending || run.canceled || run.verifyOnly) {
        task.status = 'needs_human';
        task.reason = task.rateRetries > 2 ? '两次退避后仍被限流，请稍后手动重试。' : '任务已停止，未继续退避。';
      } else {
        const seconds = task.rateRetries === 1 ? 60 : 120;
        task.cooldownUntil = Date.now() + seconds * 1000;
        task.reason += `，${seconds} 秒后重试。`;
      }
    }

    async function execute(run, eligibility) {
      const { task, verifyOnly, provider } = run;
      const previous = { status: task.status, shiftStartedAt: task.shiftStartedAt };
      try {
        let baseRef = eligibility.baseRef;
        if (eligibility.baseRefs && !task.teamMerge && !eligibility.teamBaseRefs) {
          baseRef = await resolveDependencyBase(repo.repoPath, eligibility.baseRefs);
          if (task.worktree && task.worktree.baseSha !== baseRef) throw new Error('前置提交已变化，不能直接复用旧工作区，请人工核对。');
        }
        if (!task.worktree) task.baseBranch = repo.branch;
        Object.assign(task, { status: 'running', reason: '', commitSha: '', duration: '—', checkpoint: '准备执行' });
        queue.selectedMonitorRunId = task.id;
        task.shiftStartedAt = queue.shiftStartedAt;
        if (task.roleAuthorization) assertPolicyCurrent(engine.userDataDir, task.roleAuthorization);
        if (task.parentTaskId || task.teamMerge) {
          task.codeSourceIds = [...new Set(dependencyIds(task).flatMap(identifier => {
            const dependency = taskIndex.get(identifier);
            return dependency ? [...(dependency.commitSha ? [dependency.id] : []), ...(dependency.codeSourceIds || [])] : [];
          }))];
        }
        if (eligibility.artifactInputs?.length) {
          task.handoffs ??= [];
          const inputs = eligibility.artifactInputs.map(artifact => {
            const identifier = `${artifact.id || artifact.taskId}:${task.id}:${queue.shiftStartedAt}`;
            let handoff = task.handoffs.find(entry => entry.id === identifier);
            if (!handoff) {
              handoff = { id: identifier, sourceTaskId: artifact.taskId || artifact.id, targetTaskId: task.id,
                artifactId: artifact.artifactId || artifact.id, state: 'reserved', createdAt: Date.now() };
              task.handoffs.push(handoff);
            }
            if (handoff.state === 'running' || handoff.state === 'uncertain') throw new Error('交接的上一次派发结果不确定，请先核对现场。');
            return artifact;
          });
          task.artifactInputs = inputs;
        }
        beginRecord(run, run.started);
        run.dispatchId = run.record.id;
        if (ending || run.canceled || paused || saveError || !isOnline() || offlineSince !== null || Date.now() >= deadline ||
            (!verifyOnly && blockedProviders.has(provider)) || !persist()) {
          Object.assign(task, previous, { checkpoint: '未启动', reason: run.canceled ? '已取消任务分发' : '未启动 CLI，保留任务。' });
          if (run.canceled) task.status = 'needs_human';
          return;
        }
        run.pending = false;
        for (const handoff of task.handoffs || []) if (handoff.state === 'reserved') handoff.state = 'running';
        if (task.handoffs?.length && !persist()) throw new Error('交接状态保存失败，未启动角色。');
        if (previous.shiftStartedAt !== queue.shiftStartedAt) {
          // Previous acceptance evidence belongs to the archived run, not the new changes.
          delete task.visual;
          delete task.conclusion;
        }
        notify();
        const result = await dispatchGuard.run(engine, {
          id: task.id, runId: run.record.id, title: task.title, prompt: task.prompt, runtime: provider, model: task.model, feedback: task.feedback,
          timeoutMin: task.timeoutMin, attempt: task.attempt, retries: task.retries, worktree: task.worktree, sessionId: task.sessionId,
          verifyOnly, processInfo: task.processInfo,
          roleId: task.roleId, roleVersion: task.roleVersion, teamMerge: task.teamMerge, collaborationId: task.collaborationId,
          parentTaskId: task.parentTaskId, artifactInputs: task.artifactInputs, stepId: task.stepId,
          teamCheckpoint: task.teamCheckpoint,
          teamGrantVersion: task.teamGrantVersion,
          baseRef: baseRef || (repo.branch === 'HEAD' ? 'HEAD' : `refs/heads/${repo.branch}`),
        }, { repoPath: repo.repoPath, verifyCmd: task.verifyCmd || queue.verifyCmd, protectedPaths: queue.protectedPaths || [],
          gates: queue.gates, baselineEnabled: queue.baselineEnabled, crossReview: queue.crossReview,
          developmentRules: task.developmentRules || '', projectContext: run.record.projectContext,
          ...(task.roleId ? { onRoleCheckpoint: () => {
            if (run.canceled || ending || saveError || !persist()) throw new Error('角色执行检查点未保存或运行已停止。');
          } } : {}),
          ...(task.teamMerge || eligibility.teamBaseRefs ? {
            teamSources: (task.mergeSourceIds || task.codeSourceIds || dependencyIds(task)).map(identifier => taskIndex.get(identifier)).filter(Boolean),
            integrationVerification: task.teamMerge === true,
            onTeamCheckpoint: () => {
              if (run.canceled || ending || saveError || !persist()) throw new Error('协作检查点未保存或执行已停止。');
            },
          } : {}),
        });
        if (result.deferred) {
          run.pending = true;
          deadline = Date.now();
          Object.assign(task, previous, { checkpoint: '未启动', reason: result.reason });
          return;
        }
        applyResult(run, result);
        for (const handoff of task.handoffs || []) if (handoff.state === 'running') {
          handoff.state = result.status === 'pr_ready' ? 'completed' : 'uncertain';
          handoff.finishedAt = Date.now();
          handoff.reason = redactSecrets(result.reason || '');
        }
        Object.assign(run.record, {
          baseSha: result.baseSha || run.record.baseSha, commitSha: result.commitSha || null,
          attempt: task.attempt, reason: redactSecrets(result.reason) || task.reason,
          failureKind: task.failureKind, summary: task.aiSummary[0] || '', verify: task.verify,
          changedFiles: redactReport(result.changedFiles || result.diffs?.map(diff => diff.file) || []),
          ...(task.artifact ? { artifact: task.artifact } : {}), ...(task.handoffs ? { handoffs: task.handoffs } : {}),
        });
        addLog(task, 'verify', task.reason || '门禁与差异检查通过，已保存隔离提交。');
      } catch (error) {
        task.status = 'needs_human';
        task.reason = redactSecrets(error.message);
        if (error.worktree) {
          try { engine.getWorktreePath(repo.repoPath, error.worktree); task.worktree = error.worktree; }
          catch { /* 未成功创建的工作区保留在 teamCheckpoint 意图中。 */ }
        }
        for (const handoff of task.handoffs || []) if (handoff.state === 'running') handoff.state = 'uncertain';
        if (!run.pending) delete task.verifyOnly;
        addLog(task, 'verify', task.reason);
      } finally {
        runs.delete(task.id);
        task.finishedAt = Date.now();
        if (run.pending && run.record) task.runs.pop();
        if (!run.pending) {
          run.record.finishedAt = task.finishedAt;
          run.record.status = task.status;
          run.record.reason ??= task.reason;
        }
        const elapsed = task.finishedAt - run.started;
        task.duration = `${Math.floor(elapsed / 60000)}m ${Math.floor(elapsed / 1000) % 60}s`;
        queue.rateLimited = scopedTasks.some(candidate => candidate.status === 'cooling_down' && candidate.cooldownUntil > Date.now());
        persist();
        notify(task.verify?.diffGuard === 'fail' ? `归栈 红线拦截：#${task.id} ${task.reason}` : '');
        tick();
      }
    }

    async function pollScopes() {
      polling = true;
      nextPoll = Date.now() + 5000;
      await Promise.all([...runs.values()].map(async run => {
        const { id, worktree } = run.task;
        if (!worktree) return;
        try {
          const files = await readActiveScope(engine, repo.repoPath, id, worktree);
          if (run.task.worktree === worktree) run.scope = { worktree, files };
        } catch { /* Git 短暂不可读时沿用上次有效范围。 */ }
      }));
      polling = false;
      if (!queue.shiftActive || ending) return;
      const active = activeScopes();
      for (const [index, task] of active.entries()) {
        const other = active.slice(index + 1).find(candidate => hasScopeConflict(task, [candidate]));
        if (other) notify(`在途任务 #${task.id} 与 #${other.id} 文件重叠，相关新任务暂缓执行。`);
      }
    }

    function activeScopes() {
      return [...runs.values()].map(({ task, scope }) => scope && scope.worktree === task.worktree
        ? { ...task, changedFiles: [...(task.changedFiles || []), ...scope.files] } : task);
    }

    async function sample(waiting) {
      sampling = true;
      const disconnectedAt = offlineSince;
      try {
        if (disconnectedAt !== null) {
          const commands = queue.gates?.length ? queue.gates.map(stage => stage.command) : waiting.map(task => task.verifyCmd || queue.verifyCmd);
          const providers = [...new Set(waiting.filter(task => !task.verifyOnly).map(task => task.provider))];
          const check = await preflight({ ...repo, providers, verifyCmd: [...new Set(commands)].join('\n') });
          if (check.errors.length || check.warnings.length) throw new Error([...check.errors, ...check.warnings].join('；'));
          const saved = (await engine.loadState())?.repositories?.[repo.repoPath]?.queue;
          const savedTasks = new Map(saved?.tasks.map(task => [task.id, task]));
          if (!saved?.shiftActive || saved.shiftStartedAt !== queue.shiftStartedAt || waiting.some(task => {
            const prior = savedTasks.get(task.id);
            return prior?.status !== task.status || prior.attempt !== task.attempt;
          })) throw new Error('恢复时队列与已保存的执行记录不一致，暂停分发任务');
        }
        const result = await sampleResources(engine);
        if (!queue.shiftActive || ending || !isOnline() || disconnectedAt !== offlineSince) return;
        offlineSince = null;
        reconnectAttempts = 0;
        nextSample = Date.now() + 15000;
        resourceLimit = result.limit;
        resourceNotice = result.limit < queue.maxConcurrency ? `${result.reason} · 当前并发上限 ${result.limit}` : '';
        notify();
        tick();
      } catch (error) {
        if (!queue.shiftActive || ending || disconnectedAt !== offlineSince) return;
        resourceLimit = 0;
        if (++reconnectAttempts >= 5) { paused = true; reconnectAttempts = 0; }
        nextSample = Date.now() + 5000 * (2 ** reconnectAttempts);
        resourceNotice = `${redactSecrets(error.message)} · ${paused ? '请检查后从菜单栏恢复' : '等待复查'}`;
        notify();
      } finally { sampling = false; }
    }

    function tick() {
      if (!queue.shiftActive) return;
      if (ending) return runs.size || saveError ? undefined : finish(ending);
      const now = Date.now();
      if (awaitingStart) {
        if (now < dates[0]) return;
        // Allow normal interval jitter, never replay a suspended or missed slot.
        if (paused || saveError || now - dates[0] > 2000 || !isOnline()) return finish('已错过计划时间或设备不可用，计划终止，不自动补跑。');
        deadline = getDeadline(queue.stopTime, new Date(dates[0]));
        if (now >= deadline) return finish('已过停止接单时间，计划终止。');
        try {
          if (completedRound) {
            scopedTasks = appendRound(queue, templates, taskIndex);
            if (scopedTasks.some(task => task.teamPlan)) {
              const selectedTaskIds = scopedTasks.map(task => task.id);
              const next = prepareTeamQueue(engine.userDataDir, repo.repoPath, queue, { selectedTaskIds });
              taskIndex.clear();
              for (const task of queue.tasks) taskIndex.set(task.id, task);
              const selected = new Set(next.selectedTaskIds);
              scopedTasks = queue.tasks.filter(task => selected.has(task.id));
            }
          }
        } catch (error) { return finish(error.message); }
        queue.shiftStartedAt = dates.shift();
        awaitingStart = false;
        if (!persist()) { ending = '保存失败，计划终止。'; return notify(); }
        notify();
      }
      if (runs.size && !polling && now >= nextPoll) pollScopes();
      if (saveError) return;
      if (now >= deadline) return runs.size ? undefined : finish('已到停止接单时间，正在排队的任务留待下次。');
      if (paused) return;
      const waiting = scopedTasks.filter(task => ['queued', 'cooling_down'].includes(task.status));
      if (!waiting.length && !runs.size) return finish('本批次已结束，请前往交付中心。', true);
      if (!isOnline()) {
        if (offlineSince === null) {
          offlineSince = now;
          resourceLimit = nextSample = 0;
          resourceNotice = '设备离线，暂停分发新任务。在途任务不会自动重跑。';
          notify();
        }
        if (!runs.size && now - offlineSince >= 30 * 60000) finish('离线超过 30 分钟，已保留队列。');
        return;
      }
      if (offlineSince !== null && runs.size) return;
      if (!sampling && now >= nextSample) sample(waiting);
      if (!resourceLimit) return;
      let cooldown = false;
      for (const task of waiting) {
        if (runs.size >= Math.min(queue.maxConcurrency, resourceLimit, options.globalLimit ?? Infinity)) break;
        const verifyOnly = task.verifyOnly === true;
        if (runs.has(task.id) || (!verifyOnly && blockedProviders.has(task.provider))) continue;
        const eligibility = task.teamMerge || task.parentTaskId ? getTeamEligibility(task, taskIndex, now) : getQueueEligibility(task, taskIndex, now);
        cooldown ||= Boolean(eligibility.waiting);
        const competingTasks = activeScopes().filter(other => !task.collaborationId || task.collaborationId !== other.collaborationId);
        if (!eligibility.ready || hasScopeConflict(task, competingTasks)) continue;
        // Claim a slot before trackOperation or dependency resolution can yield.
        const run = { task, verifyOnly, provider: task.provider, pending: true, started: now };
        runs.set(task.id, run);
        run.completion = trackOperation(() => execute(run, eligibility));
      }
      if (runs.size || cooldown) return;
      finish(blockedProviders.size ? `${[...blockedProviders].join('、')} 异常暂停，剩余任务已保留。`
        : '已停止分发任务：剩余任务的前置任务未通过，请先处理前置任务。');
    }

    function retrySave() {
      if (!saveError) return true;
      saveError = '';
      if (ending && !runs.size) finish(ending);
      else {
        persist();
        notify();
        tick();
      }
      return !saveError;
    }

    current = {
      state, stop, stopTask, retrySave,
      pause() { paused = true; notify(awaitingStart ? '计划暂停，错过时间不补跑。' : '已暂停分发任务，在途任务继续执行。'); },
      resume() {
        if (awaitingStart && paused && Date.now() >= dates[0]) return finish('已错过计划时间，不自动补跑。');
        paused = false; notify(); tick();
      },
      controlSchedule(action) {
        if (!awaitingStart || ending || !['pause', 'resume', 'cancel'].includes(action)) return false;
        if (action === 'cancel') finish('已取消等待计划，保留任务。');
        else current[action]();
        return true;
      },
    };
    engine.on('event', handleEvent);
    const timer = setInterval(tick, 1000);
    timer.unref();
    persist();
    notify();
    tick();
  }

  return {
    start, snapshot: () => current ? structuredClone(current.state) : null,
    controlSchedule: action => current?.controlSchedule(action) ?? false,
    pause: () => current?.pause(), resume: () => current?.resume(), stop: message => current?.stop(message),
    stopTask: taskId => current?.stopTask(taskId), retrySave: () => current?.retrySave(),
  };
}

module.exports = { createShiftScheduler };
