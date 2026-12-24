'use strict';

const reviewTools = (() => {
  const templates = {
    review: '审查指定模块的逻辑、边界条件和回归风险。将发现、代码位置及建议整理到审查报告文件，不改业务代码。',
    performance: '测量指定场景的耗时，定位瓶颈并做最小优化。提供相同环境下优化前后的数据和回归验证结果。',
    interface: '按指定需求调整界面，复用已有样式，不改业务逻辑。验证窄窗口、键盘操作和各主题下的可读性。',
    tests: '为指定模块补齐测试，覆盖正常流程、边界值和异常分支。沿用现有测试框架，不修改业务行为，列出验证结果。',
    fix: '复现指定问题，定位根因并做最小修复。补充回归测试，说明修复前后的表现与验证结果。',
    docs: '对照当前实现更新指定文档，补充使用示例和常见错误说明。核对命令与参数，只改文档。',
    refactor: '在指定范围内消除重复逻辑，保持公共接口与行为不变。运行相关测试并说明改动范围。',
  };

  function matches(task, filter) {
    if (filter === 'all') return true;
    if (filter === 'pending') return ['ready_for_review', 'needs_human', 'budget_halted'].includes(task.status);
    if (filter === 'accepted') return ['approved', 'merged', 'published'].includes(task.status);
    if (filter === 'protected') return task.diffs?.some(diff => diff.protectedHit) || task.verify?.diffGuard === 'fail';
    return task.status === filter;
  }

  function nextPending(tasks, currentId) {
    const index = tasks.findIndex(task => task.id === currentId);
    if (index < 0) return;
    return [...tasks.slice(index + 1), ...tasks.slice(0, index)].find(task => matches(task, 'pending'));
  }

  function redact(value) {
    const text = typeof redactSecrets === 'function' ? redactSecrets(value) : require('./privacy').redactSecrets(value);
    return text.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-]*PRIVATE KEY-----|$)/g, '[已隐藏]')
      .replace(/(?:bearer\s+|\b(?:sk-|gh[pousr]_|github_pat_))[\w./+=-]+/gi, '[已隐藏]')
      .replace(/((?:token|api[_-]?key|secret|password|passwd|authorization|cookie)["']?\s*[:=]\s*)[^\r\n]+/gi, '$1[已隐藏]');
  }

  function snapshot(report) {
    const fields = ['id', 'title', 'provider', 'model', 'category', 'status', 'statusCode', 'reason', 'duration',
      'worktree', 'prompt', 'plan', 'criteria', 'changes', 'test', 'stages', 'guard', 'screenshots', 'risk', 'conclusion', 'failureKind',
      'collaborationId', 'parentTaskId', 'stepId'];
    const rows = report.rows.map(row => {
      const clean = {};
      for (const field of fields) if (typeof row[field] === 'string') clean[field] = redact(row[field]);
      for (const field of ['commitSha', 'baseSha']) {
        if (/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(row[field] || '')) clean[field] = row[field];
      }
      if (Array.isArray(row.codeSourceIds)) clean.codeSourceIds = row.codeSourceIds.filter(value => typeof value === 'string').slice(0, 128).map(redact);
      if (row.teamCheckpoint) clean.teamCheckpoint = {
        phase: redact(row.teamCheckpoint.phase),
        sourceCommits: (row.teamCheckpoint.sourceCommits || []).slice(0, 128).filter(source => typeof source.id === 'string' &&
          /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(source.commitSha || '')).map(source => ({ id: redact(source.id), commitSha: source.commitSha })),
        completedSourceIds: (row.teamCheckpoint.completedSourceIds || []).filter(value => typeof value === 'string').slice(0, 128).map(redact),
        conflicts: (row.teamCheckpoint.conflicts || []).filter(value => typeof value === 'string').slice(0, 128).map(redact),
      };
      if (Array.isArray(row.handoffs)) clean.handoffs = row.handoffs.slice(0, 128).map(handoff => {
        const entry = {};
        for (const field of ['id', 'sourceTaskId', 'targetTaskId', 'sourceRunId', 'artifactId', 'state', 'reason']) {
          if (typeof handoff[field] === 'string') entry[field] = redact(handoff[field]).slice(0, 4000);
        }
        for (const field of ['createdAt', 'finishedAt']) if (Number.isSafeInteger(handoff[field])) entry[field] = handoff[field];
        return entry;
      });
      if (row.roleSnapshot?.role) {
        const source = row.roleSnapshot;
        const role = source.role;
        clean.roleSnapshot = { role: { id: redact(role.id), name: redact(role.name), version: role.version, kind: redact(role.kind) },
          provider: redact(source.provider), model: redact(source.model), grantVersion: source.grantVersion,
          account: { id: redact(source.account?.id) }, permissions: { read: source.permissions?.read === true,
            write: source.permissions?.write === true, commands: (source.permissions?.commands || []).map(redact) },
          skills: (source.skills || []).map(skill => ({ id: redact(skill.id), name: redact(skill.name), version: skill.version })),
          servers: (source.servers || []).map(server => ({ id: redact(server.id), version: server.version,
            tools: (server.tools || []).map(tool => ({ name: redact(tool.name) })) })),
        };
      }
      if (row.artifact?.id && typeof row.artifact.summary === 'string') clean.artifact = {
        id: redact(row.artifact.id), summary: redact(row.artifact.summary).slice(0, 16384),
      };
      if (row.visual !== undefined) {
        const { summary, screenshots } = row.visual || {};
        const screenshotPath = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\/[a-z\d][a-z\d_-]*\.png$/i;
        if (typeof summary !== 'string' || !Array.isArray(screenshots)
            || screenshots.some(value => typeof value !== 'string' || !screenshotPath.test(value) || redact(value) !== value)) {
          throw new Error('视觉证据或截图路径无效');
        }
        clean.visual = { summary: redact(summary), screenshots: [...screenshots] };
      }
      for (const field of ['files', 'attempt', 'durationMs']) {
        if (Number.isFinite(row[field]) && row[field] >= 0) clean[field] = row[field];
      }
      for (const field of ['returned', 'selfHealed', 'firstPass']) {
        if (typeof row[field] === 'boolean') clean[field] = row[field];
      }
      // 旧报告的阶段与汇总可能已拼入金额，读取时去掉这些固定格式的统计。
      if (clean.stages) clean.stages = clean.stages.replace(/ · (?:\$[\d.,]+|费用未知)(?=；|$)/g, '');
      if (clean.failureKind === 'budget') {
        clean.failureKind = 'interrupted';
        clean.reason = '历史执行曾中断。';
      }
      if (clean.statusCode === 'budget_halted') {
        clean.status = '历史中断';
        clean.failureKind = 'interrupted';
        clean.reason = '历史执行已中断，请核对现场后手动重试。';
      }
      return clean;
    });
    const summary = (report.summary || '').split(' · ')
      .filter(section => !/^(?:已知费用|费用未知或不完整)\s/.test(section))
      .map(section => section.replace(/^预算熔断(?=\s+\d)/, '历史中断')).join(' · ');
    return { project: redact(report.project || ''), shiftStartedAt: report.shiftStartedAt,
      finishedAt: Number.isFinite(report.finishedAt) ? report.finishedAt : report.shiftStartedAt,
      summary: redact(summary), rows };
  }

  function createReport({ tasks, shiftStartedAt }, project, statusMeta) {
    if (!Number.isFinite(shiftStartedAt)) return null;
    const rows = tasks.filter(task => task.shiftStartedAt === shiftStartedAt).map(task => {
      const records = (task.runs || []).filter(run => run.shiftStartedAt === shiftStartedAt);
      const timed = records.length && records.every(run => Number.isFinite(run.startedAt) &&
        Number.isFinite(run.finishedAt) && run.finishedAt >= run.startedAt);
      const durationMs = timed ? records.reduce((sum, run) => sum + run.finishedAt - run.startedAt, 0) : undefined;
      const seconds = Math.floor(durationMs / 1000);
      const duration = timed ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : task.duration;
      const attempts = records.filter(run => !run.verifyOnly && run.finishedAt != null);
      const first = attempts[0];
      const repairs = attempts.filter(run => run.autoRepair === true);
      const firstPass = first ? first.status === 'ready_for_review' : task.firstPass;
      const selfHealed = repairs.length ? repairs.some(run => run.status === 'ready_for_review') :
        records.length ? undefined : task.selfHealed;
      const category = task.category || task.template || (task.teamMerge ? '团队集成' : task.roleId ? '角色任务' :
        task.requirementId ? '需求任务' : task.conversationId ? '对话任务' : records.length ? '普通任务' : undefined);
      const reviews = task.reviewResults || [];
      const changes = task.diffs?.map(diff => `${diff.file} +${diff.adds} -${diff.dels}\n` + (diff.protectedHit
        ? '红线拦截，内容隐藏' : (diff.lines || []).map(line => line.s).join('\n'))).join('\n');
      const text = value => Array.isArray(value) ? value.filter(item => typeof item === 'string').join('\n') : value;
      return { id: task.id, title: task.title, provider: task.provider, reason: task.reason,
        model: task.model, category, statusCode: task.status, attempt: task.attempt,
        firstPass, selfHealed, returned: task.reviewReturn?.shiftStartedAt === shiftStartedAt ? true :
          matches(task, 'accepted') || task.status === 'discarded' ? false : records.length ? undefined : task.returned,
        failureKind: task.failureKind, prompt: task.prompt, plan: text(task.plan || task.plannedFiles), changes,
        criteria: text(task.acceptanceCriteria), stages: [...(task.gateResults || []).map(stage => `${stage.name}: ${stage.status}`),
          ...reviews.map(review => `交叉审查 ${review.model}: ${review.status}`)].join('；'),
        test: task.verify?.test, guard: task.verify?.diffGuard, screenshots: text(task.screenshots),
        risk: text(task.risks || task.risk) || (task.verify?.diffGuard === 'fail' ? '差异红线未通过' : ''),
        conclusion: task.conclusion || (matches(task, 'accepted') || task.status === 'discarded' ? statusMeta[task.status]?.label || task.status : ''),
        status: task.reportOnly && task.status === 'ready_for_review' ? '报告待验收' : statusMeta[task.status]?.label || task.status,
        roleSnapshot: task.roleSnapshot, handoffs: task.handoffs, artifact: task.artifact,
        commitSha: task.commitSha, baseSha: task.worktree?.baseSha || task.runs?.at(-1)?.baseSha,
        codeSourceIds: task.codeSourceIds, teamCheckpoint: task.teamCheckpoint,
        collaborationId: task.collaborationId, parentTaskId: task.parentTaskId, stepId: task.stepId,
        duration, durationMs, files: task.diffs?.length, worktree: task.worktree?.branchName };
    });
    const counts = new Map();
    for (const row of rows) counts.set(row.status, (counts.get(row.status) || 0) + 1);
    const summary = [`共 ${rows.length} 单`, ...Array.from(counts, ([label, count]) => `${label} ${count}`)].join(' · ');
    return snapshot({ project, shiftStartedAt, finishedAt: Date.now(), rows, summary });
  }

  function markdown(report, copiedScreenshots) {
    report = snapshot(report);
    const escape = value => String(value ?? '').replace(/\s+/g, ' ').replace(/[\\`*_{}[\]()<>|~&]/g, '\\$&');
    const lines = ['# 执行报告', '', escape(report.project),
      `${new Date(report.shiftStartedAt).toLocaleString()} 至 ${new Date(report.finishedAt).toLocaleString()}`, '', escape(report.summary), ''];
    for (const row of report.rows) {
      lines.push(`- ${escape(row.id)} ${escape(row.title)} · ${escape(row.provider)} · ${escape(row.status)}`);
      if (row.duration) lines.push(`  - ${row.durationMs == null ? '最近一次耗时' : '批次执行耗时'}：${escape(row.duration)} · 变更文件：${row.files ?? '未知'}`);
      if (row.worktree) lines.push(`  - 保留的 Worktree：${escape(row.worktree)}`);
      if (row.reason) lines.push(`  - 原因：${escape(row.reason)}`);
      if (row.commitSha) lines.push(`  - 已验证提交：${row.commitSha} · 起点：${row.baseSha || '未记录'}`);
      for (const source of row.teamCheckpoint?.sourceCommits || []) lines.push(`  - 汇合来源：${escape(source.id)} · ${source.commitSha}`);
      if (row.roleSnapshot) lines.push(`  - 实际角色：${escape(row.roleSnapshot.role.name)} v${row.roleSnapshot.role.version} · ${escape(row.roleSnapshot.provider)} / ${escape(row.roleSnapshot.model || 'CLI 默认')}`);
      if (row.collaborationId) lines.push(`  - 协作运行：${escape(row.collaborationId)}`);
      if (row.artifact) lines.push(`  - 报告产物：${escape(row.artifact.id)} · ${escape(row.artifact.summary)}`);
      for (const handoff of row.handoffs || []) lines.push(`  - 交接：${escape(handoff.sourceTaskId)} -> ${escape(handoff.targetTaskId)} · ${escape(handoff.state)} · ${escape(handoff.artifactId || handoff.id)}${handoff.reason ? ` · ${escape(handoff.reason)}` : ''}`);
      for (const [label, value] of Object.entries({ 模型: row.model, 需求: row.prompt, 计划: row.plan,
        验收标准: row.criteria, 测试: row.test === 'pending' ? '' : row.test, 测试阶段: row.stages, 差异门禁: row.guard === 'pending' ? '' : row.guard,
        视觉验证: row.visual?.summary, 截图引用: row.screenshots || row.visual?.screenshots.join('；'), 风险: row.risk, 人工结论: row.conclusion })) {
        lines.push(`  - ${label}：${escape(value?.trim() || '缺失')}`);
      }
      if (copiedScreenshots) {
        if (!row.visual?.screenshots.length) lines.push('  - 本地截图：缺失');
        for (const reference of row.visual?.screenshots || []) {
          lines.push(copiedScreenshots.has(reference) ? `  - ![${reference}](screenshots/${reference})` : `  - 本地截图缺失：${reference}`);
        }
      }
      lines.push('  - 变更预览：', '', ...((row.changes || '缺失').split(/\r?\n/).map(line => `        ${line}`)), '');
    }
    return lines.join('\n') + '\n';
  }

  return { redact, templates, matches, nextPending, createReport, snapshot, markdown };
})();

if (typeof module !== 'undefined') module.exports = reviewTools;
