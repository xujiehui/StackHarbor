'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { saveReport, listReports, updateReports, updateEvidence, exportEvidence } = require('../src/shift-history');

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');

function fixture(context) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-evidence-'));
  context.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const destination = path.join(root, 'exports');
  fs.mkdirSync(destination);
  const run = randomUUID();
  const before = `${run}/1920-before.png`;
  const source = path.join(root, 'visual-evidence', before);
  fs.mkdirSync(path.dirname(source), { recursive: true });
  const report = saveReport(root, '/app', { shiftStartedAt: 1, finishedAt: 2, rows: [
    { id: 'first', prompt: '改标题', plan: '编辑页面', changes: '+ password=private_value', test: 'pass', risk: '低', known: 1.25 },
    { id: 'second', title: '第二单', screenshots: '旧引用' },
  ] });
  const update = patch => updateEvidence(root, '/app', 1, 'first', patch);
  const pack = () => exportEvidence(root, '/app', 1, destination);
  return { root, report, destination, run, before, source, update, pack };
}

test('分次回填仅更新指定任务，保留归档与旧证据，拒绝不存在的报告或任务', context => {
  const { root, report, update, before } = fixture(context);
  updateReports(root, '/app', { shiftStartedAt: 1, archived: true });
  update({ visual: { summary: '对比 token=private_value', screenshots: [before] } });
  const result = update({ conclusion: '通过 secret=private_value', statusCode: 'approved' });
  assert.equal(result.archived, true);
  assert.deepEqual(result.rows[1], report.rows[1]);
  assert.equal(result.rows[0].statusCode, 'approved');
  assert.equal(result.rows[0].prompt, '改标题');
  assert.deepEqual(result.rows[0].visual.screenshots, [before]);
  assert.doesNotMatch(JSON.stringify(result), /private_value/);
  assert.throws(() => updateEvidence(root, '/app', 3, 'first', { conclusion: '丢弃' }));
  assert.throws(() => updateEvidence(root, '/app', 1, 'unknown', { conclusion: '丢弃' }));
  assert.throws(() => update({ prompt: '覆盖' }));
  assert.deepEqual(listReports(root, '/app'), [result]);
});

test('每次导出独立整班报告及本地截图，缺少的截图不生成断链', context => {
  const { run, before, source, update, pack } = fixture(context);
  fs.writeFileSync(source, png);
  update({ visual: { summary: '视觉对比 token=private_value', screenshots: [before, `${run}/1920-after.png`] }, conclusion: '已核实' });
  const directory = pack();
  assert.notEqual(pack(), directory);
  fs.unlinkSync(source);
  assert.deepEqual(fs.readFileSync(path.join(directory, 'screenshots', before)), png);
  const text = fs.readFileSync(path.join(directory, 'report.md'), 'utf8');
  for (const part of ['改标题', '编辑页面', '+ password=', '测试：pass', '风险：低', '视觉对比', '已核实', '第二单', '旧引用',
    '人工结论：缺失', '本地截图缺失', `(screenshots/${before})`]) assert.ok(text.includes(part), part);
  assert.doesNotMatch(text, /private_value|after\.png\)|费用|\$\d/);
});

test('拒绝越界、伪装 PNG、文件和目录软链，失败不留下半成品', context => {
  const { root, run, before, source, update, destination, pack } = fixture(context);
  const reference = name => update({ visual: { summary: '', screenshots: [name] } });
  for (const name of ['../outside.png', `${run}/../outside.png`, '/app/other.png', `${run}/test.jpg`, `${run}\\test.png`]) {
    assert.throws(() => reference(name));
  }
  reference(before);
  fs.writeFileSync(source, 'not png');
  assert.throws(pack, /PNG/);
  fs.unlinkSync(source);
  const outside = path.join(root, '1920-before.png');
  fs.writeFileSync(outside, png);
  fs.symlinkSync(outside, source);
  assert.throws(pack, /链接/);
  fs.unlinkSync(source);
  fs.rmdirSync(path.dirname(source));
  fs.symlinkSync(root, path.dirname(source));
  assert.throws(pack, /软链/);
  assert.deepEqual(fs.readdirSync(destination), []);
});
