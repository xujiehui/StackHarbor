'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { sources, endpoint, fromFile } = require('../src/renderer/external-tasks');
const { parseDraft } = require('../src/renderer/planner');
const { readExternal } = require('../src/external-reader');

test('六种来源只生成可编辑数据，剥离外部执行字段并复用原有计划校验', () => {
  for (const source of sources) {
    const entries = fromFile(source, JSON.stringify([{ title: '登录', description: '回归检查 token=private_value',
      verify: '登录后出现首页', command: 'unexpected', provider: 'other', roleId: 'admin', dependsOn: 'X' }]));
    const [draft] = parseDraft(JSON.stringify(entries));
    assert.equal(draft.title, '登录');
    assert.equal(draft.acceptance, '登录后出现首页');
    assert.equal(draft.dependsOn, '');
    assert.equal(draft.provider, 'codex');
    assert.doesNotMatch(JSON.stringify(entries), /private_value|command|unexpected|admin/);
    assert.ok(draft.prompt.includes(source));
  }
  assert.equal(fromFile('禅道', '{"stories":[{"name":"账户","spec":"修改头像"}]}')[0].title, '账户');
  assert.equal(fromFile('Figma', '{"document":{"children":[{"name":"设计稿"}]}}')[0].title, '设计稿');
  assert.equal(fromFile('Moonvy', '说明页\n对齐标注')[0].title, '说明页');
});
test('处理有 BOM 的 CSV、引号、换行、制表符、任务数和畸形输入', () => {
  const csv = '\ufeff标题,描述,验收标准\r\n登录,"带逗号,\n""引号""",验证';
  assert.match(fromFile('蓝湖', csv)[0].prompt, /带逗号,\n"引号"/);
  assert.equal(fromFile('企业微信', '任务名称\t备注\n同步\t今日')[0].title, '同步');
  for (const bad of ['{}', '[]', '标题,描述\n"test,xx', '标题,描述\na,b,c', '标题,标题\na,b', '{"issues":[null]}',
    JSON.stringify(Array(101).fill({ title: 'test' })), 'a'.repeat(100001)]) assert.throws(() => fromFile('GitHub', bad));
  assert.throws(() => fromFile('未知', 'hello'));
});

test('在线读取只允许匹配来源的 HTTPS 链接，取消不发请求', async () => {
  const link = 'https://github.com/org/repo/issues/11?query=private#ignored';
  for (const invalid of ['https://github.com.evil.invalid/a/b/issues/1', 'http://github.com/a/b/issues/1',
    'https://x@github.com/a/b/issues/1', 'https://github.com:8080/a/b/issues/1', 'https://github.com/a/b/pull/1',
    'https://127.0.0.1/a/b/issues/1']) assert.throws(() => endpoint('GitHub', invalid));
  assert.throws(() => endpoint('Figma', link));
  let calls = 0;
  const result = await readExternal({ source: 'GitHub', link, token: '' }, () => false, () => { calls++; });
  assert.equal(calls, 0);
  assert.deepEqual(result, { canceled: true });
});

test('单次 HTTPS GET 读取 GitHub Issue 和 Figma 节点，不返回令牌、外部控制字段或其他节点', async () => {
  const token = 'temp-private-key';
  const confirm = info => { assert.doesNotMatch(JSON.stringify(info), /temp-private-key|query=private/); return true; };
  const request = { source: 'GitHub', link: 'https://github.com/org/repo/issues/11?query=private', token };
  const result = await readExternal(request, confirm, (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/org/repo/issues/11');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Authorization, 'Bearer ' + token);
    return Response.json({ title: '导出', body: token, command: 'never' });
  });
  assert.doesNotMatch(JSON.stringify(result), /temp-private-key|never|query=private/);
  assert.equal(result.drafts[0].title, '导出');
  const figma = { source: 'Figma', link: 'https://www.figma.com/design/document/demo?node-id=11-2&t=secret', token };
  const response = await readExternal(figma, confirm, (url, options) => {
    assert.equal(url, 'https://api.figma.com/v1/files/document/nodes?ids=11%3A2&depth=2');
    assert.equal(options.headers['X-Figma-Token'], token);
    assert.equal(options.headers.Authorization, undefined);
    return Response.json({ nodes: { '11:2': { document: { name: '详情页', children: [{ characters: '历史订单' }] } }, other: 'hidden' } });
  });
  assert.match(response.drafts[0].prompt, /历史订单/);
  assert.doesNotMatch(JSON.stringify(response), /hidden|t=secret/);
  await assert.rejects(readExternal({ ...figma, token: '' }, confirm), /令牌/);
  await assert.rejects(readExternal(figma, confirm, () => Response.json({ nodes: { '11:2': null } })), /未找到/);
});
test('失败只显示可操作提示，不暴露服务原文或请求信息', async () => {
  const args = { source: 'GitHub', link: 'https://github.com/org/repo/issues/11', token: 'secret' };
  for (const status of [401, 403, 404, 429, 500]) {
    const result = await readExternal(args, () => true, () => new Response('secret', { status }));
    assert.ok(result.error.includes(String(status)));
    assert.doesNotMatch(result.error, /secret/);
  }
  await assert.rejects(readExternal(args, () => true, () => { throw new Error('secret'); }), /^Error: 读取失败/);
  await assert.rejects(readExternal(args, () => true, () => Response.json({ title: 'test', pull_request: {} })), /PR/);
  const oversized = await readExternal(args, () => true, () => new Response('a'.repeat(2100000)));
  assert.match(oversized.error, /2 MB/);
});

test('按项目识别重复导入，不跨项目去重，也不阻止同一需求另存新版', () => {
  const { unseen } = require('../src/renderer/external-tasks');
  const entries = fromFile('企业微信', '标题,备注\n同步,一次\n同步,一次\n发布,第二项');
  assert.equal(unseen(entries, [], null, '导出').length, 2);
  const link = 'https://github.com/org/repo/issues/9';
  const requirement = { versions: [{ source: link, plan: [{ draft: entries[0] }] }] };
  assert.deepEqual(unseen(entries, [requirement], null, '导出'), [entries[2]]);
  assert.deepEqual(unseen(entries, [requirement], null, link), []);
  assert.equal(unseen(entries, [requirement], requirement, link).length, 2);
});
