'use strict';

const { getDeadline, checkDependencies } = require('./renderer/local-shift');
const { redactSecrets } = require('./renderer/privacy');

async function prepareBatch(snapshot, paths, limit, preflight, now = Date.now()) {
  if (![1, 2, 3].includes(limit) || !Array.isArray(paths) || !paths.length || new Set(paths).size !== paths.length) {
    throw new Error('请选择不同的项目及 1–3 个全局执行槽位');
  }
  const plans = [];
  for (const repoPath of paths) {
    const profile = snapshot.repositories[repoPath];
    if (!profile || profile.repo?.repoPath !== repoPath) throw new Error('请先打开并保存所选仓库');
    const { repo, queue } = profile;
    const waiting = queue.tasks.filter(task => task.status === 'queued');
    if (!waiting.length || queue.shiftActive || queue.tasks.some(task => ['running', 'verifying', 'cooling_down'].includes(task.status))) {
      throw new Error(`${repo.name}：需要待执行任务，且不能含未结束的上一批次任务`);
    }
    const dependencyIssue = checkDependencies(queue.tasks);
    if (dependencyIssue) throw new Error(`${repo.name}：${dependencyIssue}`);
    const deadline = getDeadline(queue.stopTime, new Date(now));
    if (!Number.isFinite(deadline)) throw new Error(`${repo.name}：截止时间无效`);
    const agents = waiting.filter(task => !task.verifyOnly);
    const providers = new Set(agents.map(task => task.provider));
    if (agents.length && queue.crossReview?.enabled) providers.add(queue.crossReview.provider || 'claude');
    const commands = queue.gates?.length ? queue.gates.map(stage => stage.command) : [...new Set(waiting.map(task => task.verifyCmd || queue.verifyCmd))];
    if (commands.some(command => !command?.trim())) throw new Error(`${repo.name}：门禁命令为空`);
    const config = { ...repo, providers: [...providers], verifyCmd: commands.join('\n') };
    const { errors, warnings } = await preflight(config);
    if (errors.length) throw new Error(`${repo.name}：${errors.join('；')}`);
    const notes = [...warnings];
    if (queue.crossReview?.enabled) notes.push(`交叉审查 ${queue.crossReview.provider || 'claude'}/${queue.crossReview.model || 'CLI 默认模型'}`);
    plans.push({ config, deadline, globalLimit: limit,
      detail: [repoPath, `${repo.branch} · ${waiting.length} 单 · ${queue.stopTime} 截止`,
        `项目并发上限 ${queue.maxConcurrency} · 保护路径：${queue.protectedPaths?.join('、') || '无'}`,
        `质量检查：${redactSecrets(config.verifyCmd)}`, ...notes].join('\n') });
  }
  return plans;
}

function startNextProject(snapshot, plans, engine, scheduler, guard, inspect, now = Date.now()) {
  const plan = plans.shift();
  const { repoPath, branch } = plan.config;
  const current = inspect(repoPath);
  if (!current.valid || current.repoPath !== repoPath || current.branch !== branch) throw new Error('仓库或分支已变化，已停止后续批次');
  if (now >= plan.deadline) throw new Error(`${repoPath} 已过截止时间，剩余任务保留`);
  const queue = snapshot.repositories[repoPath].queue;
  if (queue.awakeEnabled && !engine.keepAwake.acquire().active) throw new Error('未获得防休眠锁');
  guard.prepare(plan.config);
  const next = structuredClone(snapshot);
  next.selectedRepo = repoPath;
  Object.assign(next.repositories[repoPath].queue, { shiftActive: true, shiftStartedAt: now, activeTab: 'monitor' });
  scheduler.start(next, { globalLimit: plan.globalLimit });
}

module.exports = { prepareBatch, startNextProject };
