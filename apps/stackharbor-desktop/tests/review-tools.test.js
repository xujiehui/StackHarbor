'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createReport, snapshot, markdown, matches, nextPending } = require('../src/renderer/review-tools');

test('报告只保留当班快照与执行证据，不再生成费用统计', () => {
  const tasks = [
    { shiftStartedAt: 1, shiftCostUsd: 99 },
    { shiftStartedAt: 2, shiftCostUsd: 1, spent: 25, title: '测试', status: 'ready_for_review',
      reviewResults: [{ model: 'review-model', status: 'passed', costUsd: 0.5 }] },
    { shiftStartedAt: 2, shiftCostUsd: 0.25, costUnknown: true, reason: '中断\n<script>' },
    { shiftStartedAt: 2, shiftCostUsd: 0, provider: 'codex' },
    { shiftStartedAt: 2, shiftCostUsd: null },
  ];
  assert.equal(createReport({ tasks }), null);
  const report = createReport({ tasks, shiftStartedAt: 2 }, '仓库', { ready_for_review: { label: '待验收' } });
  tasks[1].title = '已改名';
  assert.equal(report.rows.length, 4);
  assert.match(report.summary, /共 4 单.*待验收 1/);
  assert.ok(report.rows.every(row => !Object.hasOwn(row, 'known') && !Object.hasOwn(row, 'unknown')));
  const text = markdown(report);
  assert.match(text, /测试.*待验收/);
  assert.match(text, /交叉审查 review-model: passed/);
  assert.doesNotMatch(text, /<script>|已改名|费用|\$\d/);
});

test('旧报告去除金额、未知费用和旧中断标签，保留门禁与差异证据', () => {
  const report = { project: '项目', shiftStartedAt: 1,
    summary: '共 2 单 · 待验收 1 · 预算熔断 1 · 已知费用 $1.25 · 费用未知或不完整 1 单（已知费用非总额）',
    rows: [
      { title: '测试', status: '待验收', known: 1.25, unknown: true,
        stages: 'lint: passed；交叉审查 sonnet: passed · $0.2500；交叉审查 codex: passed · 费用未知',
        changes: 'result.js +1 -0', duration: '1m 2s', files: 1 },
      { title: '旧任务', status: '预算熔断', statusCode: 'budget_halted', failureKind: 'budget', reason: '预算不足', known: null, unknown: true },
    ] };
  const cleaned = snapshot(report);
  assert.equal(cleaned.summary, '共 2 单 · 待验收 1 · 历史中断 1');
  assert.equal(cleaned.rows[0].stages, 'lint: passed；交叉审查 sonnet: passed；交叉审查 codex: passed');
  assert.equal(cleaned.rows[1].status, '历史中断');
  assert.equal(cleaned.rows[1].failureKind, 'interrupted');
  assert.ok(cleaned.rows.every(row => !Object.hasOwn(row, 'known') && !Object.hasOwn(row, 'unknown')));
  const text = markdown(report);
  assert.match(text, /result.js \+1 -0/);
  assert.match(text, /1m 2s/);
  assert.doesNotMatch(text, /费用|预算|\$\d/);
  assert.equal(report.rows[0].known, 1.25);
  const accepted = snapshot({ rows: [{ statusCode: 'merged', status: '已合入本地', failureKind: 'budget' }] });
  assert.equal(accepted.rows[0].status, '已合入本地');
  assert.equal(accepted.rows[0].statusCode, 'merged');
});

test('连续验收跳过已处理任务并循环，不重复选择当前任务', () => {
  const first = { id: '1', status: 'ready_for_review' };
  const second = { id: '2', status: 'needs_human', diffs: [{ protectedHit: true }] };
  const done = { id: '3', status: 'published' };
  const tasks = [first, done, second];
  assert.equal(nextPending(tasks, first.id), second);
  assert.equal(nextPending(tasks, second.id), first);
  assert.equal(nextPending([first, done], first.id), undefined);
  assert.equal(matches(second, 'protected'), true);
  assert.equal(matches(done, 'accepted'), true);
});
