'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { redactReport, formatCliLog } = require('../src/renderer/privacy');

test('导出的嵌套报告遮蔽常见凭据，不改变原始执行配置', () => {
  const original = { logs: ['Authorization: Bearer fixture-one', 'Cookie: session=fixture-two',
    'https://user:fixture-three@example.org/path', 'API_KEY=fixture-four', '"token":"fixture-five"'], cost: 0.12 };
  const clean = redactReport(original);
  assert.doesNotMatch(JSON.stringify(clean), /fixture/);
  assert.equal(clean.cost, 0.12);
  assert.match(original.logs[0], /fixture-one/);
});

test('CLI 日志移除调用金额元数据，不删除模型内容或门禁输出', () => {
  const event = { type: 'result', total_cost_usd: 0.5, result: '校验订单金额 $12.50',
    modelUsage: { sonnet: { costUSD: 0.5, inputTokens: 100 } } };
  assert.deepEqual(JSON.parse(formatCliLog(JSON.stringify(event))), {
    type: 'result', result: '校验订单金额 $12.50', modelUsage: { sonnet: { inputTokens: 100 } },
  });
  assert.equal(formatCliLog('Claude Code 报告费用 $0.5000'), '');
  assert.equal(formatCliLog('交叉审查费用未知'), '');
  assert.equal(formatCliLog('[Read/Edit] 修改测试 ($0.18)'), '[Read/Edit] 修改测试');
  assert.equal(formatCliLog('门禁输出：订单金额 $12.50'), '门禁输出：订单金额 $12.50');
  assert.doesNotMatch(formatCliLog('{"type":"result","total_cost_usd":0.5,"result":"截断'), /total_cost_usd|0\.5/);
  assert.equal(event.total_cost_usd, 0.5);
});
