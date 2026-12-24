'use strict';

const fileSystem = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const windowsEpoch = 116444736000000000n;
const maximumReceiptBytes = 32 * 1024 * 1024;

function receiptFailure() {
  return Object.assign(new Error('Windows 原生 ACL 回执无效或源文件已变化，已阻止 Git 发布。'), { code: 'TEAM_GIT_STAGING_CONFLICT' });
}

function fileKey(filename) {
  return path.normalize(filename).toLowerCase();
}

function contentHash(contents) {
  return createHash('sha256').update(contents).digest('hex');
}

function fingerprint(statistics) {
  return { device: statistics.dev, inode: statistics.ino, mode: statistics.mode, size: statistics.size,
    modified: statistics.mtimeMs, changed: statistics.ctimeMs, links: statistics.nlink };
}

function sameFingerprint(expected, current) {
  return Object.keys(expected).length === Object.keys(current).length &&
    Object.keys(expected).every(key => expected[key] === current[key]);
}

function compareProtectedFingerprint(stage, filename, expected, current) {
  if (sameFingerprint(expected, current)) return true;
  const evidence = stage?.aclEvidence?.get(fileKey(filename));
  if (!evidence || !sameFingerprint(expected, evidence.originalFingerprint)) return false;
  const precise = fileSystem.lstatSync(filename, { bigint: true });
  return precise.ctimeNs === evidence.finalChangeTime && precise.dev.toString() === evidence.device &&
    precise.ino.toString() === evidence.inode &&
    sameFingerprint(expected, { ...current, changed: expected.changed });
}

function collectOriginalFiles(stage) {
  const files = new Map();
  function add(filename, snapshot, allowWritable = false) {
    if (!snapshot) return;
    const record = { filename, contents: snapshot.contents,
      fingerprint: snapshot.fingerprint || fingerprint(snapshot.statistics), allowWritable };
    const key = fileKey(filename);
    const previous = files.get(key);
    if (previous && (!previous.contents.equals(record.contents) || !sameFingerprint(previous.fingerprint, record.fingerprint))) {
      throw receiptFailure();
    }
    files.set(key, record);
  }
  for (const [relative, entry] of stage.originalSnapshot) {
    if (entry.kind === 'file') add(path.join(stage.operation.repository.commonDirectory, ...relative.split('/')), entry);
  }
  if (stage.originalPointer) add(path.join(stage.worktreePath, '.git'), stage.originalPointer, true);
  for (const record of stage.configurationSnapshots) add(record.filename, record.snapshot);
  if (stage.hooksSnapshot) {
    for (const [relative, entry] of stage.hooksSnapshot) {
      if (entry.kind === 'file') add(path.join(stage.originalHookDirectory, ...relative.split('/')), entry);
    }
  }
  if (stage.externalIndex) add(stage.externalIndex.filename, stage.externalIndex.snapshot);
  return files;
}

function prepareAclReceipt(stage) {
  if (process.platform !== 'win32') return null;
  const files = collectOriginalFiles(stage);
  if (files.size > 30000) throw receiptFailure();
  for (const record of files.values()) {
    const current = fileSystem.lstatSync(record.filename);
    if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1 ||
        !compareProtectedFingerprint(stage, record.filename, record.fingerprint, fingerprint(current))) throw receiptFailure();
    record.precise = fileSystem.lstatSync(record.filename, { bigint: true });
    record.contentHash = contentHash(record.contents);
  }
  const directory = fileSystem.mkdtempSync(path.join(stage.request.environment.TMPDIR, 'acl-receipt-'));
  const request = { path: path.join(directory, 'receipt.json'), nonce: randomUUID(), inputs: [...files.values()].map(record => record.filename) };
  return { request, files, directory };
}

function fileTimeToNanoseconds(value) {
  if (typeof value !== 'string' || !/^\d{1,20}$/.test(value)) throw receiptFailure();
  return (BigInt(value) - windowsEpoch) * 100n;
}

