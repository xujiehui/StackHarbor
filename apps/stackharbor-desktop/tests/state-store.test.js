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
  assert.equal(fs.readdirSync(directory).length, 4);
  for (const name of fs.readdirSync(directory)) {
    assert.equal(fs.statSync(path.join(directory, name)).mode & 0o777, 0o600);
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
