'use strict';

const shiftHistory = (() => {
  function failure(row) {
    if (!['needs_human', 'budget_halted', 'cooling_down', 'failed'].includes(row.statusCode)
        && row.test !== 'fail' && row.guard !== 'fail') return null;
    if (row.guard === 'fail') return '红线';
    if (row.statusCode === 'budget_halted') return '历史中断';
    if (row.statusCode === 'cooling_down') return '限流';
    const kinds = new Map(Object.entries({ auth: '登录', network: '网络', rate_limit: '限流', timeout: '超时',
      proxy: '代理', service: '模型服务',
      dependency: '依赖', conflict: '冲突', guard: '红线', budget: '历史中断', interrupted: '历史中断', verify: '门禁', unmet: '未满足需求' }));
    if (kinds.has(row.failureKind)) return kinds.get(row.failureKind);
    const patterns = [
      ['超时', /超时|timed?\s*out/i], ['限流', /限流|rate limit|too many requests/i],
      ['登录', /登录失效|未登录|认证失败|unauthorized|not logged in/i],
      ['网络', /网络连接失败|ECONNRESET|ENOTFOUND|ECONNREFUSED|network error/i],
      ['依赖', /依赖(?:缺失|失败|未安装)|cannot find module|module not found/i],
      ['冲突', /合并冲突|代码冲突|merge conflict/i], ['红线', /红线拦截|protected_path_modified|max_files_exceeded/i],
      ['未满足需求', /未满足需求|不符合需求|未达到验收要求/],
      ['门禁', /门禁未通过|未配置独立门禁|门禁返回相同错误/],
    ];
    return patterns.find(([, pattern]) => pattern.test(row.reason || ''))?.[0] || (row.test === 'fail' ? '门禁' : '未知');
  }

  function day(report) {
    const date = new Date(report.shiftStartedAt);
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  }

  function model(row) {
    return `${row.provider || '未知'} / ${row.model || '默认模型未记录'}`;
  }

  function filter(reports, criteria) {
    const query = criteria.query?.trim().toLowerCase();
    return reports.flatMap(report => {
      if ((criteria.archive === '已归档' && !report.archived) || (criteria.archive === '未归档' && report.archived)
          || (criteria.date && day(report) !== criteria.date) || (criteria.project && (report.projectKey || report.project) !== criteria.project)) return [];
      const matchesReport = !query || `${report.project} ${report.summary}`.toLowerCase().includes(query);
      const rows = report.rows.filter(row => (!criteria.model || model(row) === criteria.model)
        && (!criteria.status || row.status === criteria.status) && (!criteria.category || row.category === criteria.category)
        && (matchesReport || Object.values(row).join(' ').toLowerCase().includes(query)));
      return rows.length || (!report.rows.length && matchesReport && !criteria.model && !criteria.status && !criteria.category) ? [{ report, rows }] : [];
    });
  }

  function statistics(matches, dimension) {
    const groups = new Map();
    for (const { report, rows } of matches) for (const row of rows) {
      const key = ({ 按日: day(report), 按月: day(report).slice(0, 7), 项目: report.projectKey || report.project, 模型: model(row), 任务类别: row.category })[dimension] || '未知';
      if (!groups.has(key)) groups.set(key, { count: 0, seconds: 0, timed: 0,
        firstPass: [0, 0], selfHealed: [0, 0], returned: [0, 0], accepted: [0, 0], failures: new Map() });
      const group = groups.get(key);
      group.count++;
      const duration = /^(\d+)m\s*(\d+)s$/.exec(row.duration);
      if (Number.isFinite(row.durationMs) && row.durationMs >= 0) {
        group.seconds += row.durationMs / 1000;
        group.timed++;
      } else if (duration) {
        group.seconds += Number(duration[1]) * 60 + Number(duration[2]);
        group.timed++;
      }
      const cause = failure(row);
      if (cause) group.failures.set(cause, (group.failures.get(cause) || 0) + 1);
      const accepted = ['approved', 'merged', 'published'].includes(row.statusCode);
      const passed = accepted || row.statusCode === 'ready_for_review';
      const firstPass = row.firstPass ?? (row.durationMs == null && row.attempt > 0 && (passed || row.test === 'fail') ? row.attempt === 1 && passed : undefined);
      for (const [field, value] of Object.entries({ firstPass, selfHealed: row.selfHealed, returned: row.returned,
        accepted: accepted || row.statusCode === 'discarded' ? accepted : undefined })) {
        if (typeof value !== 'boolean') continue;
        group[field][0] += Number(value);
        group[field][1]++;
      }
    }
    return groups;
  }
  return { failure, model, filter, statistics };
})();

