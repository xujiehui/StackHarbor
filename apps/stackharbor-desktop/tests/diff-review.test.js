'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { getReviewFiles, buildReviewRows, appendReviewFeedback } = require('../src/renderer/diff-review');

test('保护文件、绝对路径和上级目录不进入预览', () => {
  const allowed = { file: 'src/index.js' };
  assert.deepEqual(getReviewFiles([
    { file: '.env', protectedHit: true, get lines() { assert.fail('不应读取保护内容'); } },
    { file: '/Users/test' }, { file: 'C:\\test' }, { file: 'foo/../secret' }, allowed,
  ]), [allowed]);
});

test('多区块左右行号独立计数，隐藏空白不影响后续上下文', () => {
  const lines = [
    { t: 'ctx', s: '--- a/example' }, { t: 'hunk', s: '@@ -3,2 +6,3 @@' },
    { t: 'del', s: '-x = 1' }, { t: 'add', s: '+x=1' }, { t: 'add', s: '+y' },
    { t: 'ctx', s: ' end' }, { t: 'hunk', s: '@@ -15 +19,0 @@' }, { t: 'del', s: '-z' },
  ];
  const numbers = hide => buildReviewRows(lines, hide).filter(row => !row.header)
    .map(row => [row.before?.number, row.after?.number]);
  assert.deepEqual(numbers(false), [[3, 6], [undefined, 7], [4, 8], [15, undefined]]);
  assert.deepEqual(numbers(true), [[undefined, 7], [4, 8], [15, undefined]]);
});

test('首次按行反馈展开打回框，后续反馈保留原意见', context => {
  let opened = 0;
  const input = { value: '', dispatchEvent() {}, focus() {}, setSelectionRange() {} };
  const retryButton = { click() { opened++; } };
  global.document = { getElementById: id => id === 'retryTaskBtn' ? retryButton : opened && input };
  context.after(() => { delete global.document; });
  appendReviewFeedback('src/index.js', '旧版', 3);
  input.value += '请保留';
  appendReviewFeedback('src/index.js', '新版', 6);
  assert.equal(opened, 1);
  assert.equal(input.value, 'src/index.js:3（旧版）：请保留\nsrc/index.js:6（新版）：');
});
