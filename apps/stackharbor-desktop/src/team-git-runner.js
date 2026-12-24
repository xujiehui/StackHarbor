'use strict';

const fileSystem = require('node:fs');
const childProcess = require('node:child_process');
const path = require('node:path');
const { buildSandboxInvocation, resolveHostExecutable } = require('./platform-sandbox');
const { prepareStaging, validateStagedResult, publishStagedResult, inspectRequest } = require('./team-git-staging');
const { prepareAclReceipt, acceptAclReceipt } = require('./windows-acl-receipt');

const maximumOutputBytes = 16 * 1024 * 1024;
const timeoutMilliseconds = 110000;

function decodeRequest(encoded) {
  if (typeof encoded !== 'string' || encoded.length > 256 * 1024 || !/^[a-zA-Z0-9+/]+={0,2}$/.test(encoded)) {
    throw new Error('Invalid staged Git runner request.');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) throw new Error('Non-canonical staged Git runner request.');
  const request = JSON.parse(bytes.toString('utf8'));
  if (request.version !== 1 || !request.environment || Array.isArray(request.environment) ||
      Object.entries(request.environment).some(([name, value]) => !name || /[=\0]/.test(name) || typeof value !== 'string' || value.includes('\0'))) {
    throw new Error('Unsupported staged Git runner request or environment.');
  }
  inspectRequest(request);
  return request;
}

function buildGitSandboxInvocation(stage, executable, args, aclReceipt) {
  const readPaths = new Set([stage.operation.repository.commonDirectory, stage.request.directory]);
  if (path.basename(stage.operation.repository.commonDirectory) === '.git') readPaths.add(path.dirname(stage.operation.repository.commonDirectory));
  if (stage.originalHookDirectory) readPaths.add(stage.originalHookDirectory);
  if (process.platform === 'win32') {
    const binaryDirectory = path.dirname(executable);
    const installationDirectory = /^mingw(?:32|64)$/i.test(path.basename(path.dirname(binaryDirectory)))
      ? path.dirname(path.dirname(binaryDirectory)) : path.dirname(binaryDirectory);
    readPaths.add(installationDirectory);
  }
  // Linked worktree registration is read-only. List must not mistake hidden worktrees for prunable ones.
  if (stage.operation.command === 'worktree' && stage.operation.readOnly) {
    for (const [relative, entry] of stage.originalSnapshot) {
      if (entry.kind !== 'file' || !/^worktrees\/[^/]+\/gitdir$/.test(relative)) continue;
      const pointer = entry.contents.toString('utf8').trimEnd();
      if (!path.isAbsolute(pointer) || path.basename(pointer) !== '.git' || /[\x00-\x1f\x7f]/.test(pointer)) throw new Error('Unsafe worktree registration in Git list.');
      const directory = path.dirname(pointer);
      if (fileSystem.existsSync(directory)) readPaths.add(directory);
    }
  }
  const writePaths = [stage.stageDirectory];
  if (!stage.operation.readOnly) writePaths.push(stage.worktreePath);
  return buildSandboxInvocation(executable, args, { cwd: stage.request.directory, writePaths,
    readPaths: [...readPaths], denyReadPaths: [], environment: stage.environment, network: false,
    ...(aclReceipt ? { aclReceipt } : {}) });
}

async function executeProtectedGit(stage, executable, args, lifecycle, options) {
  const receiptContext = prepareAclReceipt(stage);
  const invocation = buildGitSandboxInvocation(stage, executable, args, receiptContext?.request);
  const response = await runSandboxedChild(invocation, lifecycle, options);
  lifecycle.assertActive();
  if (receiptContext) {
    acceptAclReceipt(stage, receiptContext);
    (stage.aclReceiptDirectories ||= []).push(receiptContext.directory);
  }
  return response;
}