async function showShiftHistory() {
  if (!desktop || !activeRepo || demoMode) return showToast('请先选择本地仓库', 'amber');
  if (document.getElementById('shiftHistory')) return;
  const { repoPath } = activeRepo;
  const previousFocus = document.activeElement;
  function add(parent, tag, text = '', className = '') {
    const element = document.createElement(tag);
    element.textContent = text;
    element.className = className;
    parent.append(element);
    return element;
  }
  function button(parent, text, action) {
    const control = add(parent, 'button', text, 'secondary-button');
    control.onclick = action;
    return control;
  }
  const modal = add(document.body, 'div', '', 'app-modal');
  modal.id = 'shiftHistory';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-label', '历史中心');
  const surface = add(modal, 'section', '', 'modal-surface max-w-4xl');
  const heading = add(surface, 'div', '', 'modal-heading');
  const title = add(heading, 'div');
  add(title, 'h2', '历史中心');
  add(title, 'p', repoPath);
  function close() { modal.remove(); previousFocus?.focus(); }
  button(heading, '关闭', close).focus();
  modal.onkeydown = event => { if (event.key === 'Escape') close(); };
  const body = add(surface, 'div', '正在读取批次…', 'p-5 space-y-3 text-xs');
  let reports;
  try { reports = await desktop.listReports(repoPath); }
  catch (error) { body.textContent = redactSecrets(error.message); return; }
  body.replaceChildren();
  const controls = add(body, 'div', '', 'flex flex-wrap gap-2 items-center');
  function field(label, options, type) {
    const wrapper = add(controls, 'label', label + ' ');
    const input = add(wrapper, options ? 'select' : 'input', '', 'bg-obsidian-950 border border-slate-700 rounded-lg px-2 py-2');
    if (options) for (const value of new Set(options)) add(input, 'option', value || '全部').value = value;
    else input.type = type;
    return input;
  }
  const scope = field('范围', ['当前仓库', '全部仓库统计']);
  let allProjects = null;
  const rows = reports.flatMap(report => report.rows);
  const filters = { date: field('日期', null, 'date'), project: field('项目', ['', ...reports.map(report => report.project)]),
    model: field('模型', ['', ...rows.map(shiftHistory.model)]), status: field('状态', ['', ...rows.map(row => row.status).filter(Boolean)]),
    category: field('类别', ['', ...rows.map(row => row.category).filter(Boolean)]),
    archive: field('归档', ['未归档', '已归档', '']), query: field('全文检索', null, 'search') };
  const dimension = field('统计', ['按日', '按月', '项目', '模型', '任务类别']);
  function refreshOptions(source) {
    const allRows = source.flatMap(report => report.rows);
    const options = { project: source.map(report => report.projectKey || report.project), model: allRows.map(shiftHistory.model),
      category: allRows.map(row => row.category), status: allRows.map(row => row.status) };
    for (const [key, values] of Object.entries(options)) {
      filters[key].replaceChildren();
      for (const value of new Set(['', ...values.filter(Boolean)])) add(filters[key], 'option', value || '全部').value = value;
    }
  }
  scope.onchange = async () => {
    scope.disabled = true;
    try {
      if (scope.selectedIndex) {
        const paths = Object.keys(repositories);
        const combined = [];
        for (const path of paths) {
          const batch = path === repoPath ? reports : await desktop.listReports(path);
          if (!modal.isConnected || activeRepo?.repoPath !== repoPath) return;
          combined.push(...batch.map(report => ({ ...report, projectKey: path })));
        }
        allProjects = combined;
        dimension.value = '项目';
      } else allProjects = null;
    } catch (error) {
      scope.selectedIndex = 0;
      allProjects = null;
      showToast(redactSecrets(error.message), 'amber');
    } finally {
      scope.disabled = false;
      refreshOptions(allProjects || reports);
      render();
    }
  };
  button(controls, '应用筛选与统计', render);
  controls.onkeydown = event => { if (event.key === 'Enter' && event.target.tagName === 'INPUT') render(); };
  const retention = field('保留天数', null, 'number');
  retention.min = '1';
  retention.max = '36500';
  retention.value = '90';
  const purge = button(controls, '清理过期报告', () => {
    if (allProjects || scope.disabled) return;
    const retentionDays = retention.valueAsNumber;
    if (!retentionDays || !retention.checkValidity()) return showToast('请输入 1 至 36500 的整数', 'amber');
    update({ retentionDays }, `永久删除本仓库全部超过 ${retentionDays} 天的未归档报告？不受筛选条件限制。`);
  });
  const result = add(body, 'div', '', 'space-y-3 leading-relaxed');
  async function update(options, message) {
    if (activeRepo?.repoPath !== repoPath || !window.confirm(message)) return;
    try { reports = await desktop.updateReports(repoPath, options); render(); }
    catch (error) { showToast(redactSecrets(error.message), 'amber'); }
  }
  function rebuild(row) {
    if (activeRepo?.repoPath !== repoPath || !window.confirm(`将「${row.title}」填入新任务草稿？请核对脱敏后的指令、工具与模型，再手动提交。`)) return;
    close();
    document.getElementById('openNewTaskModalBtn').click();
    const form = document.getElementById('newTaskForm');
    form.reset();
    form.elements.namedItem('title').value = row.title || '';
    form.elements.namedItem('prompt').value = row.prompt || '';
    if (['codex', 'claude'].includes(row.provider)) form.elements.provider.value = row.provider;
    document.getElementById('newTaskModel').value = row.model || '';
  }
  function download(report) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([reviewTools.markdown(report)], { type: 'text/markdown;charset=utf-8' }));
    link.download = `nightshift-${report.shiftStartedAt}.md`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 10000);
  }
  function rate([count, total]) {
    return total ? `${(100 * count / total).toFixed(1)}% (${count}/${total})` : '未知';
  }
  function render() {
    result.replaceChildren();
    const criteria = Object.fromEntries(Object.entries(filters).map(([name, input]) => [name, input.value]));
    purge.disabled = retention.disabled = Boolean(allProjects);
    const matches = shiftHistory.filter(allProjects || reports, criteria);
    add(result, 'p', `${matches.length} 个批次 · 累计各轮执行时间，不含排队。自愈只统计实际自动修复，打回只统计已有决定的批次，最终验收只统计已验收或丢弃的任务。`);
    for (const [name, group] of shiftHistory.statistics(matches, dimension.value)) {
      const panel = add(result, 'div', '', 'rounded-lg border border-slate-700 p-3');
      add(panel, 'strong', `${name} · ${group.count} 单 · 耗时 ${group.timed ? `${Number(group.seconds.toFixed(3))} 秒（${group.timed} 单）` : '未知'}`);
      add(panel, 'p', `首次通过 ${rate(group.firstPass)} · 自愈 ${rate(group.selfHealed)} · 打回 ${rate(group.returned)} · 最终验收 ${rate(group.accepted)}`);
      add(panel, 'p', '失败分析：' + (Array.from(group.failures, ([cause, count]) => `${cause} ${count}`).join(' · ') || '无失败记录'));
    }
    if (allProjects) {
      add(result, 'p', '全部仓库仅展示汇总。切回当前仓库可查看证据、归档和重新建单。');
      return;
    }
    for (const { report, rows } of matches) {
      const section = add(result, 'details', '', 'rounded-lg border border-slate-700 p-3 space-y-2');
      add(section, 'summary', `${report.archived ? '已归档 · ' : ''}${new Date(report.shiftStartedAt).toLocaleString()} · ${report.project} · 匹配 ${rows.length} / ${report.rows.length} 单`, 'cursor-pointer');
      const action = report.archived ? '取消归档' : '归档';
      button(section, action, () => update({ shiftStartedAt: report.shiftStartedAt, archived: !report.archived }, `确认${action}整个批次？`));
      button(section, '导出批次证据', () => download(report));
      const exportButton = button(section, '导出证据包（含截图）', async () => {
        if (activeRepo?.repoPath !== repoPath) return;
        exportButton.disabled = true;
        try {
          const result = await desktop.exportEvidence(repoPath, report.shiftStartedAt);
          if (!result.canceled) showToast(`证据包已导出至 ${result.path}`);
        } catch (error) { showToast(redactSecrets(error.message), 'amber'); }
        finally { exportButton.disabled = false; }
      });
      for (const row of rows) {
        const detail = add(section, 'details');
        add(detail, 'summary', `${row.title} · ${row.status} · ${shiftHistory.failure(row) || shiftHistory.model(row)} · 查看差异与证据`, 'cursor-pointer');
        detail.ontoggle = () => {
          if (!detail.open || detail.children.length > 1) return;
          button(detail, '重新建单', () => rebuild(row));
          add(detail, 'pre', reviewTools.markdown({ ...report, summary: '', rows: [row] }), 'whitespace-pre-wrap break-words');
        };
      }
    }
  }
  render();
}

if (typeof module !== 'undefined') module.exports = shiftHistory;
