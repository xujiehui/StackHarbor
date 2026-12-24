'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { acceptAclReceipt, compareProtectedFingerprint, fileTimeToNanoseconds } = require('../src/windows-acl-receipt');

const windowsEpoch = 116444736000000000n;
const digest = contents => createHash('sha256').update(contents).digest('hex');

function fingerprint(statistics) {
  return { device: statistics.dev, inode: statistics.ino, mode: statistics.mode, size: statistics.size,
    modified: statistics.mtimeMs, changed: statistics.ctimeMs, links: statistics.nlink };
}

function fileTime(nanoseconds) {
  return (nanoseconds / 100n + windowsEpoch).toString();
}

function createFixture(context) {
  const directory = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor-acl-proof-'));
  context.after(() => fileSystem.rmSync(directory, { recursive: true, force: true }));
  const originalStat = fileSystem.lstatSync;
  // APFS can have finer precision than FILETIME; emulate the Windows timestamp quantum for these protocol tests.
  context.mock.method(fileSystem, 'lstatSync', (filename, options) => {
    const statistics = originalStat(filename, options);
    if (options?.bigint) {
      statistics.ctimeNs -= statistics.ctimeNs % 100n;
      statistics.mtimeNs -= statistics.mtimeNs % 100n;
    }
    return statistics;
  });
  const filename = path.join(directory, 'source');
  const contents = Buffer.from('unchanged metadata\n');
  fileSystem.writeFileSync(filename, contents, { mode: 0o600 });
  const expected = { filename, contents, fingerprint: fingerprint(fileSystem.lstatSync(filename)),
    precise: fileSystem.lstatSync(filename, { bigint: true }), contentHash: digest(contents), allowWritable: false };
  const request = { path: path.join(directory, 'receipt.json'), nonce: 'fixture-nonce' };
  const receiptContext = { request, files: new Map([[path.normalize(filename).toLowerCase(), expected]]) };
  const state = statistics => ({ changeTime: fileTime(statistics.ctimeNs), lastWriteTime: fileTime(statistics.mtimeNs),
    size: contents.length, contentHash: expected.contentHash, aclHash: digest('original-acl') });
  const receipt = { version: 1, nonce: request.nonce, verified: true, jobDrained: true, aclRestored: true,
    files: [{ path: filename, volume: expected.precise.dev.toString(), fileId: expected.precise.ino.toString(),
      before: state(expected.precise), after: state(expected.precise), readOnly: true }] };
  const save = () => fileSystem.writeFileSync(request.path, JSON.stringify(receipt), { mode: 0o600 });
  return { filename, contents, expected, receipt, receiptContext, save, state };
}

test('FILETIME conversion is exact and malformed values cannot become timestamp evidence', () => {
  assert.equal(fileTimeToNanoseconds(windowsEpoch.toString()), 0n);
  assert.equal(fileTimeToNanoseconds((windowsEpoch + 1234567n).toString()), 123456700n);
  for (const value of [null, 123, '-1', '1e18', '12.3', '123456789012345678901']) {
    assert.throws(() => fileTimeToNanoseconds(value));
  }
});

test('ACL-only timestamp changes require a complete bound receipt, while later data changes still fail CAS', context => {
  const fixture = createFixture(context);
  fileSystem.chmodSync(fixture.filename, 0o644);
  fileSystem.chmodSync(fixture.filename, 0o600);
  fixture.receipt.files[0].after = fixture.state(fileSystem.lstatSync(fixture.filename, { bigint: true }));
  fixture.save();
  const stage = {};
  acceptAclReceipt(stage, fixture.receiptContext);
  assert.equal(compareProtectedFingerprint(stage, fixture.filename, fixture.expected.fingerprint,
    fingerprint(fileSystem.lstatSync(fixture.filename))), true);
  fileSystem.writeFileSync(fixture.filename, 'different metadata\n');
  assert.equal(compareProtectedFingerprint(stage, fixture.filename, fixture.expected.fingerprint,
    fingerprint(fileSystem.lstatSync(fixture.filename))), false);
});

test('missing job proof, wrong nonce, identity, ACL, or source write authority cannot authorize a CAS exception', context => {
  const fixture = createFixture(context);
  const originalReceipt = JSON.stringify(fixture.receipt);
  const corruptions = [
    receipt => { receipt.nonce = 'other-run'; },
    receipt => { receipt.jobDrained = false; },
    receipt => { receipt.aclRestored = false; },
    receipt => { receipt.files[0].fileId = (BigInt(receipt.files[0].fileId) + 1n).toString(); },
    receipt => { receipt.files[0].volume = (BigInt(receipt.files[0].volume) + 1n).toString(); },
    receipt => { receipt.files[0].after.aclHash = digest('changed-acl'); },
    receipt => { receipt.files[0].readOnly = false; },
    receipt => { receipt.files[0].before.changeTime = (BigInt(receipt.files[0].before.changeTime) + 1n).toString(); },
  ];
  for (const corrupt of corruptions) {
    const receipt = JSON.parse(originalReceipt);
    corrupt(receipt);
    fileSystem.writeFileSync(fixture.receiptContext.request.path, JSON.stringify(receipt));
    const stage = {};
    assert.throws(() => acceptAclReceipt(stage, fixture.receiptContext), { code: 'TEAM_GIT_STAGING_CONFLICT' });
    assert.equal(stage.aclEvidence, undefined);
  }
});

test('a receipt never substitutes for checking the current source bytes', context => {
  const fixture = createFixture(context);
  fixture.save();
  fileSystem.writeFileSync(fixture.filename, Buffer.alloc(fixture.contents.length, 'x'));
  assert.throws(() => acceptAclReceipt({}, fixture.receiptContext), { code: 'TEAM_GIT_STAGING_CONFLICT' });
});