function runSandboxedChild(invocation, lifecycle, options = {}) {
  lifecycle.assertActive();
  return new Promise((resolve, reject) => {
    let child;
    let error;
    let outputBytes = 0;
    let killTimer;
    let finished = false;
    const stdout = [];
    const stderr = [];
    function killTree(signal) {
      if (!child?.pid) return;
      if (process.platform === 'win32') {
        const systemRoot = process.env.SystemRoot || process.env.WINDIR;
        if (!systemRoot || !path.isAbsolute(systemRoot)) {
          error ||= new Error('Windows cannot locate its process-tree terminator; publication is forbidden.');
          try { child.kill('SIGKILL'); } catch { /* The native helper may already have exited. */ }
          return;
        }
        const terminator = childProcess.spawn(path.join(systemRoot, 'System32', 'taskkill.exe'),
          ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
        terminator.once('error', () => {
          error ||= new Error('The Windows child process tree could not be terminated; publication is forbidden.');
          try { child.kill('SIGKILL'); } catch { /* Preserve staging even if the helper has gone. */ }
        });
      } else {
        try { process.kill(-child.pid, signal); }
        catch { try { child.kill(signal); } catch { /* Already stopped. */ } }
      }
    }
    function cancel() {
      error ||= Object.assign(new Error('Staged Git was stopped; its worktree and private metadata were retained.'), { code: 'TEAM_GIT_STAGING_STOPPED' });
      killTree('SIGTERM');
      killTimer ||= setTimeout(() => killTree('SIGKILL'), 1000);
    }
    try {
      child = childProcess.spawn(invocation.command, invocation.args, { cwd: options.cwd, env: invocation.env,
        detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (failure) { reject(failure); return; }
    lifecycle.child = child;
    lifecycle.cancelChild = cancel;
    const timeout = setTimeout(() => {
      lifecycle.stopped = true;
      cancel();
    }, options.timeoutMilliseconds ?? timeoutMilliseconds);
    for (const streamName of ['stdout', 'stderr']) {
      child[streamName].on('data', chunk => {
        if (finished) return;
        outputBytes += chunk.length;
        if (outputBytes > maximumOutputBytes) { lifecycle.stopped = true; cancel(); return; }
        (streamName === 'stdout' ? stdout : stderr).push(Buffer.from(chunk));
      });
    }
    child.once('error', failure => { error ||= failure; });
    // `exit` is not enough: hooks can still hold output pipes and the native helper owns descendants.
    child.once('close', (exitCode, signal) => {
      finished = true;
      clearTimeout(timeout);
      clearTimeout(killTimer);
      lifecycle.child = null;
      lifecycle.cancelChild = null;
      if (process.platform !== 'win32') killTree('SIGKILL');
      if (error || lifecycle.stopped || signal || !Number.isInteger(exitCode)) {
        reject(error || new Error('The sandboxed Git child did not exit cleanly; publication is forbidden.'));
        return;
      }
      resolve({ exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr) });
    });
    if (lifecycle.stopped) cancel();
  });
}

function mapPathQueryOutput(stage, output) {
  const { command, parameters } = stage.operation;
  if (command === 'worktree' && stage.operation.readOnly) {
    const originalMain = path.dirname(stage.operation.repository.commonDirectory);
    const privateMains = [stage.commonDirectory, path.dirname(stage.commonDirectory)];
    const delimiter = parameters.includes('-z') ? '\0' : '\n';
    const fields = output.toString('utf8').split(delimiter).map(field => {
      for (const privateMain of privateMains) {
        if (field === `worktree ${privateMain}`) return `worktree ${originalMain}`;
        if (!parameters.includes('--porcelain') && field.startsWith(`${privateMain} `)) return `${originalMain}${field.slice(privateMain.length)}`;
      }
      return field;
    });
    return Buffer.from(fields.join(delimiter));
  }
  if (command !== 'rev-parse') return output;
  const requested = parameters.filter(parameter => !['--path-format=absolute', '--path-format=relative'].includes(parameter));
  if (requested.length !== 1 || !['--git-common-dir', '--git-dir', '--absolute-git-dir'].includes(requested[0])) return output;
  const expectedPrivate = requested[0] === '--git-common-dir' ? stage.commonDirectory : stage.metadataDirectory;
  const value = output.toString('utf8').trimEnd();
  if (path.resolve(stage.request.directory, value) !== expectedPrivate) throw new Error('The staged Git path query returned an unexpected metadata location.');
  const original = requested[0] === '--git-common-dir' ? stage.operation.repository.commonDirectory : stage.operation.repository.metadataDirectory;
  return Buffer.from(`${parameters.includes('--path-format=relative') ? path.relative(stage.request.directory, original) || '.' : original}\n`);
}

async function runRequest(request, options = {}) {
  const lifecycle = { stopped: false, child: null, cancelChild: null,
    assertActive() { if (this.stopped) throw Object.assign(new Error('Staged Git was stopped; publication is forbidden.'), { code: 'TEAM_GIT_STAGING_STOPPED' }); } };
  const stop = () => { lifecycle.stopped = true; lifecycle.cancelChild?.(); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('SIGHUP', stop);
  const originalParent = process.ppid;
  const parentMonitor = setInterval(() => { if (process.ppid !== originalParent) stop(); }, 250);
  parentMonitor.unref();
  let stage;
  try {
    const executable = resolveHostExecutable('git', request.environment);
    // Late GIT_INDEX_FILE is used by engine.readWorktreeTree; no other late Git environment is trusted.
    stage = prepareStaging(request, { gitExecutable: executable, externalIndex: options.externalIndex });
    lifecycle.assertActive();
    const response = await executeProtectedGit(stage, executable, ['--no-optional-locks', ...request.args], lifecycle, { cwd: request.directory });
    lifecycle.assertActive();
    const canPublish = response.exitCode === 0 || (stage.operation.command === 'merge' && response.exitCode === 1);
    if (canPublish) {
      const result = validateStagedResult(stage, { exitCode: response.exitCode });
      if (!stage.operation.readOnly && result.taskReference) {
        // Git also verifies packed/original task tips; the host only parses new loose objects itself.
        const verified = await executeProtectedGit(stage, executable, ['--no-optional-locks', 'cat-file', '-t', result.taskReference],
          lifecycle, { cwd: request.directory });
        if (verified.exitCode !== 0 || verified.stdout.toString('utf8') !== 'commit\n') throw new Error('The staged task ref does not identify an existing commit.');
      }
      lifecycle.assertActive();
      await publishStagedResult(stage, result, { assertActive: () => lifecycle.assertActive() });
    }
    lifecycle.assertActive();
    return { ...response, stdout: mapPathQueryOutput(stage, response.stdout), stagingDirectory: stage.stageDirectory };
  } catch (error) {
    if (stage) error.stagingDirectory ||= stage.stageDirectory;
    throw error;
  } finally {
    clearInterval(parentMonitor);
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGHUP', stop);
  }
}

async function main() {
  try {
    if (process.argv.length !== 3) throw new Error('The staged Git runner accepts exactly one encoded request.');
    const request = decodeRequest(process.argv[2]);
    const response = await runRequest(request, { externalIndex: process.env.GIT_INDEX_FILE || request.environment.GIT_INDEX_FILE });
    process.stdout.write(response.stdout);
    process.stderr.write(response.stderr);
    if (response.exitCode !== 0) process.stderr.write(`\nStaged Git failed; retained private metadata: ${response.stagingDirectory}\n`);
    process.exitCode = response.exitCode;
  } catch (error) {
    process.stderr.write(`Staged Git stopped (${error.code || 'TEAM_GIT_STAGING_FAILED'}): ${error.message}\n`);
    if (error.stagingDirectory) process.stderr.write(`Retained private metadata: ${error.stagingDirectory}\n`);
    if (error.partialPublication) process.stderr.write('Publication may be partial. Inspect the journal and repository before any explicit recovery; do not automatically retry.\n');
    process.exitCode = 1;
  }
}

if (require.main === module) main();

module.exports = { decodeRequest, buildGitSandboxInvocation, runSandboxedChild, mapPathQueryOutput, runRequest };
