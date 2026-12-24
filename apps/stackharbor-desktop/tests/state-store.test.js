'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadState, saveState, listBackups, restoreBackup } = require('../src/state-store');

function temporaryState(context) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-store-'));
  context.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return path.join(directory, 'state.json');
}

function snapshot(revision) {
  const repo = { repoPath: '/project', branch: 'main' };
  const queue = { nextIdNum: revision, tasks: [{ id: 'T-01', logs: [] }] };
  return { version: 1, selectedRepo: repo.repoPath, repositories: { [repo.repoPath]: { repo, queue } } };
}

test('missing file, legacy flat queue, and unchanged formatted JSON', context => {
  const file = temporaryState(context);
  assert.equal(loadState(file), null);
  const legacy = { shiftCapUsd: 12, tasks: [{ id: 'T-01' }] };
  const original = JSON.stringify(legacy, null, 2);
  fs.writeFileSync(file, original);
  assert.deepEqual(loadState(file), legacy);
  assert.deepEqual(saveState(file, { tasks: legacy.tasks, shiftCapUsd: 12 }), { ok: true });
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.deepEqual(listBackups(file), []);
  assert.equal(saveState(file, snapshot(1)).ok, true);
  assert.deepEqual(restoreBackup(file, 1), legacy);
  assert.deepEqual(loadState(file), legacy);
});

test('three previous versions, newest first, with private permissions and undoable restore', context => {
  const file = temporaryState(context);
  for (let revision = 1; revision <= 5; revision++) {
    assert.deepEqual(saveState(file, snapshot(revision)), { ok: true });
  }
  const backups = listBackups(file);
  assert.deepEqual(backups.map(entry => entry.index), [1, 2, 3]);
  for (const { index, date } of backups) {
    assert.equal(new Date(date).toISOString(), date);
    assert.deepEqual(loadState(`${file}.bak${index}`), snapshot(5 - index));
  }
  const directory = path.dirname(file);
  assert.equal(fs.readdirSync(directory).length, 5);
  for (const name of fs.readdirSync(directory)) {
    const isParts = name === 'state.json.parts';
    assert.equal(fs.statSync(path.join(directory, name)).mode & 0o777, isParts ? 0o700 : 0o600);
    if (isParts) for (const part of fs.readdirSync(file + '.parts')) {
      assert.equal(fs.statSync(path.join(file + '.parts', part)).mode & 0o777, 0o600);
    }
  }
  assert.deepEqual(restoreBackup(file, 3), snapshot(2));
  assert.deepEqual(loadState(file), snapshot(2));
  assert.deepEqual(restoreBackup(file, 1), snapshot(5));
});

test('invalid versions and malformed queues cannot replace good data or be overwritten', context => {
  const file = temporaryState(context);
  const mismatch = snapshot(1);
  mismatch.repositories['/project'].repo.repoPath = '/other';
  const broken = snapshot(1);
  broken.repositories['/project'].queue.tasks = [null];
  for (const invalid of [null, [], {}, { version: 2, tasks: [] }, { version: 1, repositories: [] }, mismatch, broken]) {
    fs.writeFileSync(file, JSON.stringify(snapshot(1)));
    assert.equal(saveState(file, invalid).ok, false);
    assert.deepEqual(loadState(file), snapshot(1));
    fs.writeFileSync(file, JSON.stringify(invalid));
    assert.throws(() => loadState(file));
    assert.equal(saveState(file, snapshot(2)).ok, false);
    assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(invalid));
  }
  assert.deepEqual(listBackups(file), []);
});

test('explicit recovery preserves damaged bytes separately without rotating valid history', context => {
  const file = temporaryState(context);
  saveState(file, snapshot(1));
  saveState(file, snapshot(2));
  const history = listBackups(file);
  const damaged = Buffer.from([123, 255, 0]);
  fs.writeFileSync(file, damaged);
  assert.throws(() => loadState(file));
  assert.equal(saveState(file, snapshot(3)).ok, false);
  for (const index of [0, 2, 4, '1', '../']) assert.throws(() => restoreBackup(file, index));
  assert.deepEqual(fs.readFileSync(file), damaged);
  assert.deepEqual(restoreBackup(file, 1), snapshot(1));
  assert.deepEqual(listBackups(file), history);
  const directory = path.dirname(file);
  const preserved = fs.readdirSync(directory).find(name => name.includes('.corrupt-'));
  assert.deepEqual(fs.readFileSync(path.join(directory, preserved)), damaged);
  assert.equal(fs.statSync(path.join(directory, preserved)).mode & 0o777, 0o600);
});

