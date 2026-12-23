'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { saveReport, listReports, updateReports } = require('../src/shift-history');
const { createReport, markdown } = require('../src/renderer/review-tools');
const { filter, statistics, failure } = require('../src/renderer/history');

function createDirectory(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-history-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('按仓库逐班存储，过期清理不删除归档，不接受旧快照覆盖', context => {
  const directory = createDirectory(context);
  const report = { shiftStartedAt: 1, finishedAt: 10, rows: [{ title: '初版' }] };
  saveReport(directory, '/first/app', report);
  saveReport(directory, '/second/app', report);
  updateReports(directory, '/first/app', { shiftStartedAt: 1, archived: true });
  saveReport(directory, '/first/app', { ...report, finishedAt: 20, rows: [{ title: '终版' }] });
  saveReport(directory, '/first/app', report);
  saveReport(directory, '/first/app', { ...report, shiftStartedAt: 2 });
  assert.deepEqual(listReports(directory, '/first/app').map(entry => entry.shiftStartedAt), [2, 1]);
  assert.throws(() => updateReports(directory, '/first/app', { retentionDays: 0 }));
  assert.throws(() => updateReports(directory, '/first/app', { shiftStartedAt: '../1', archived: true }));
  const remaining = updateReports(directory, '/first/app', { retentionDays: 30 });
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].rows[0].title, '终版');
  assert.equal(listReports(directory, '/second/app')[0].rows[0].title, '初版');
});

test('证据快照和磁盘仅含脱敏字段，保留差异、阶段，标出缺失证据', context => {
  const directory = createDirectory(context);
  const task = { shiftStartedAt: 1, prompt: 'token=private_value', status: 'needs_human', plannedFiles: ['index.js'],
    gateResults: [{ name: 'lint', status: 'fail', output: 'private_value' }],
    diffs: [{ file: 'index.js', adds: 1, dels: 0, lines: [{ s: '+ password="private_value"' }] },
      { file: 'protected', protectedHit: true, lines: [{ s: 'private_value' }] }] };
  const report = createReport({ shiftStartedAt: 1, tasks: [task] }, '项目', {});
  report.rows[0].logs = ['private_value'];
  report.rows[0].reason = 'Authorization: Bearer private_value';
  saveReport(directory, '/app', report);
  const root = path.join(directory, 'shift-reports');
  const bytes = fs.readFileSync(path.join(root, fs.readdirSync(root)[0], '1.json'), 'utf8');
  const text = markdown(report);
  assert.doesNotMatch(bytes + text, /private_value/);
  assert.match(text, /计划：index.js/);
  assert.match(text, /lint: fail/);
  assert.match(text, /截图引用：缺失/);
  assert.match(text, /人工结论：缺失/);
});

test('筛选限定同一行，按真实可用样本统计，重试不推断自愈', () => {
  const report = { project: '应用', shiftStartedAt: new Date(2026, 1, 2).getTime(), rows: [
    { statusCode: 'merged', status: '合并', model: 'A', provider: 'claude', duration: '1m 23s', known: 1.2, unknown: true, attempt: 2 },
    { statusCode: 'needs_human', status: '暂停', model: 'B', changes: 'README', known: null, reason: '未知错误' },
  ] };
  assert.equal(filter([report], { query: 'readme', model: 'claude / A' }).length, 0);
  assert.equal(filter([report], { date: '2026-02-02', status: '暂停', query: 'readme' })[0].rows.length, 1);
  const group = statistics(filter([report], {}), '按月').get('2026-02');
  assert.equal(Object.hasOwn(group, 'known'), false);
  assert.equal(Object.hasOwn(group, 'unknown'), false);
  assert.equal(group.seconds, 83);
  assert.deepEqual(group.accepted, [1, 1]);
  assert.deepEqual(group.selfHealed, [0, 0]);
  assert.equal(group.failures.get('未知'), 1);
});

test('历史报告从磁盘读取和重新归档时不带回旧费用统计', context => {
  const directory = createDirectory(context);
  const legacy = { project: '项目', shiftStartedAt: 1, finishedAt: 2,
    summary: '共 1 单 · 全绿待验收 1 · 已知费用 $0.50 · 费用未知或不完整 1 单（已知费用非总额）',
    rows: [{ id: 'task', title: '任务', statusCode: 'ready_for_review', status: '全绿待验收', known: 0.5, unknown: true,
      stages: '交叉审查 sonnet: passed · $0.5000', changes: 'result.js +1 -0' }] };
  saveReport(directory, '/app', legacy);
  const root = path.join(directory, 'shift-reports');
  const reportPath = path.join(root, fs.readdirSync(root)[0], '1.json');
  fs.writeFileSync(reportPath, JSON.stringify(legacy));
  const [report] = listReports(directory, '/app');
  assert.equal(report.summary, '共 1 单 · 全绿待验收 1');
  assert.equal(report.rows[0].stages, '交叉审查 sonnet: passed');
  assert.equal(report.rows[0].changes, 'result.js +1 -0');
  assert.equal(Object.hasOwn(report.rows[0], 'known'), false);
  updateReports(directory, '/app', { shiftStartedAt: 1, archived: true });
  assert.doesNotMatch(fs.readFileSync(reportPath, 'utf8') + markdown(report), /费用|\$\d|"known"|"unknown"/);
});

test('仅从实际失败证据分类，提示排查登录与网络不等于登录或网络失败', () => {
  for (const [reason, expected] of Object.entries({ '网络连接失败': '网络', '登录失效': '登录', 'CLI 报告限流': '限流',
    '独立门禁未通过': '门禁', '依赖缺失': '依赖', '合并冲突': '冲突', '红线拦截': '红线', '执行超时': '超时',
    '未满足需求': '未满足需求', '请检查登录状态和网络连接': '未知' })) {
    assert.equal(failure({ statusCode: 'needs_human', reason }), expected);
    assert.equal(failure({ statusCode: 'merged', reason }), null);
  }
  assert.equal(failure({ statusCode: 'budget_halted' }), '历史中断');
});