function validateState(state, record, precise, before) {
  if (!state || !Number.isSafeInteger(state.size) || state.size !== record.fingerprint.size ||
      state.contentHash !== record.contentHash || !/^[a-f0-9]{64}$/.test(state.aclHash || '')) throw receiptFailure();
  const changeTime = fileTimeToNanoseconds(state.changeTime);
  const lastWriteTime = fileTimeToNanoseconds(state.lastWriteTime);
  if (changeTime !== precise.ctimeNs || lastWriteTime !== precise.mtimeNs) throw receiptFailure();
  if (!before && (precise.dev.toString() !== record.precise.dev.toString() || precise.ino.toString() !== record.precise.ino.toString())) {
    throw receiptFailure();
  }
  return changeTime;
}

function acceptAclReceipt(stage, context) {
  if (!context) return;
  const statistics = fileSystem.lstatSync(context.request.path);
  if (!statistics.isFile() || statistics.isSymbolicLink() || statistics.nlink !== 1 || statistics.size > maximumReceiptBytes) throw receiptFailure();
  const descriptor = fileSystem.openSync(context.request.path, fileSystem.constants.O_RDONLY | (fileSystem.constants.O_NOFOLLOW || 0));
  let receipt;
  try {
    const opened = fileSystem.fstatSync(descriptor);
    if (!sameFingerprint(fingerprint(statistics), fingerprint(opened))) throw receiptFailure();
    receipt = JSON.parse(fileSystem.readFileSync(descriptor, 'utf8'));
    if (!sameFingerprint(fingerprint(opened), fingerprint(fileSystem.fstatSync(descriptor)))) throw receiptFailure();
  } finally { fileSystem.closeSync(descriptor); }
  if (receipt.version !== 1 || receipt.nonce !== context.request.nonce || receipt.verified !== true ||
      receipt.jobDrained !== true || receipt.aclRestored !== true || !Array.isArray(receipt.files) || receipt.files.length !== context.files.size) {
    throw receiptFailure();
  }
  const accepted = new Map(stage.aclEvidence || []);
  const seen = new Set();
  for (const item of receipt.files) {
    if (typeof item.path !== 'string') throw receiptFailure();
    const key = fileKey(item.path);
    const expected = context.files.get(key);
    if (!expected || seen.has(key) || (!expected.allowWritable && item.readOnly !== true) || typeof item.readOnly !== 'boolean') throw receiptFailure();
    seen.add(key);
    const currentStatistics = fileSystem.lstatSync(expected.filename);
    const current = fingerprint(currentStatistics);
    const precise = fileSystem.lstatSync(expected.filename, { bigint: true });
    if (!currentStatistics.isFile() || currentStatistics.isSymbolicLink() || currentStatistics.nlink !== 1 ||
        !sameFingerprint(expected.fingerprint, { ...current, changed: expected.fingerprint.changed }) ||
        typeof item.volume !== 'string' || !/^\d+$/.test(item.volume) ||
        BigInt(item.volume) !== precise.dev ||
        typeof item.fileId !== 'string' || !/^\d+$/.test(item.fileId) || BigInt(item.fileId) !== precise.ino ||
        item.before?.aclHash !== item.after?.aclHash) throw receiptFailure();
    const originalChangeTime = validateState(item.before, expected, expected.precise, true);
    const finalChangeTime = validateState(item.after, expected, precise, false);
    if (finalChangeTime < originalChangeTime) throw receiptFailure();
    if (contentHash(fileSystem.readFileSync(expected.filename)) !== expected.contentHash) throw receiptFailure();
    const previous = accepted.get(key);
    if (previous && (previous.finalChangeTime !== originalChangeTime || previous.aclHash !== item.before.aclHash)) throw receiptFailure();
    accepted.set(key, { originalFingerprint: expected.fingerprint, finalChangeTime,
      device: precise.dev.toString(), inode: precise.ino.toString(), aclHash: item.after.aclHash });
  }
  // Publish the evidence only when the entire native receipt has passed, never one file at a time.
  stage.aclEvidence = accepted;
}

module.exports = { prepareAclReceipt, acceptAclReceipt, compareProtectedFingerprint, fileTimeToNanoseconds };
