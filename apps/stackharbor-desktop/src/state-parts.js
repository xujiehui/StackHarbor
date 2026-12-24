'use strict';

// Only the on-disk format changes. Renderer, IPC and the engine continue to use v1.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const columns = ['logs', 'diffs', 'runs'];
const kinds = ['queue', 'report', ...columns];
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

function partsRoot(file) {
  return file.replace(/\.bak[123]$/, '') + '.parts';
}

function checkedDirectory(file, create) {
  const directory = partsRoot(file);
  if (create) fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat?.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077))) {
    throw new SyntaxError('状态分片目录缺失或权限异常');
  }
  return directory;
}

function filename(kind, hash) {
  if (!kinds.includes(kind) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new SyntaxError('状态分片引用无效');
  }
  return `${kind}-${hash}.json`;
}

function checkedBytes(file, hash) {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1) throw new SyntaxError('状态分片缺失或不是独立文件');
  const bytes = fs.readFileSync(file);
  if (digest(bytes) !== hash) throw new SyntaxError('状态分片校验失败，请恢复之前的备份');
  return bytes;
}

function writePart(directory, kind, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  const hash = digest(bytes);
  const file = path.join(directory, filename(kind, hash));
  if (fs.lstatSync(file, { throwIfNoEntry: false })) {
    checkedBytes(file, hash);
    return hash;
  }
  const temporary = file + '.tmp-' + randomUUID();
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
  return hash;
}

function encodeState(file, state) {
  if (state.version !== 1) return Buffer.from(JSON.stringify(state));
  const directory = checkedDirectory(file, true);
  const manifest = { ...state, version: 2, repositories: {} };
  for (const [repo, profile] of Object.entries(state.repositories)) {
    const { tasks, lastShiftReport, ...settings } = profile.queue;
    const base = tasks.map(task => ({ ...task }));
    const parts = {};
    for (const field of columns) {
      const entries = [];
      base.forEach((task, index) => {
        if (!Object.hasOwn(task, field)) return;
        entries.push([index, task[field]]);
        delete task[field];
      });
      if (entries.length) parts[field] = writePart(directory, field, entries);
    }
    if (lastShiftReport !== undefined) parts.report = writePart(directory, 'report', lastShiftReport);
    parts.queue = writePart(directory, 'queue', { tasks: base, ...settings });
    Object.defineProperty(manifest.repositories, repo, { enumerable: true, value: { ...profile, queue: parts } });
  }
  // Windows uses profile ACLs rather than Unix mode bits and cannot open directories for fsync.
  if (process.platform !== 'win32') {
    const descriptor = fs.openSync(directory, 'r');
    try { fs.fsyncSync(descriptor); }
    catch (error) {
      // Some volumes do not support fsync on directory descriptors.
      if (!['EINVAL', 'ENOTSUP'].includes(error.code)) throw error;
    } finally { fs.closeSync(descriptor); }
  }
  manifest.integrity = digest(JSON.stringify(manifest.repositories));
  return Buffer.from(JSON.stringify(manifest));
}

function decodeState(file, manifest) {
  if (!manifest.repositories || manifest.integrity !== digest(JSON.stringify(manifest.repositories))) {
    throw new SyntaxError('状态索引校验失败');
  }
  delete manifest.integrity;
  const directory = checkedDirectory(file, false);
  if (!manifest.repositories || typeof manifest.repositories !== 'object' || Array.isArray(manifest.repositories)) {
    throw new SyntaxError('仓库索引无效');
  }
  for (const profile of Object.values(manifest.repositories)) {
    const parts = profile?.queue;
    if (!parts || !Object.hasOwn(parts, 'queue') || Object.keys(parts).some(field => !kinds.includes(field))) {
      throw new SyntaxError('状态分片索引不完整');
    }
    function read(kind) {
      const name = filename(kind, parts[kind]);
      return JSON.parse(checkedBytes(path.join(directory, name), parts[kind]));
    }
    const queue = read('queue');
    if (!Array.isArray(queue?.tasks)) throw new SyntaxError('任务分片无效');
    for (const field of columns) {
      if (!Object.hasOwn(parts, field)) continue;
      const entries = read(field);
      if (!Array.isArray(entries)) throw new SyntaxError('任务数据分片无效');
      for (const entry of entries) {
        const i = entry?.[0];
        const task = queue.tasks[i];
        if (!Array.isArray(entry) || entry.length !== 2 || !Number.isSafeInteger(i) || !task ||
            typeof task !== 'object' || Object.hasOwn(task, field)) throw new SyntaxError('分片任务索引无效');
        task[field] = entry[1];
      }
    }
    if (parts.report) queue.lastShiftReport = read('report');
    profile.queue = queue;
  }
  manifest.version = 1;
  return manifest;
}

// Only collect files owned by this store, after a successful manifest rename.
// Never collect if any recovery copy cannot be accounted for.
function collectParts(file, backups) {
  if (!fs.existsSync(partsRoot(file))) return;
  const directory = checkedDirectory(file, false);
  const used = new Set();
  const prefix = path.basename(file);
  if (fs.readdirSync(path.dirname(file)).some(name => name.startsWith(prefix) && name.includes('.corrupt-'))) return;
  for (const copy of [file, ...backups]) {
    const stat = fs.lstatSync(copy, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile()) return;
    const manifest = JSON.parse(fs.readFileSync(copy, 'utf8'));
    if (manifest.version === 2) {
      if (manifest.integrity !== digest(JSON.stringify(manifest.repositories))) return;
      for (const profile of Object.values(manifest.repositories)) {
        for (const [kind, hash] of Object.entries(profile.queue)) used.add(filename(kind, hash));
      }
    }
  }
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isFile() && /^(?:queue|report|logs|diffs|runs)-[a-f0-9]{64}\.json$/.test(entry.name) && !used.has(entry.name)) {
      fs.unlinkSync(path.join(directory, entry.name));
    }
  }
}

module.exports = { encodeState, decodeState, collectParts };