test('damaged backup is unavailable and does not displace an older valid one', context => {
  const file = temporaryState(context);
  for (let revision = 1; revision <= 4; revision++) saveState(file, snapshot(revision));
  fs.writeFileSync(`${file}.bak2`, '{');
  assert.deepEqual(listBackups(file).map(entry => entry.index), [1, 3]);
  assert.throws(() => restoreBackup(file, 2));
  assert.deepEqual(loadState(file), snapshot(4));
  assert.equal(saveState(file, snapshot(5)).ok, true);
  assert.equal(listBackups(file).length, 3);
  assert.deepEqual(restoreBackup(file, 3), snapshot(1));
});

test('旧版迁移后日志、差异、执行记录、报告分开保存，重复数据复用且三代备份可回退', context => {
  const file = temporaryState(context);
  const old = snapshot(0);
  fs.writeFileSync(file, JSON.stringify(old));
  const revision = i => {
    const value = snapshot(i);
    const queue = value.repositories['/project'].queue;
    Object.assign(queue.tasks[0], { logs: ['log-only'], diffs: [{ file: 'diff-only' }], runs: [{ id: 'run-only' }] });
    queue.lastShiftReport = { summary: 'report-only' };
    return value;
  };
  assert.equal(saveState(file, revision(1)).ok, true);
  assert.deepEqual(loadState(file + '.bak1'), old);
  const manifest = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(manifest, /-only|T-01/);
  assert.equal(JSON.parse(manifest).version, 2);
  assert.deepEqual(loadState(file), revision(1));
  for (let i = 2; i < 8; i++) assert.deepEqual(saveState(file, revision(i)), { ok: true });
  const parts = fs.readdirSync(file + '.parts');
  assert.equal(parts.length, 8);
  for (const field of ['logs', 'diffs', 'report', 'runs']) assert.equal(parts.filter(name => name.startsWith(field)).length, 1);
  assert.deepEqual(restoreBackup(file, 3), revision(4));
  assert.deepEqual(restoreBackup(file, 1), revision(7));
});

test('篡改索引、遗失或替换分片不会被空数据覆盖，恢复保留损坏现场', context => {
  const file = temporaryState(context);
  for (let i = 1; i <= 3; i++) assert.equal(saveState(file, snapshot(i)).ok, true);
  const raw = fs.readFileSync(file);
  const manifest = JSON.parse(raw);
  const refs = manifest.repositories['/project'].queue;
  const shard = path.join(file + '.parts', 'queue-' + refs.queue + '.json');
  delete refs.logs;
  fs.writeFileSync(file, JSON.stringify(manifest));
  assert.throws(() => loadState(file), /索引校验/);
  fs.writeFileSync(file, raw);
  fs.writeFileSync(shard, '{}');
  assert.throws(() => loadState(file), /分片校验/);
  assert.equal(saveState(file, snapshot(4)).ok, false);
  fs.unlinkSync(shard);
  assert.throws(() => loadState(file), /分片缺失/);
  fs.symlinkSync(file, shard);
  assert.throws(() => loadState(file), /独立文件/);
  assert.deepEqual(restoreBackup(file, 1), snapshot(2));
  assert.deepEqual(loadState(file), snapshot(2));
  assert.ok(fs.readdirSync(path.dirname(file)).some(name => name.includes('.corrupt-')));
});

test('拒绝向符号链接指向的目录保存分片', context => {
  const file = temporaryState(context);
  fs.symlinkSync(path.dirname(file), file + '.parts');
  assert.equal(saveState(file, snapshot(1)).ok, false);
  assert.equal(fs.existsSync(file), false);
});

test('旧批次运行中不切换布局，首次空闲保存迁移，下一批保持新版格式', context => {
  const file = temporaryState(context);
  fs.writeFileSync(file, JSON.stringify(snapshot(0)));
  const active = snapshot(1);
  active.repositories['/project'].queue.shiftActive = true;
  assert.equal(saveState(file, active).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).version, 1);
  assert.equal(fs.existsSync(file + '.parts'), false);
  assert.equal(saveState(file, snapshot(2)).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).version, 2);
  assert.deepEqual(loadState(file + '.bak1'), active);
  assert.equal(saveState(file, active).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(file)).version, 2);
});
