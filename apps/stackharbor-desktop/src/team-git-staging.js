'use strict';

const fileSystem = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { compareProtectedFingerprint } = require('./windows-acl-receipt');

const limits = Object.freeze({ files: 30000, fileBytes: 64 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024, objectBytes: 64 * 1024 * 1024, objects: 10000 });
const taskPattern = /^task-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const readCommands = new Set(['rev-parse', 'merge-base', 'diff', 'log', 'show', 'status', 'ls-files', 'ls-tree', 'rev-list', 'symbolic-ref']);
const worktreeFiles = new Set(['HEAD', 'commondir', 'gitdir', 'index', 'ORIG_HEAD', 'MERGE_HEAD',
  'MERGE_MSG', 'MERGE_MODE', 'AUTO_MERGE', 'COMMIT_EDITMSG', 'SQUASH_MSG', 'locked']);
const commonFiles = new Set(['HEAD', 'config', 'description', 'packed-refs', 'index', 'ORIG_HEAD',
  'FETCH_HEAD', 'MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'AUTO_MERGE', 'COMMIT_EDITMSG', 'SQUASH_MSG', 'shallow']);
const commonDirectories = new Set(['refs', 'logs', 'hooks', 'info', 'branches', 'worktrees']);
const mergeFiles = new Set(['index', 'ORIG_HEAD', 'MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE', 'AUTO_MERGE', 'SQUASH_MSG']);
const linuxSandboxSyntheticEntries = Object.freeze([
  '/.bash_profile', '/.bashrc', '/.gitconfig', '/.gitmodules', '/.idea', '/.mcp.json',
  '/.profile', '/.ripgreprc', '/.vscode', '/.zprofile', '/.zshrc',
]);

// Deliberately unsupported rather than silently discarding configuration or hooks.
const unsupportedConfigurations = Object.freeze(['config includes/conditional includes', 'relative core.hooksPath',
  'worktreeConfig, reftable and unknown repository extensions', 'split/sparse/version-4 indexes',
  'shallow-repository mutations, object alternates, grafts and replace refs',
  'submodule index entries, linked metadata and non-regular metadata files',
  'hook/driver executables outside the mounted repository, copied hook directory or system paths']);

function stagingFailure(message, code = 'TEAM_GIT_STAGING_UNSAFE') {
  return Object.assign(new Error(message), { code });
}

function isWithin(directory, candidate) {
  const relative = path.relative(directory, candidate);
  return !relative || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function requireCanonicalDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || path.normalize(directory) !== directory ||
      /[\x00-\x1f\x7f]/.test(directory)) throw stagingFailure('Git staging requires a canonical absolute directory.');
  const statistics = fileSystem.lstatSync(directory);
  if (!statistics.isDirectory() || statistics.isSymbolicLink() || fileSystem.realpathSync(directory) !== directory) {
    throw stagingFailure('Git staging refuses linked or reparse-point directories.');
  }
  // Check every existing ancestor, not just the final directory (junctions included).
  let ancestor = directory;
  while (path.dirname(ancestor) !== ancestor) {
    const ancestorStatistics = fileSystem.lstatSync(ancestor);
    if (!ancestorStatistics.isDirectory() || ancestorStatistics.isSymbolicLink() || fileSystem.realpathSync(ancestor) !== ancestor) {
      throw stagingFailure('Git staging refuses linked metadata ancestors.');
    }
    ancestor = path.dirname(ancestor);
  }
  return directory;
}

function requirePrivateDirectory(directory) {
  requireCanonicalDirectory(directory);
  const statistics = fileSystem.lstatSync(directory);
  if (process.platform !== 'win32' && (statistics.uid !== process.getuid() || (statistics.mode & 0o077))) {
    throw stagingFailure('The team-git temporary directory must be private to the current user.');
  }
  return directory;
}

function safeEntryName(name) {
  if (!name || name === '.' || name === '..' || /[\\/:\x00-\x1f\x7f]/.test(name) || /[. ]$/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
    throw stagingFailure('Unsupported or unsafe metadata entry name.');
  }
  return name;
}

function fingerprint(statistics) {
  return { device: statistics.dev, inode: statistics.ino, mode: statistics.mode, size: statistics.size,
    modified: statistics.mtimeMs, changed: statistics.ctimeMs, links: statistics.nlink };
}

function sameFingerprint(first, second) {
  return JSON.stringify(first) === JSON.stringify(second);
}

function readSafeFile(filename, maximumBytes = limits.fileBytes) {
  requireCanonicalDirectory(path.dirname(filename));
  const before = fileSystem.lstatSync(filename);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > maximumBytes ||
      fileSystem.realpathSync(filename) !== filename) throw stagingFailure('Unsafe, linked or oversized Git metadata file.');
  const descriptor = fileSystem.openSync(filename, fileSystem.constants.O_RDONLY | (fileSystem.constants.O_NOFOLLOW || 0));
  try {
    const opened = fileSystem.fstatSync(descriptor);
    if (!sameFingerprint(fingerprint(before), fingerprint(opened))) throw stagingFailure('Git metadata changed while opening it.', 'TEAM_GIT_STAGING_CONFLICT');
    const contents = fileSystem.readFileSync(descriptor);
    const after = fileSystem.fstatSync(descriptor);
    const current = fileSystem.lstatSync(filename);
    if (contents.length > maximumBytes || !sameFingerprint(fingerprint(opened), fingerprint(after)) ||
        !sameFingerprint(fingerprint(opened), fingerprint(current))) {
      throw stagingFailure('Git metadata changed while reading it.', 'TEAM_GIT_STAGING_CONFLICT');
    }
    return { contents, statistics: opened };
  } finally { fileSystem.closeSync(descriptor); }
}

function readOptionalFile(filename, maximumBytes) {
  return fileSystem.lstatSync(filename, { throwIfNoEntry: false }) ? readSafeFile(filename, maximumBytes) : null;
}

function textContents(contents) {
  const text = contents.toString('utf8');
  if (!Buffer.from(text).equals(contents) || text.includes('\0')) throw stagingFailure('Git metadata is not valid UTF-8 text.');
  return text;
}

function createExclusiveFile(filename, contents, mode = 0o600) {
  requireCanonicalDirectory(path.dirname(filename));
  const descriptor = fileSystem.openSync(filename, fileSystem.constants.O_WRONLY | fileSystem.constants.O_CREAT |
    fileSystem.constants.O_EXCL | (fileSystem.constants.O_NOFOLLOW || 0), mode);
  try {
    fileSystem.writeFileSync(descriptor, contents);
    fileSystem.fsyncSync(descriptor);
  } finally { fileSystem.closeSync(descriptor); }
}

function inspectMetadataName(relative, directory) {
  const components = relative.split('/');
  if (components.length === 1 && !(directory ? commonDirectories : commonFiles).has(relative)) {
    throw stagingFailure(`Unsupported Git metadata entry: ${relative}.`);
  }
  if (components[0] === 'info' && components.length > 1 && (components.length !== 2 || directory || !['attributes', 'exclude'].includes(components[1]))) {
    throw stagingFailure('Only repository info/attributes and info/exclude are supported.');
  }
  if (components[0] === 'branches' && components.length > 1) throw stagingFailure('Legacy Git branches metadata is unsupported.');
  if (components[0] === 'refs' && components[1] === 'replace') throw stagingFailure('Git replacement refs are unsupported.');
  if (components[0] === 'worktrees') {
    if (components.length === 2 && (!directory || !/^[a-zA-Z0-9._-]+$/.test(components[1]))) {
      throw stagingFailure('Unsupported linked-worktree metadata name.');
    }
    if (components.length === 3 && !(directory ? components[2] === 'logs' : worktreeFiles.has(components[2]))) {
      throw stagingFailure('Unsupported linked-worktree metadata.');
    }
    if (components.length > 3 && (relative.split('/').slice(2).join('/') !== 'logs/HEAD' || directory)) {
      throw stagingFailure('Unsupported nested linked-worktree metadata.');
    }
  }
}

