'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');

const { encodeState, decodeState, collectParts } = require('./state-parts');
const backupIndexes = [1, 2, 3];

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasTasks(queue) {
  return Array.isArray(queue?.tasks) && queue.tasks.every(isRecord);
}

function parseState(bytes, file) {
  let state;
  try {
    state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new SyntaxError('状态文件不是有效的 UTF-8 JSON');
  }
  if (!isRecord(state)) throw new SyntaxError('状态格式错误');
  if (!Object.hasOwn(state, 'version') && !Object.hasOwn(state, 'repositories') && hasTasks(state)) {
    return state;
  }
  if (state.version === 2 && file) state = decodeState(file, state);
  if (state.version !== 1) throw new SyntaxError('不支持的状态版本');
  if (!isRecord(state.repositories) || (state.selectedRepo != null &&
      (typeof state.selectedRepo !== 'string' || (state.selectedRepo && !Object.hasOwn(state.repositories, state.selectedRepo))))) {
    throw new SyntaxError('仓库列表或选中仓库无效');
  }
  for (const [repoPath, profile] of Object.entries(state.repositories)) {
    if (!repoPath || profile?.repo?.repoPath !== repoPath || !hasTasks(profile.queue)) {
      throw new SyntaxError('仓库路径或任务队列无效');
    }
  }
  return state;
}

function readFile(file) {
  const stats = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stats) return null;
  if (!stats.isFile()) throw new Error(`状态路径不是普通文件：${file}`);
  return fs.readFileSync(file);
}

function loadState(stateFile) {
  const bytes = readFile(stateFile);
  return bytes === null ? null : parseState(bytes, stateFile);
}

function backupPath(stateFile, index) {
  if (!backupIndexes.includes(index)) throw new RangeError('备份编号无效');
  return `${stateFile}.bak${index}`;
}

function listBackups(stateFile) {
  const backups = [];
  for (const index of backupIndexes) {
    const file = backupPath(stateFile, index);
    try {
      if (loadState(file)) backups.push({ index, date: fs.statSync(file).mtime.toISOString() });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return backups;
}

function restrictPermissions(file) {
  if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
}

function preserveOriginal(file) {
  restrictPermissions(file);
  fs.linkSync(file, `${file}.corrupt-${Date.now()}-${randomUUID()}`);
}

function rotateBackups(stateFile) {
  // Stop at the first gap so a missing or damaged slot cannot evict a good backup.
  let destination = 3;
  for (const index of backupIndexes) {
    const file = backupPath(stateFile, index);
    destination = index;
    try {
      if (!loadState(file)) break;
      restrictPermissions(file);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      preserveOriginal(file);
      break;
    }
  }
  for (; destination > 1; destination--) {
    fs.renameSync(backupPath(stateFile, destination - 1), backupPath(stateFile, destination));
  }
  // The primary is replaced by rename, never modified in place.
  const newest = backupPath(stateFile, 1);
  fs.rmSync(newest, { force: true });
  fs.linkSync(stateFile, newest);
}

function replaceState(stateFile, bytes, state, restoring) {
  const current = readFile(stateFile);
  let damaged = false;
  let deferMigration = false;
  if (current !== null) {
    try {
      const previous = parseState(current, stateFile);
      restrictPermissions(stateFile);
      if (isDeepStrictEqual(previous, state)) return;
      // A legacy batch must finish under its current storage layout. Only the
      // first idle save may migrate it. Already-migrated batches keep v2.
      if (state.version === 1 && Object.values(state.repositories).some(({ queue }) =>
        queue.shiftActive || queue.tasks.some(task => ['running', 'verifying'].includes(task.status)))) {
        deferMigration = JSON.parse(current).version !== 2;
      }
    } catch (error) {
      if (!restoring || !(error instanceof SyntaxError)) throw error;
      damaged = true;
    }
  } else {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  }

  if (!restoring && !deferMigration) bytes = encodeState(stateFile, state);
  const temporary = `${stateFile}.tmp-${randomUUID()}`;
  const descriptor = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    if (damaged) preserveOriginal(stateFile);
    else if (current !== null) rotateBackups(stateFile);
    fs.renameSync(temporary, stateFile);
    try { collectParts(stateFile, backupIndexes.map(index => backupPath(stateFile, index))); }
    catch (error) { console.warn('已保存，延后清理状态分片', error.message); }
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function saveState(stateFile, state) {
  try {
    const bytes = Buffer.from(JSON.stringify(state));
    replaceState(stateFile, bytes, parseState(bytes), false);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

function restoreBackup(stateFile, index) {
  const bytes = readFile(backupPath(stateFile, index));
  if (bytes === null) throw new Error('备份不存在');
  const state = parseState(bytes, stateFile);
  replaceState(stateFile, bytes, state, true);
  return state;
}

module.exports = { loadState, saveState, listBackups, restoreBackup };
