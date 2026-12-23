'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { runInNewContext } = require('node:vm');
const source = readFileSync(require.resolve('../src/renderer/requirements.js'), 'utf8');

function element(tag) {
  return {
    tag, children: [], dataset: {}, setAttribute() {}, showModal() { this.open = true; }, close() { this.open = false; },
    append(child) { this.children.push(child); }, replaceChildren() { this.children = []; },
    get firstElementChild() { return this.children[0]; }, get lastElementChild() { return this.children.at(-1); },
    find(name) { return this.tag === name ? this : this.children.map(child => child.find(name)).find(Boolean); },
  };
}

function fixture() {
  const storage = new Map();
  const root = element('div');
  const context = {
    crypto: require('node:crypto'), modeReady: true, switchingRepo: false, loadFailed: false, demoMode: false,
    activeRepo: { repoPath: '/a' }, state: { tasks: [] }, startingShift: false, backgroundActive: true,
    inFlight: new Map(), localActionId: null, stoppingLocal: false, project: { requirements: [], conversations: [] },
    document: { body: element('body'), createElement: element, getElementById: () => root },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    getWorkbenchData: () => context.project, persistState: () => assert.fail('运行中不能保存快照'), renderAll() {},
    showToast(message) { context.warning = message; },
  };
  runInNewContext(source, context);
  return { context, root, storage, key: context.requirementDraftKey() };
}

test('同仓刷新保留输入，存储异常不清空，切仓后旧按钮不可保存', () => {
  const { context, root, storage, key } = fixture();
  context.renderRequirements();
  const input = root.find('textarea');
  input.value = '未完成';
  context.project = structuredClone(context.project);
  context.renderRequirements();
  assert.equal(root.find('textarea'), input);
  const save = root.firstElementChild.lastElementChild;
  storage.set(key, '{');
  save.onclick();
  assert.equal(input.value, '未完成');
  assert.equal(storage.get(key), '{');
  context.activeRepo = { repoPath: '/b' };
  context.renderRequirements();
  save.onclick();
  assert.match(context.warning, /切换/);
  assert.notEqual(root.find('textarea'), input);
  assert.equal(storage.size, 1);
});

test('在途编辑跨刷新、结束仍另存独立副本，切仓时禁止保存', () => {
  const { context, key, storage } = fixture();
  const original = { id: 'R-old', title: '原稿', versions: [{ version: 3, original: '原稿', goal: '', scope: '', exclusions: '', plan: [], acceptanceCriteria: [] }] };
  context.project.requirements.push(original);
  context.editRequirement(original);
  const dialog = context.document.body.lastElementChild;
  dialog.find('textarea').value = '副本';
  context.activeRepo = { repoPath: '/b' };
  dialog.lastElementChild.onclick();
  assert.equal(dialog.open, true);
  assert.equal(storage.size, 0);
  context.activeRepo = { repoPath: '/a' };
  context.project = structuredClone(context.project);
  context.backgroundActive = false;
  dialog.lastElementChild.onclick();
  assert.equal(dialog.open, false);
  assert.deepEqual(context.project.requirements, [original]);
  const [copy] = context.readRequirementCopies(key);
  assert.equal(copy.title, '副本');
  assert.notEqual(copy.id, original.id);
  assert.equal(copy.versions[0].version, 1);
});

test('锁定与跨仓禁止导入，失败可重试，清理失败不会重复建档', async () => {
  const { context, key } = fixture();
  const copy = context.createRequirementDraft('新需求');
  assert.equal(context.project.requirements.length, 0);
  const importCopy = () => context.importRequirementCopy(key, copy.id);
  await assert.rejects(importCopy(), /运行结束/);
  context.backgroundActive = false;
  context.activeRepo.repoPath = '/b';
  await assert.rejects(importCopy(), /原仓库/);
  context.activeRepo.repoPath = '/a';
  context.persistState = () => false;
  await assert.rejects(importCopy(), /保留/);
  assert.equal(context.project.requirements.length, 0);
  assert.equal(context.readRequirementCopies(key).length, 1);
  context.persistState = () => true;
  const write = context.localStorage.setItem;
  context.localStorage.setItem = () => { throw new Error('quota'); };
  await assert.rejects(importCopy(), /quota/);
  context.localStorage.setItem = write;
  await importCopy();
  assert.equal(context.readRequirementCopies(key).length, 0);
  assert.equal(context.project.requirements.length, 1);
  assert.equal(context.state.tasks.length, 0);
});