function captureMetadataSnapshot(directory, options = {}) {
  requireCanonicalDirectory(directory);
  const entries = new Map();
  const pending = [{ directory, relative: '' }];
  let totalBytes = 0;
  let entryCount = 0;
  while (pending.length) {
    const current = pending.pop();
    for (const name of fileSystem.readdirSync(current.directory).sort()) {
      safeEntryName(name);
      const relative = current.relative ? `${current.relative}/${name}` : name;
      const filename = path.join(current.directory, name);
      if (options.ignore?.has(filename)) continue;
      if (++entryCount > (options.maximumFiles ?? limits.files)) throw stagingFailure('Git metadata exceeds the entry limit.');
      const statistics = fileSystem.lstatSync(filename);
      if (!current.relative && name === 'objects' && options.excludeObjects !== false) {
        requireCanonicalDirectory(filename);
        continue;
      }
      if (statistics.isDirectory() && !statistics.isSymbolicLink()) {
        requireCanonicalDirectory(filename);
        if (options.inspectNames !== false) inspectMetadataName(relative, true);
        if (!options.ignoreDirectories?.has(filename)) entries.set(relative, { kind: 'directory', device: statistics.dev, inode: statistics.ino });
        pending.push({ directory: filename, relative });
      } else {
        if (options.inspectNames !== false) inspectMetadataName(relative, false);
        const record = readSafeFile(filename, options.maximumFileBytes ?? limits.fileBytes);
        totalBytes += record.contents.length;
        if (totalBytes > (options.maximumTotalBytes ?? limits.totalBytes)) throw stagingFailure('Git metadata exceeds the total byte limit.');
        entries.set(relative, { kind: 'file', contents: record.contents, fingerprint: fingerprint(record.statistics) });
      }
    }
  }
  return entries;
}

function copyMetadataTree(source, destination, options = {}) {
  requireCanonicalDirectory(source);
  requirePrivateDirectory(destination);
  if (fileSystem.readdirSync(destination).length) throw stagingFailure('The staging metadata destination must be empty.');
  const snapshot = captureMetadataSnapshot(source, options);
  for (const [relative, entry] of snapshot) {
    const filename = path.join(destination, ...relative.split('/'));
    if (entry.kind === 'directory') fileSystem.mkdirSync(filename, { mode: 0o700 });
    else createExclusiveFile(filename, entry.contents, (entry.fingerprint.mode & 0o100) ? 0o700 : 0o600);
  }
  return snapshot;
}

function excludeLinuxSandboxSyntheticEntries(commonDirectory) {
  if (process.platform !== 'linux') return;
  const filename = path.join(commonDirectory, 'info', 'exclude');
  fileSystem.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const existing = fileSystem.existsSync(filename) ? fileSystem.readFileSync(filename, 'utf8') : '';
  const suffix = linuxSandboxSyntheticEntries.join('\n');
  const contents = existing ? `${existing.endsWith('\n') ? existing : `${existing}\n`}${suffix}\n` : `${suffix}\n`;
  fileSystem.writeFileSync(filename, contents, { mode: 0o600 });
}

function snapshotsEqual(first, second, compareIdentity = true) {
  if (first.size !== second.size) return false;
  for (const [relative, expected] of first) {
    const actual = second.get(relative);
    if (!actual || expected.kind !== actual.kind) return false;
    if (expected.kind === 'file') {
      if (!expected.contents.equals(actual.contents) || expected.fingerprint.mode !== actual.fingerprint.mode ||
          (compareIdentity && !sameFingerprint(expected.fingerprint, actual.fingerprint))) return false;
    } else if (compareIdentity && (expected.device !== actual.device || expected.inode !== actual.inode)) return false;
  }
  return true;
}

function decodeConfigValue(source) {
  let quoted = false;
  let result = '';
  for (let position = 0; position < source.length; position++) {
    const character = source[position];
    if (!quoted && ['#', ';'].includes(character)) break;
    if (character === '"') { quoted = !quoted; continue; }
    if (character === '\\') {
      const escaped = source[++position];
      const escapes = { n: '\n', t: '\t', b: '\b', '\\': '\\', '"': '"' };
      if (!Object.hasOwn(escapes, escaped)) throw stagingFailure('Unsupported Git config escape or continuation.');
      result += escapes[escaped];
    } else result += character;
  }
  if (quoted) throw stagingFailure('Unterminated Git config value.');
  return result.trim();
}

function parseConfiguration(contents) {
  const settings = new Map();
  let section = '';
  for (const sourceLine of textContents(contents).split(/\r?\n/)) {
    const line = sourceLine.trim();
    if (!line || /^[#;]/.test(line)) continue;
    if (line.startsWith('[')) {
      const match = /^\[([a-zA-Z][a-zA-Z0-9-]*)(?:\s+"([^"\\\x00-\x1f]*)")?\]\s*(?:[#;].*)?$/.exec(line);
      if (!match) throw stagingFailure('Unsupported Git configuration section syntax.');
      section = `${match[1].toLowerCase()}${match[2] !== undefined ? `.${match[2]}` : ''}`;
      if (['include', 'includeif'].includes(match[1].toLowerCase())) throw stagingFailure('Git configuration includes are unsupported; hooks will not be silently bypassed.');
      continue;
    }
    const match = /^([a-zA-Z][a-zA-Z0-9-]*)(?:\s*=\s*(.*))?$/.exec(line);
    if (!section || !match) throw stagingFailure('Unsupported Git configuration syntax.');
    settings.set(`${section}.${match[1].toLowerCase()}`, match[2] === undefined ? 'true' : decodeConfigValue(match[2]));
  }
  return settings;
}

function configPathValue(value) {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function configurationSources(environment, gitExecutable) {
  const candidates = [];
  const executableDirectory = path.dirname(gitExecutable);
  const isNullConfiguration = filename => process.platform === 'win32' ? /^NUL$/i.test(filename) : filename === '/dev/null';
  if (environment.GIT_CONFIG_NOSYSTEM !== '1' && environment.GIT_CONFIG_SYSTEM && !isNullConfiguration(environment.GIT_CONFIG_SYSTEM)) {
    candidates.push(path.resolve(environment.GIT_CONFIG_SYSTEM));
  } else if (environment.GIT_CONFIG_NOSYSTEM !== '1' && !environment.GIT_CONFIG_SYSTEM) {
    if (process.platform === 'win32') {
      const gitRoot = /^bin$/i.test(path.basename(executableDirectory)) && /^mingw(?:32|64)$/i.test(path.basename(path.dirname(executableDirectory)))
        ? path.dirname(path.dirname(executableDirectory))
        : /^(?:cmd|bin)$/i.test(path.basename(executableDirectory)) ? path.dirname(executableDirectory) : null;
      if (!gitRoot) throw stagingFailure('Unsupported Windows Git installation layout; the system configuration cannot be located safely.');
      candidates.push(path.join(gitRoot, 'etc', 'gitconfig'), path.join(gitRoot, 'mingw64', 'etc', 'gitconfig'),
        path.join(environment.ProgramData || path.join(path.parse(environment.SystemRoot || 'C:\\Windows').root, 'ProgramData'), 'Git', 'config'));
    } else candidates.push('/etc/gitconfig', path.resolve(executableDirectory, '..', 'etc', 'gitconfig'));
  }
  const home = environment.HOME || environment.USERPROFILE;
  if (environment.GIT_CONFIG_GLOBAL) {
    if (!isNullConfiguration(environment.GIT_CONFIG_GLOBAL)) candidates.push(path.resolve(environment.GIT_CONFIG_GLOBAL));
  } else {
    const configurationHome = environment.XDG_CONFIG_HOME || (home && path.join(home, '.config'));
    if (configurationHome) candidates.push(path.join(configurationHome, 'git', 'config'));
    if (home) candidates.push(path.join(home, '.gitconfig'));
  }
  return [...new Set(candidates.filter(Boolean).map(filename => path.resolve(filename)))];
}

function inspectRequest(request) {
  if (!request || !Array.isArray(request.args) || request.args.some(argument => typeof argument !== 'string' || argument.includes('\0')) ||
      request.args.length > 4096) throw stagingFailure('Invalid staged Git arguments.');
  let commandPosition = 0;
  while (['--no-optional-locks', '--literal-pathspecs'].includes(request.args[commandPosition])) commandPosition++;
  const command = request.args[commandPosition];
  const parameters = request.args.slice(commandPosition + 1);
  let readOnly = readCommands.has(command);
  let createWorktree = false;
  if (command === 'symbolic-ref' && (parameters.length !== 1 || parameters[0] !== 'HEAD')) throw stagingFailure('Only reading symbolic HEAD is supported.');
  if (command === 'worktree') {
    readOnly = parameters[0] === 'list' && parameters.slice(1).every(argument => ['--porcelain', '-z', '-v', '--verbose'].includes(argument));
    createWorktree = parameters.length === 5 && parameters[0] === 'add' && parameters[1] === '-b' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(parameters[4]);
    if (!readOnly && !createWorktree) throw stagingFailure('Unsupported staged Git worktree operation.');
  } else if (!readOnly) {
    if (command === 'add' && JSON.stringify(parameters) === JSON.stringify(['-A', '--', '.'])) { /* Exact engine operation. */ }
    else if (command === 'read-tree' && JSON.stringify(parameters) === JSON.stringify(['HEAD'])) { /* Exact engine operation. */ }
    else if (command === 'write-tree' && parameters.length === 0) { /* Exact engine operation. */ }
    else if (command === 'commit' && parameters.length === 2 && parameters[0] === '-m') { /* Hooks cannot be skipped. */ }
    else if (command === 'merge' && parameters.length === 6 &&
      JSON.stringify(parameters.slice(0, 5)) === JSON.stringify(['--no-ff', '--no-commit', '--no-autostash', '--no-overwrite-ignore', '--no-rerere-autoupdate']) &&
      /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(parameters[5])) { /* Exact engine operation. */ }
    else throw stagingFailure('Unsupported staged Git command or option.');
  }
  if (!request.operation || request.operation.readOnly !== readOnly || Boolean(request.operation.createWorktree) !== createWorktree) {
    throw stagingFailure('The staged Git operation does not match its validated arguments.');
  }
  requireCanonicalDirectory(request.directory);
  const repository = request.repository;
  if (!repository || typeof repository.managed !== 'boolean') throw stagingFailure('Missing validated Git repository.');
  requireCanonicalDirectory(repository.commonDirectory);
  requireCanonicalDirectory(repository.metadataDirectory);
  const target = readOnly ? repository : request.target;
  if (!target || target.commonDirectory !== repository.commonDirectory) throw stagingFailure('Invalid staged Git target.');
  if (createWorktree) {
    if (parameters[2] !== target.branchName || parameters[3] !== target.worktreePath || repository.managed) {
      throw stagingFailure('Worktree creation must start at the main repository and match its target.');
    }
  } else if (!readOnly && !repository.managed) throw stagingFailure('Staged Git writes require a managed task worktree.');
  if (repository.managed || createWorktree) {
    const slug = path.basename(target.worktreePath || '');
    if (!taskPattern.test(slug) || target.branchName !== `nightshift/${slug}` ||
        target.metadataDirectory !== path.join(repository.commonDirectory, 'worktrees', slug) ||
        path.basename(path.dirname(target.worktreePath)) !== 'worktrees' ||
        isWithin(target.worktreePath, repository.commonDirectory) || isWithin(repository.commonDirectory, target.worktreePath)) {
      throw stagingFailure('The managed task branch, worktree and metadata paths do not match.');
    }
  }
  return { command, parameters, readOnly, createWorktree, repository, target };
}

function validateOriginalPointers(request, operation) {
  const repository = operation.repository;
  const pointer = path.join(request.directory, '.git');
  if (!repository.managed) {
    if (repository.metadataDirectory !== repository.commonDirectory || pointer !== repository.commonDirectory) throw stagingFailure('A main Git repository must own its .git directory.');
    requireCanonicalDirectory(pointer);
    return;
  }
  const value = textContents(readSafeFile(pointer, 16384).contents);
  const match = /^gitdir: ([^\r\n]+)\n?$/.exec(value);
  if (!match || path.resolve(request.directory, match[1]) !== repository.metadataDirectory) throw stagingFailure('The real worktree .git pointer has changed.');
  const commonReference = textContents(readSafeFile(path.join(repository.metadataDirectory, 'commondir'), 16384).contents).trimEnd();
  if (!commonReference || /[\r\n]/.test(commonReference) || path.resolve(repository.metadataDirectory, commonReference) !== repository.commonDirectory ||
      textContents(readSafeFile(path.join(repository.metadataDirectory, 'gitdir'), 16384).contents) !== `${pointer}\n` ||
      textContents(readSafeFile(path.join(repository.metadataDirectory, 'HEAD'), 16384).contents) !== `ref: refs/heads/${repository.branchName}\n`) {
    throw stagingFailure('Managed Git HEAD, commondir and gitdir must match the real pointers.');
  }
}

function inspectExternalIndex(filename, temporaryRoot, command) {
  if (!filename) return null;
  if (!['read-tree', 'add', 'write-tree', ...readCommands].includes(command)) throw stagingFailure('An external index is unsupported for this staged Git operation.');
  requirePrivateDirectory(temporaryRoot);
  if (typeof filename !== 'string' || !path.isAbsolute(filename) || path.normalize(filename) !== filename ||
      path.basename(filename) !== 'index' || path.dirname(path.dirname(filename)) !== temporaryRoot ||
      !/^nightshift-index-[a-zA-Z0-9_-]+$/.test(path.basename(path.dirname(filename)))) {
    throw stagingFailure('External Git indexes must be inside an owned team-git/nightshift-index-* directory.');
  }
  requirePrivateDirectory(path.dirname(filename));
  const snapshot = captureMetadataSnapshot(path.dirname(filename), { inspectNames: false, excludeObjects: false });
  if ([...snapshot.keys()].some(relative => relative !== 'index')) throw stagingFailure('An external Git index directory contains unexpected entries or locks.');
  const record = readOptionalFile(filename);
  return { filename, snapshot: record ? { contents: record.contents, fingerprint: fingerprint(record.statistics) } : null };
}

function buildStagedGitInvocation({ directory, args, operation, repository, target, environment }) {
  const request = { version: 1, directory, args, operation, repository, target, environment: { ...environment } };
  inspectRequest(request);
  const encoded = Buffer.from(JSON.stringify(request)).toString('base64');
  if (encoded.length > 256 * 1024) throw stagingFailure('The staged Git invocation exceeds its size limit.');
  return { command: process.execPath, args: [path.join(__dirname, 'team-git-runner.js'), encoded],
    env: { ...environment, ELECTRON_RUN_AS_NODE: '1' } };
}

function prepareStaging(request, options = {}) {
  const operation = inspectRequest(request);
  validateOriginalPointers(request, operation);
  const temporaryRoot = requirePrivateDirectory(request.environment?.TMPDIR || request.environment?.TEMP || '');
  if (path.basename(temporaryRoot) !== 'team-git' || isWithin(operation.repository.commonDirectory, temporaryRoot) ||
      isWithin(request.directory, temporaryRoot)) throw stagingFailure('Git staging requires its own team-git temporary root outside the repository.');
  const externalIndex = inspectExternalIndex(options.externalIndex, temporaryRoot, operation.command);
  const stageDirectory = fileSystem.mkdtempSync(path.join(temporaryRoot, 'invocation-'));
  try {
    return populateStaging(request, options, operation, externalIndex, stageDirectory);
  } catch (error) {
    error.stagingDirectory = stageDirectory;
    throw error;
  }
}

function populateStaging(request, options, operation, externalIndex, stageDirectory) {
  const commonDirectory = path.join(stageDirectory, 'common');
  fileSystem.mkdirSync(commonDirectory, { mode: 0o700 });
  const originalSnapshot = copyMetadataTree(operation.repository.commonDirectory, commonDirectory);
  // sandbox-runtime mounts protected dotfiles as /dev/null inside Linux worktrees;
  // ignore those synthetic entries in the private Git view so `git add -A` can run.
  excludeLinuxSandboxSyntheticEntries(commonDirectory);
  const objectsDirectory = path.join(commonDirectory, 'objects');
  fileSystem.mkdirSync(objectsDirectory, { mode: 0o700 });
  const originalObjects = requireCanonicalDirectory(path.join(operation.repository.commonDirectory, 'objects'));
  const alternates = readOptionalFile(path.join(originalObjects, 'info', 'alternates'), 16384);
  if (alternates && textContents(alternates.contents).trim()) throw stagingFailure('Existing Git object alternates are unsupported.');
  const configurationSnapshots = [];
  const configurationParts = [];
  const settings = new Map();
  for (const filename of options.configurationFiles || configurationSources(request.environment, options.gitExecutable)) {
    const record = readOptionalFile(filename);
    configurationSnapshots.push({ filename, snapshot: record ? { contents: record.contents, fingerprint: fingerprint(record.statistics) } : null });
    if (!record) continue;
    configurationParts.push(textContents(record.contents));
    for (const [key, value] of parseConfiguration(record.contents)) settings.set(key, value);
  }
  const repositoryConfig = readSafeFile(path.join(commonDirectory, 'config')).contents;
  configurationParts.push(textContents(repositoryConfig));
  for (const [key, value] of parseConfiguration(repositoryConfig)) settings.set(key, value);
  for (const [key, value] of settings) {
    const disabledWorktreeConfig = key === 'extensions.worktreeconfig' && ['false', 'no', 'off', '0'].includes(value.toLowerCase());
    if (key.startsWith('extensions.') && !(key === 'extensions.objectformat' && ['sha1', 'sha256'].includes(value)) && !disabledWorktreeConfig) {
      throw stagingFailure('Unsupported Git repository extension.');
    }
    if (['core.splitindex', 'core.sparsecheckout', 'core.sparsecheckoutcone', 'index.sparse', 'core.bare'].includes(key) && !['false', 'no', 'off', '0'].includes(value.toLowerCase())) {
      throw stagingFailure('Bare, split-index and sparse repositories are unsupported.');
    }
    if (key === 'index.version' && !['2', '3'].includes(value)) throw stagingFailure('Only version-2 and version-3 Git indexes are supported.');
    if (key === 'core.repositoryformatversion' && !['0', '1'].includes(value)) throw stagingFailure('Unknown Git repository format.');
  }
  if (!operation.readOnly && originalSnapshot.has('shallow')) throw stagingFailure('Mutating shallow repositories is unsupported.');
  const hashAlgorithm = settings.get('extensions.objectformat') || 'sha1';
  let hookDirectory = path.join(commonDirectory, 'hooks');
  let originalHookDirectory = null;
  let hooksSnapshot = null;
  if (settings.has('core.hookspath')) {
    const configured = settings.get('core.hookspath');
    if (!configured || !path.isAbsolute(configured)) throw stagingFailure('A configured core.hooksPath must be an existing canonical absolute directory.');
    originalHookDirectory = requireCanonicalDirectory(configured);
    hookDirectory = path.join(stageDirectory, 'user-hooks');
    fileSystem.mkdirSync(hookDirectory, { mode: 0o700 });
    hooksSnapshot = copyMetadataTree(originalHookDirectory, hookDirectory, { inspectNames: false, excludeObjects: false });
  }
  if (!fileSystem.existsSync(hookDirectory)) fileSystem.mkdirSync(hookDirectory, { mode: 0o700 });
  const worktreePath = operation.createWorktree ? operation.target.worktreePath : request.directory;
  const metadataRelative = operation.repository.managed ? path.relative(operation.repository.commonDirectory, operation.repository.metadataDirectory) : '';
  const metadataDirectory = path.join(commonDirectory, metadataRelative);
  // Trusted file configuration, never caller-provided -c/config-env arguments. No hooks are disabled.
  configurationParts.push(`[core]\n\tbare = false\n\thooksPath = ${configPathValue(hookDirectory)}\n\tcreateObject = rename\n[gc]\n\tauto = 0\n[maintenance]\n\tauto = false\n[index]\n\tversion = 2\n`);
  fileSystem.writeFileSync(path.join(commonDirectory, 'config'), `${configurationParts.join('\n')}\n`, { mode: 0o600 });
  const privateIndex = externalIndex ? path.join(stageDirectory, 'external-index') : path.join(metadataDirectory, 'index');
  if (externalIndex?.snapshot) createExclusiveFile(privateIndex, externalIndex.snapshot.contents);
  if (fileSystem.existsSync(privateIndex)) validateIndex(readSafeFile(privateIndex).contents, hashAlgorithm);
  const originalPointer = operation.repository.managed ? readSafeFile(path.join(request.directory, '.git'), 16384) : null;
  if (operation.createWorktree) {
    requireCanonicalDirectory(path.dirname(worktreePath));
    if (isWithin(request.directory, worktreePath) || isWithin(worktreePath, request.directory)) throw stagingFailure('The new worktree must not overlap the source repository.');
    if (originalSnapshot.has(`worktrees/${path.basename(worktreePath)}`) || originalSnapshot.has(`refs/heads/${operation.target.branchName}`) ||
        readPackedReference(originalSnapshot.get('packed-refs')?.contents, `refs/heads/${operation.target.branchName}`, hashAlgorithm)) {
      throw stagingFailure('The requested task branch or metadata already exists.');
    }
    fileSystem.mkdirSync(worktreePath, { mode: 0o700 });
    requireCanonicalDirectory(worktreePath);
  } else requireCanonicalDirectory(worktreePath);
  const temporaryDirectory = path.join(stageDirectory, 'tmp');
  fileSystem.mkdirSync(temporaryDirectory, { mode: 0o700 });
  const environment = { ...request.environment };
  for (const name of Object.keys(environment)) if (/^GIT_/i.test(name)) delete environment[name];
  for (const name of ['GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL']) {
    if (request.environment[name] !== undefined) environment[name] = request.environment[name];
  }
  delete environment.SSH_AUTH_SOCK;
  delete environment.ELECTRON_RUN_AS_NODE;
  Object.assign(environment, { GIT_DIR: metadataDirectory, GIT_COMMON_DIR: commonDirectory, GIT_WORK_TREE: request.directory,
    GIT_OBJECT_DIRECTORY: objectsDirectory, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(originalObjects),
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: path.join(stageDirectory, 'no-system-config'),
    GIT_CONFIG_GLOBAL: path.join(stageDirectory, 'no-global-config'), GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1',
    GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no', GIT_ATTR_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1',
    // Team Git does not support per-worktree config. Make the setting explicit
    // after all config files so runner-wide Git settings cannot add config.worktree.
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'extensions.worktreeConfig', GIT_CONFIG_VALUE_0: 'false',
    TMPDIR: temporaryDirectory, TMP: temporaryDirectory, TEMP: temporaryDirectory });
  if (externalIndex) environment.GIT_INDEX_FILE = privateIndex;
  const stage = { request, operation, stageDirectory, commonDirectory, metadataDirectory, objectsDirectory,
    originalObjects, originalSnapshot, originalPointer, externalIndex, privateIndex, temporaryDirectory, environment,
    hashAlgorithm, configurationSnapshots, originalHookDirectory, hooksSnapshot, hookDirectory, worktreePath };
  stage.baseline = captureMetadataSnapshot(commonDirectory);
  stage.hookBaseline = captureMetadataSnapshot(hookDirectory, { inspectNames: false, excludeObjects: false });
  return stage;
}

function hashPattern(hashAlgorithm) {
  return new RegExp(`^[a-f0-9]{${hashAlgorithm === 'sha256' ? 64 : 40}}$`);
}

function readObjectReference(contents, hashAlgorithm) {
  const value = textContents(contents);
  if (!value.endsWith('\n') || !hashPattern(hashAlgorithm).test(value.slice(0, -1))) throw stagingFailure('A staged Git ref must contain one full lowercase object ID.');
  return value.slice(0, -1);
}

function readPackedReference(contents, reference, hashAlgorithm) {
  if (!contents) return null;
  let result = null;
  for (const line of textContents(contents).split('\n')) {
    if (!line || line.startsWith('#') || line.startsWith('^')) continue;
    const separator = line.indexOf(' ');
    if (separator < 0 || !hashPattern(hashAlgorithm).test(line.slice(0, separator))) throw stagingFailure('Invalid packed Git refs.');
    if (line.slice(separator + 1) === reference) {
      if (result) throw stagingFailure('Duplicate packed task reference.');
      result = line.slice(0, separator);
    }
  }
  return result;
}

function validateIndex(contents, hashAlgorithm = 'sha1') {
  const hashBytes = hashAlgorithm === 'sha256' ? 32 : 20;
  if (contents.length < 12 + hashBytes || contents.toString('ascii', 0, 4) !== 'DIRC' ||
      ![2, 3].includes(contents.readUInt32BE(4))) throw stagingFailure('Unsupported or invalid Git index header.');
  const bodyLength = contents.length - hashBytes;
  if (!crypto.createHash(hashAlgorithm).update(contents.subarray(0, bodyLength)).digest().equals(contents.subarray(bodyLength))) {
    throw stagingFailure('Git index checksum does not match its contents.');
  }
  const entryCount = contents.readUInt32BE(8);
  if (entryCount > limits.files) throw stagingFailure('Git index exceeds the entry limit.');
  let offset = 12;
  let previousPath = null;
  let previousStage = -1;
  for (let entryPosition = 0; entryPosition < entryCount; entryPosition++) {
    const beginning = offset;
    if (offset + 42 + hashBytes > bodyLength) throw stagingFailure('Truncated Git index entry.');
    const mode = contents.readUInt32BE(offset + 24);
    if (![0o100644, 0o100755, 0o120000].includes(mode)) throw stagingFailure('Unsupported Git index mode, including submodules.');
    const flags = contents.readUInt16BE(offset + 40 + hashBytes);
    const entryStage = (flags >>> 12) & 3;
    offset += 42 + hashBytes;
    if (flags & 0x4000) throw stagingFailure('Extended/sparse Git index flags are unsupported.');
    const end = contents.indexOf(0, offset);
    if (end < offset || end >= bodyLength) throw stagingFailure('Invalid Git index pathname.');
    const filenameBytes = contents.subarray(offset, end);
    const filename = textContents(filenameBytes);
    if (filename.length > 4096 || (flags & 0xfff) !== Math.min(filenameBytes.length, 0xfff)) throw stagingFailure('Invalid Git index pathname length.');
    for (const component of filename.split('/')) {
      safeEntryName(component);
      if (/^\.git(?:$|[. ])/i.test(component) || /^git~[0-9]+$/i.test(component)) throw stagingFailure('Git index paths must not address .git metadata.');
    }
    if (previousPath && (Buffer.compare(previousPath, filenameBytes) > 0 ||
        (previousPath.equals(filenameBytes) && previousStage >= entryStage))) throw stagingFailure('Git index entries are not strictly sorted.');
    previousPath = filenameBytes;
    previousStage = entryStage;
    offset = beginning + Math.ceil((end + 1 - beginning) / 8) * 8;
    if (offset > bodyLength || contents.subarray(end, offset).some(value => value !== 0)) throw stagingFailure('Invalid Git index entry padding.');
  }
  while (offset < bodyLength) {
    if (offset + 8 > bodyLength) throw stagingFailure('Truncated Git index extension.');
    const signature = contents.toString('ascii', offset, offset + 4);
    const extensionBytes = contents.readUInt32BE(offset + 4);
    if (!['TREE', 'REUC'].includes(signature) || extensionBytes > bodyLength - offset - 8) throw stagingFailure('Unsupported Git index extension.');
    validateIndexExtension(signature, contents.subarray(offset + 8, offset + 8 + extensionBytes), hashBytes);
    offset += 8 + extensionBytes;
  }
  return { version: contents.readUInt32BE(4), entries: entryCount };
}

function validateIndexExtension(signature, contents, hashBytes) {
  let offset = 0;
  let entries = 0;
  let pendingTrees = 1;
  while (offset < contents.length) {
    if (++entries > limits.files) throw stagingFailure('An index extension exceeds the entry limit.');
    const nameEnd = contents.indexOf(0, offset);
    if (nameEnd < 0) throw stagingFailure('An index extension has a truncated pathname.');
    const name = textContents(contents.subarray(offset, nameEnd));
    if (signature === 'TREE') {
      if (entries === 1 && name !== '') throw stagingFailure('The cache-tree extension must start at the index root.');
      if (entries > 1) safeEntryName(name);
      if (--pendingTrees < 0) throw stagingFailure('The cache-tree extension has unexpected nodes.');
      const headerEnd = contents.indexOf(10, nameEnd + 1);
      if (headerEnd < 0) throw stagingFailure('A cache-tree extension header is truncated.');
      const match = /^(-1|0|[1-9][0-9]*) (0|[1-9][0-9]*)$/.exec(contents.toString('utf8', nameEnd + 1, headerEnd));
      if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[2]) > limits.files) throw stagingFailure('Invalid cache-tree index extension.');
      pendingTrees += Number(match[2]);
      offset = headerEnd + 1 + (Number(match[1]) >= 0 ? hashBytes : 0);
    } else {
      for (const component of name.split('/')) {
        safeEntryName(component);
        if (/^\.git$/i.test(component)) throw stagingFailure('Resolve-undo index paths cannot name Git metadata.');
      }
      offset = nameEnd + 1;
      for (let stagePosition = 0; stagePosition < 3; stagePosition++) {
        const modeEnd = contents.indexOf(0, offset);
        if (modeEnd < 0) throw stagingFailure('A resolve-undo index mode is truncated.');
        const mode = contents.toString('ascii', offset, modeEnd);
        if (!['0', '100644', '100755', '120000'].includes(mode)) throw stagingFailure('Unsupported resolve-undo index mode.');
        offset = modeEnd + 1;
      }
      const modesStart = nameEnd + 1;
      const modes = contents.toString('ascii', modesStart, offset - 1).split('\0');
      offset += modes.filter(mode => mode !== '0').length * hashBytes;
    }
    if (offset > contents.length) throw stagingFailure('An index extension object ID is truncated.');
  }
  if (signature === 'TREE' && pendingTrees !== 0) throw stagingFailure('A cache-tree index extension is incomplete.');
}

function validateLooseObjects(directory, hashAlgorithm = 'sha1') {
  requireCanonicalDirectory(directory);
  const result = [];
  let totalBytes = 0;
  const nameLength = hashAlgorithm === 'sha256' ? 62 : 38;
  for (const prefix of fileSystem.readdirSync(directory).sort()) {
    if (!/^[a-f0-9]{2}$/.test(prefix)) throw stagingFailure('Only new loose Git objects are accepted; packs, alternates and object temporaries are unsupported.');
    const prefixDirectory = requireCanonicalDirectory(path.join(directory, prefix));
    for (const suffix of fileSystem.readdirSync(prefixDirectory).sort()) {
      if (!new RegExp(`^[a-f0-9]{${nameLength}}$`).test(suffix)) throw stagingFailure('Invalid loose Git object filename.');
      if (result.length >= limits.objects) throw stagingFailure('Too many new Git objects.');
      const filename = path.join(prefixDirectory, suffix);
      const compressed = readSafeFile(filename, limits.objectBytes).contents;
      let inflated;
      try {
        const response = zlib.inflateSync(compressed, { maxOutputLength: limits.objectBytes, info: true });
        if (response.engine.bytesWritten !== compressed.length) throw new Error();
        inflated = response.buffer;
      } catch { throw stagingFailure('A new Git object is not a bounded, complete zlib stream.'); }
      const headerEnd = inflated.indexOf(0);
      const header = headerEnd >= 0 && inflated.toString('utf8', 0, headerEnd);
      const match = /^(blob|tree|commit|tag) (0|[1-9][0-9]*)$/.exec(header || '');
      if (!match || !Number.isSafeInteger(Number(match[2])) || Number(match[2]) !== inflated.length - headerEnd - 1) throw stagingFailure('Invalid loose Git object header or size.');
      const objectId = `${prefix}${suffix}`;
      if (crypto.createHash(hashAlgorithm).update(inflated).digest('hex') !== objectId) throw stagingFailure('A loose Git object name does not match its content hash.');
      totalBytes += compressed.length + inflated.length;
      if (totalBytes > limits.totalBytes) throw stagingFailure('New Git objects exceed the total byte limit.');
      result.push({ objectId, type: match[1], contents: compressed, filename });
    }
  }
  return result;
}

function allowedMetadataChanges(stage) {
  const { operation } = stage;
  const allowed = new Set();
  if (operation.readOnly || stage.externalIndex) return allowed;
  const prefix = `worktrees/${path.basename(stage.worktreePath)}/`;
  const files = operation.createWorktree ? new Set([...worktreeFiles].filter(filename => filename !== 'locked'))
    : operation.command === 'merge' ? mergeFiles
      : operation.command === 'commit' ? new Set([...mergeFiles, 'COMMIT_EDITMSG', 'logs/HEAD']) : new Set(['index']);
  for (const filename of files) allowed.add(`${prefix}${filename}`);
  if (operation.createWorktree || operation.command === 'commit') {
    allowed.add(`refs/heads/${operation.target.branchName}`);
    allowed.add(`logs/refs/heads/${operation.target.branchName}`);
  }
  if (operation.createWorktree) allowed.add(`${prefix}logs/HEAD`);
  return allowed;
}

function validateStagedResult(stage, options = {}) {
  const current = captureMetadataSnapshot(stage.commonDirectory);
  const allowed = allowedMetadataChanges(stage);
  const changes = [];
  const union = new Set([...stage.baseline.keys(), ...current.keys()]);
  for (const relative of union) {
    const before = stage.baseline.get(relative);
    const after = current.get(relative);
    if (before?.kind === 'directory' && after?.kind === 'directory') continue;
    if (before?.kind === 'file' && after?.kind === 'file' && before.contents.equals(after.contents)) continue;
    if (after?.kind === 'directory' && !before && [...allowed].some(filename => filename.startsWith(`${relative}/`))) continue;
    if (!allowed.has(relative) || before?.kind === 'directory' || after?.kind === 'directory') {
      throw stagingFailure(`Git or a hook changed metadata outside the task allowlist: ${relative}.`);
    }
    changes.push({ relative, contents: after?.contents || null });
  }
  if (!snapshotsEqual(stage.hookBaseline, captureMetadataSnapshot(stage.hookDirectory, { inspectNames: false, excludeObjects: false }), false)) {
    throw stagingFailure('A Git hook changed the copied hook directory.');
  }
  const metadataDirectory = stage.operation.createWorktree
    ? path.join(stage.commonDirectory, 'worktrees', path.basename(stage.worktreePath)) : stage.metadataDirectory;
  if (stage.operation.repository.managed || stage.operation.createWorktree) {
    const expectedHead = `ref: refs/heads/${stage.operation.target.branchName}\n`;
    if (textContents(readSafeFile(path.join(metadataDirectory, 'HEAD'), 16384).contents) !== expectedHead ||
        textContents(readSafeFile(path.join(metadataDirectory, 'gitdir'), 16384).contents) !== `${path.join(stage.worktreePath, '.git')}\n` ||
        path.resolve(metadataDirectory, textContents(readSafeFile(path.join(metadataDirectory, 'commondir'), 16384).contents).trimEnd()) !== stage.commonDirectory) {
      throw stagingFailure('The staged worktree HEAD, gitdir or commondir pointer was redirected.');
    }
    const expectedMetadata = stage.operation.createWorktree ? metadataDirectory : stage.operation.repository.metadataDirectory;
    const pointer = readSafeFile(path.join(stage.worktreePath, '.git'), 16384).contents;
    if (stage.operation.createWorktree) {
      if (textContents(pointer) !== `gitdir: ${expectedMetadata}\n`) throw stagingFailure('The newly created worktree pointer does not identify its private metadata.');
    } else if (!pointer.equals(stage.originalPointer.contents)) throw stagingFailure('A Git hook changed the real worktree .git pointer.');
  }
  const objects = validateLooseObjects(stage.objectsDirectory, stage.hashAlgorithm);
  for (const change of changes) {
    if (!change.contents) {
      if (change.relative.startsWith('refs/') || change.relative.startsWith('logs/')) throw stagingFailure('Task references and reflogs cannot be deleted during publication.');
      continue;
    }
    const basename = path.posix.basename(change.relative);
    if (basename === 'index') validateIndex(change.contents, stage.hashAlgorithm);
    else if (['ORIG_HEAD', 'AUTO_MERGE'].includes(basename)) readObjectReference(change.contents, stage.hashAlgorithm);
    else if (basename === 'MERGE_HEAD') {
      const expected = `${stage.operation.parameters.at(-1)?.toLowerCase()}\n`;
      if (stage.operation.command === 'merge' && textContents(change.contents) !== expected) throw stagingFailure('The staged merge target differs from the requested commit.');
      for (const identifier of textContents(change.contents).trimEnd().split('\n')) readObjectReference(Buffer.from(`${identifier}\n`), stage.hashAlgorithm);
    }
    if (change.relative === `refs/heads/${stage.operation.target.branchName}`) readObjectReference(change.contents, stage.hashAlgorithm);
  }
  const stagedIndex = readOptionalFile(stage.privateIndex);
  if (stagedIndex) validateIndex(stagedIndex.contents, stage.hashAlgorithm);
  const referenceName = stage.operation.target.branchName && `refs/heads/${stage.operation.target.branchName}`;
  const taskReference = referenceName && (current.get(referenceName)?.contents
    ? readObjectReference(current.get(referenceName).contents, stage.hashAlgorithm)
    : readPackedReference(current.get('packed-refs')?.contents, referenceName, stage.hashAlgorithm));
  if (!stage.operation.readOnly && !taskReference) throw stagingFailure('The staged task branch is missing.');
  if (stage.operation.createWorktree && taskReference !== stage.operation.parameters.at(-1).toLowerCase()) {
    throw stagingFailure('Worktree creation changed the requested task base commit.');
  }
  for (const change of changes) {
    if (!change.contents || !(change.relative.startsWith('logs/') || change.relative.endsWith('/logs/HEAD'))) continue;
    validateReflog(stage, change, taskReference);
  }
  if (stage.operation.command === 'merge' && options.exitCode === 1 && !current.get(`worktrees/${path.basename(stage.worktreePath)}/MERGE_HEAD`)) {
    throw stagingFailure('A failed merge did not leave a recognizable merge state; nothing will be published.');
  }
  return { changes, objects, taskReference: taskReference || null, indexContents: stagedIndex?.contents || null,
    current, exitCode: options.exitCode ?? 0 };
}

function validateReflog(stage, change, taskReference) {
  const previousContents = stage.baseline.get(change.relative)?.contents || Buffer.alloc(0);
  if (!change.contents.subarray(0, previousContents.length).equals(previousContents)) throw stagingFailure('Task reflogs must preserve their original prefix.');
  const appended = textContents(change.contents.subarray(previousContents.length));
  const hashLength = stage.hashAlgorithm === 'sha256' ? 64 : 40;
  if (!appended.endsWith('\n')) throw stagingFailure('A staged task reflog is truncated.');
  const referenceName = `refs/heads/${stage.operation.target.branchName}`;
  let lastObject = stage.originalSnapshot.get(referenceName)?.contents
    ? readObjectReference(stage.originalSnapshot.get(referenceName).contents, stage.hashAlgorithm)
    : readPackedReference(stage.originalSnapshot.get('packed-refs')?.contents, referenceName, stage.hashAlgorithm) || '0'.repeat(hashLength);
  // Git may omit the tabbed message field in a linked-worktree HEAD reflog.
  const isLinkedWorktreeHeadReflog = change.relative.endsWith('/logs/HEAD');
  const reflogMessage = isLinkedWorktreeHeadReflog ? '(?:\\t[^\\x00-\\x1f]*)?' : '\\t[^\\x00-\\x1f]*';
  const pattern = new RegExp(`^([a-f0-9]{${hashLength}}) ([a-f0-9]{${hashLength}}) [^\\x00-\\x1f<>]+ <[^\\x00-\\x1f<>]*> [0-9]+ [+-][0-9]{4}${reflogMessage}$`);
  for (const line of appended.slice(0, -1).split('\n')) {
    const match = pattern.exec(line);
    if (!match || (lastObject && match[1] !== lastObject)) {
      throw stagingFailure('Invalid staged task reflog transition.');
    }
    lastObject = match[2];
  }
  if (lastObject !== taskReference) throw stagingFailure('The staged task reflog does not end at the task branch tip.');
}

function assertOptionalSnapshot(filename, snapshot, stage) {
  const current = readOptionalFile(filename);
  if (Boolean(current) !== Boolean(snapshot) || (current && (!current.contents.equals(snapshot.contents) ||
      !compareProtectedFingerprint(stage, filename, snapshot.fingerprint, fingerprint(current.statistics))))) {
    throw stagingFailure('Git metadata or an external index changed before publication.', 'TEAM_GIT_STAGING_CONFLICT');
  }
}

function assertOriginalSnapshot(stage, options = {}) {
  const current = captureMetadataSnapshot(stage.operation.repository.commonDirectory, options);
  let unchanged = snapshotsEqual(stage.originalSnapshot, current);
  if (!unchanged && process.platform === 'win32' && stage.aclEvidence && stage.originalSnapshot.size === current.size) {
    unchanged = [...stage.originalSnapshot].every(([relative, expected]) => {
      const actual = current.get(relative);
      if (!actual || expected.kind !== actual.kind) return false;
      if (expected.kind === 'directory') return expected.device === actual.device && expected.inode === actual.inode;
      return expected.contents.equals(actual.contents) && compareProtectedFingerprint(stage,
        path.join(stage.operation.repository.commonDirectory, ...relative.split('/')), expected.fingerprint, actual.fingerprint);
    });
  }
  if (!unchanged) throw stagingFailure('The original repository changed during staging; publication was stopped.', 'TEAM_GIT_STAGING_CONFLICT');
  validateOriginalPointers(stage.request, stage.operation);
  if (stage.originalPointer) assertOptionalSnapshot(path.join(stage.worktreePath, '.git'), {
    contents: stage.originalPointer.contents, fingerprint: fingerprint(stage.originalPointer.statistics) }, stage);
  for (const record of stage.configurationSnapshots) assertOptionalSnapshot(record.filename, record.snapshot, stage);
  if (stage.hooksSnapshot && !snapshotsEqual(stage.hooksSnapshot,
    captureMetadataSnapshot(stage.originalHookDirectory, { inspectNames: false, excludeObjects: false }))) throw stagingFailure('User Git hooks changed during staging.', 'TEAM_GIT_STAGING_CONFLICT');
  if (stage.externalIndex) assertOptionalSnapshot(stage.externalIndex.filename, stage.externalIndex.snapshot, stage);
}

function synchronizeDirectory(directory) {
  // Node cannot open directory handles for fsync on Windows; exclusive file creation still applies.
  if (process.platform === 'win32') return;
  const descriptor = fileSystem.openSync(directory, fileSystem.constants.O_RDONLY);
  try { fileSystem.fsyncSync(descriptor); }
  finally { fileSystem.closeSync(descriptor); }
}

async function publishStagedResult(stage, result, options = {}) {
  const assertActive = options.assertActive || (() => {});
  const checkpoint = async () => { await new Promise(resolve => setImmediate(resolve)); assertActive(); };
  const journal = { state: 'validating', published: [], worktreePath: stage.worktreePath,
    ...(stage.aclReceiptDirectories?.length ? { aclReceipts: [...stage.aclReceiptDirectories] } : {}) };
  const journalFilename = path.join(stage.stageDirectory, 'publication.json');
  let journalDescriptor = null;
  let publicationStarted = false;
  const ownedLocks = new Map();
  const createdDirectories = new Set();
  function recordJournal() {
    // Hooks controlled this directory earlier. Never follow a journal path planted by a hook.
    if (journalDescriptor === null) journalDescriptor = fileSystem.openSync(journalFilename,
      fileSystem.constants.O_RDWR | fileSystem.constants.O_CREAT | fileSystem.constants.O_EXCL |
      (fileSystem.constants.O_NOFOLLOW || 0), 0o600);
    const contents = Buffer.from(`${JSON.stringify(journal)}\n`);
    fileSystem.writeSync(journalDescriptor, contents, 0, contents.length, 0);
    fileSystem.ftruncateSync(journalDescriptor, contents.length);
    fileSystem.fsyncSync(journalDescriptor);
  }
  function ensureParent(directory) {
    const missing = [];
    let ancestor = directory;
    while (!fileSystem.existsSync(ancestor)) { missing.unshift(ancestor); ancestor = path.dirname(ancestor); }
    requireCanonicalDirectory(ancestor);
    for (const location of missing) {
      assertActive();
      fileSystem.mkdirSync(location, { mode: 0o700 });
      createdDirectories.add(location);
    }
    requireCanonicalDirectory(directory);
  }
  function lock(filename) {
    if (ownedLocks.has(filename)) return;
    ensureParent(path.dirname(filename));
    const descriptor = fileSystem.openSync(filename, fileSystem.constants.O_RDWR | fileSystem.constants.O_CREAT |
      fileSystem.constants.O_EXCL | (fileSystem.constants.O_NOFOLLOW || 0), 0o600);
    ownedLocks.set(filename, { descriptor, identity: fingerprint(fileSystem.fstatSync(descriptor)) });
  }
  function replaceLocked(filename, contents) {
    assertActive();
    const lockFilename = `${filename}.lock`;
    const record = ownedLocks.get(lockFilename);
    if (!record) throw stagingFailure('An expected metadata publication lock is missing.');
    requireCanonicalDirectory(path.dirname(filename));
    const lockStatistics = fileSystem.lstatSync(lockFilename);
    if (lockStatistics.dev !== record.identity.device || lockStatistics.ino !== record.identity.inode || lockStatistics.nlink !== 1) throw stagingFailure('A publication lock was replaced.');
    if (contents) {
      fileSystem.writeFileSync(record.descriptor, contents);
      fileSystem.fsyncSync(record.descriptor);
      fileSystem.closeSync(record.descriptor);
      record.descriptor = null;
      fileSystem.renameSync(lockFilename, filename);
      ownedLocks.delete(lockFilename);
    } else {
      const existing = readOptionalFile(filename);
      if (existing) fileSystem.unlinkSync(filename);
    }
    publicationStarted = true;
    journal.published.push(filename);
    synchronizeDirectory(path.dirname(filename));
    recordJournal();
  }
  try {
    assertActive();
    // Revalidate the supplied plan: callers cannot smuggle arbitrary destination paths through exports.
    const validated = validateStagedResult(stage, { exitCode: result.exitCode });
    if (JSON.stringify(validated.changes.map(change => [change.relative, change.contents?.toString('base64')])) !==
        JSON.stringify(result.changes.map(change => [change.relative, change.contents?.toString('base64')]))) throw stagingFailure('The publication plan no longer matches the staged metadata.');
    result = validated;
    assertOriginalSnapshot(stage);
    if (stage.operation.readOnly) return { published: false, readOnly: true };
    if (result.exitCode !== 0 && !(stage.operation.command === 'merge' && result.exitCode === 1)) throw stagingFailure('Failed Git commands cannot be published.');
    recordJournal();
    const originalCommon = stage.operation.repository.commonDirectory;
    lock(path.join(originalCommon, 'stackharbor-team-git.lock'));
    for (const relative of ['config', 'packed-refs']) lock(path.join(originalCommon, `${relative}.lock`));
    if (!stage.operation.createWorktree) lock(path.join(stage.operation.target.metadataDirectory, 'HEAD.lock'));
    lock(path.join(originalCommon, 'refs', 'heads', `${stage.operation.target.branchName}.lock`));
    const destinationChanges = result.changes.filter(change => !stage.operation.createWorktree || !change.relative.startsWith(`worktrees/${path.basename(stage.worktreePath)}/`));
    for (const change of destinationChanges) lock(`${path.join(originalCommon, ...change.relative.split('/'))}.lock`);
    if (stage.externalIndex) lock(`${stage.externalIndex.filename}.lock`);
    if (stage.operation.createWorktree) {
      ensureParent(path.join(originalCommon, 'worktrees'));
      lock(path.join(originalCommon, 'worktrees', `${path.basename(stage.worktreePath)}.lock`));
      lock(path.join(stage.worktreePath, '.git.lock'));
    }
    assertOriginalSnapshot(stage, { ignore: new Set(ownedLocks.keys()), ignoreDirectories: createdDirectories });
    journal.state = 'publishing';
    recordJournal();
    await checkpoint();
    for (const object of result.objects) {
      assertActive();
      const destination = path.join(stage.originalObjects, object.objectId.slice(0, 2), object.objectId.slice(2));
      ensureParent(path.dirname(destination));
      const existing = readOptionalFile(destination, limits.objectBytes);
      if (existing) {
        // Never overwrite/touch existing objects, even if the compressed representation differs.
        const existingObjects = validateExistingLooseObject(existing.contents, object.objectId, stage.hashAlgorithm);
        if (!existingObjects) throw stagingFailure('An existing Git object failed content validation.');
      } else {
        createExclusiveFile(destination, object.contents, 0o444);
        publicationStarted = true;
        journal.published.push(destination);
        synchronizeDirectory(path.dirname(destination));
        recordJournal();
      }
      await checkpoint();
    }
    if (stage.operation.createWorktree) {
      const destinationMetadata = stage.operation.target.metadataDirectory;
      if (fileSystem.lstatSync(destinationMetadata, { throwIfNoEntry: false })) throw stagingFailure('The new worktree registration appeared concurrently.', 'TEAM_GIT_STAGING_CONFLICT');
      // mkdir is exclusive, unlike rename-over-an-empty-directory, and works across volumes.
      requireCanonicalDirectory(path.dirname(destinationMetadata));
      assertActive();
      fileSystem.mkdirSync(destinationMetadata, { mode: 0o700 });
      publicationStarted = true;
      journal.published.push(destinationMetadata);
      recordJournal();
      const prefix = `worktrees/${path.basename(stage.worktreePath)}/`;
      for (const [relative, entry] of result.current) {
        if (!relative.startsWith(prefix)) continue;
        const suffix = relative.slice(prefix.length);
        const destination = path.join(destinationMetadata, ...suffix.split('/'));
        if (entry.kind === 'directory') fileSystem.mkdirSync(destination, { mode: 0o700 });
        else createExclusiveFile(destination, suffix === 'commondir' ? Buffer.from('../..\n') :
          suffix === 'gitdir' ? Buffer.from(`${path.join(stage.worktreePath, '.git')}\n`) : entry.contents);
      }
      synchronizeDirectory(path.dirname(destinationMetadata));
      recordJournal();
      await checkpoint();
      const pointer = readSafeFile(path.join(stage.worktreePath, '.git'), 16384).contents;
      const expected = `gitdir: ${path.join(stage.commonDirectory, 'worktrees', path.basename(stage.worktreePath))}\n`;
      if (textContents(pointer) !== expected) throw stagingFailure('The new worktree pointer changed before publication.');
      replaceLocked(path.join(stage.worktreePath, '.git'), Buffer.from(`gitdir: ${destinationMetadata}\n`));
      await checkpoint();
    }
    for (const change of destinationChanges.sort((first, second) => Number(first.relative.startsWith('refs/')) - Number(second.relative.startsWith('refs/')))) {
      replaceLocked(path.join(originalCommon, ...change.relative.split('/')), change.contents);
      await checkpoint();
    }
    if (stage.externalIndex) {
      replaceLocked(stage.externalIndex.filename, result.indexContents);
      await checkpoint();
    }
    validateOriginalPointers(stage.operation.createWorktree ? { directory: stage.worktreePath } : stage.request,
      stage.operation.createWorktree ? { repository: { ...stage.operation.target, managed: true } } : stage.operation);
    journal.state = 'complete';
    recordJournal();
    await checkpoint();
    return { published: true, readOnly: false };
  } catch (error) {
    journal.state = publicationStarted ? 'partial-publication' : 'stopped';
    try { recordJournal(); } catch { /* Retain all staging and lock files if recording itself fails. */ }
    error.stagingDirectory = stage.stageDirectory;
    error.partialPublication = publicationStarted;
    throw error;
  } finally {
    if (journalDescriptor !== null) fileSystem.closeSync(journalDescriptor);
    for (const [filename, record] of ownedLocks) {
      if (record.descriptor !== null) fileSystem.closeSync(record.descriptor);
      // An interrupted publication keeps its locks for explicit manual recovery, not automatic retry.
      if (publicationStarted && journal.state !== 'complete') continue;
      const statistics = fileSystem.lstatSync(filename, { throwIfNoEntry: false });
      if (statistics && statistics.dev === record.identity.device && statistics.ino === record.identity.inode && statistics.nlink === 1) fileSystem.unlinkSync(filename);
    }
  }
}

function validateExistingLooseObject(compressed, objectId, hashAlgorithm) {
  let inflated;
  try {
    const response = zlib.inflateSync(compressed, { maxOutputLength: limits.objectBytes, info: true });
    if (response.engine.bytesWritten !== compressed.length) return false;
    inflated = response.buffer;
  } catch { return false; }
  const headerEnd = inflated.indexOf(0);
  const header = /^(blob|tree|commit|tag) (0|[1-9][0-9]*)$/.exec(inflated.toString('utf8', 0, Math.max(0, headerEnd)));
  return headerEnd >= 0 && Boolean(header) && Number(header[2]) === inflated.length - headerEnd - 1 &&
    crypto.createHash(hashAlgorithm).update(inflated).digest('hex') === objectId;
}

module.exports = { buildStagedGitInvocation, prepareStaging, copyMetadataTree, captureMetadataSnapshot,
  validateStagedResult, validateLooseObjects, validateIndex, publishStagedResult, inspectExternalIndex,
  readSafeFile, inspectRequest, assertOriginalSnapshot, parseConfiguration, unsupportedConfigurations, limits };
