'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { childEnvironment } = require('./execution-policy');

const SANDBOX = '/usr/bin/sandbox-exec';
const TASK_DIRECTORY_PATTERN = /^task-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const COMMIT_PATTERN = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
const READ_COMMANDS = new Set(['rev-parse', 'merge-base', 'diff', 'log', 'show', 'status', 'ls-files', 'ls-tree', 'rev-list']);
const MUTATING_COMMANDS = new Set(['add', 'commit', 'merge', 'write-tree', 'read-tree']);

function readMetadataFile(filename) {
  const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const statistics = fs.fstatSync(descriptor);
    if (!statistics.isFile() || statistics.nlink !== 1 || statistics.size > 16384) throw new Error('Unsafe Git metadata file.');
    return fs.readFileSync(descriptor, 'utf8');
  } finally {
    fs.closeSync(descriptor);
  }
}

function requireCanonicalDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || /[\x00-\x1f\x7f]/.test(directory) ||
      path.normalize(directory) !== directory || fs.realpathSync(directory) !== directory ||
      !fs.lstatSync(directory).isDirectory()) throw new Error('Git requires a canonical, non-linked directory.');
  return directory;
}

function isWithin(directory, candidate) {
  return candidate === directory || candidate.startsWith(`${directory}${path.sep}`);
}

function readRepository(directory) {
  requireCanonicalDirectory(directory);
  const pointer = path.join(directory, '.git');
  const statistics = fs.lstatSync(pointer);
  if (statistics.isDirectory()) {
    return { commonDirectory: requireCanonicalDirectory(pointer), metadataDirectory: pointer, managed: false };
  }
  if (!statistics.isFile()) throw new Error('The Git worktree pointer must be a regular file.');
  const match = /^gitdir: ([^\x00\r\n]+)\n?$/.exec(readMetadataFile(pointer));
  if (!match) throw new Error('Invalid Git worktree pointer.');
  const metadataDirectory = requireCanonicalDirectory(path.resolve(directory, match[1]));
  const commonReference = readMetadataFile(path.join(metadataDirectory, 'commondir')).trimEnd();
  if (!commonReference || /[\x00\r\n]/.test(commonReference)) throw new Error('Invalid common Git directory pointer.');
  const commonDirectory = requireCanonicalDirectory(path.resolve(metadataDirectory, commonReference));
  const slug = path.basename(directory);
  const registeredPointer = readMetadataFile(path.join(metadataDirectory, 'gitdir')).trimEnd();
  if (!TASK_DIRECTORY_PATTERN.test(slug) || metadataDirectory !== path.join(commonDirectory, 'worktrees', slug) ||
      (process.platform === 'win32' ? path.normalize(registeredPointer) : registeredPointer) !== pointer ||
      readMetadataFile(path.join(metadataDirectory, 'HEAD')).trimEnd() !== `ref: refs/heads/nightshift/${slug}`) {
    throw new Error('The managed Git metadata, worktree name or task branch does not match.');
  }
  return { commonDirectory, metadataDirectory, managed: true, worktreePath: directory, branchName: `nightshift/${slug}` };
}

function validateArguments(args) {
  if (!Array.isArray(args) || !args.length || args.some(argument => typeof argument !== 'string' || argument.includes('\0'))) {
    throw new Error('Invalid team Git arguments.');
  }
  let commandIndex = 0;
  while (['--no-optional-locks', '--literal-pathspecs'].includes(args[commandIndex])) commandIndex++;
  if (args[commandIndex]?.startsWith('-')) throw new Error('Unsupported team Git global option.');
  const command = args[commandIndex];
  const commandArguments = args.slice(commandIndex + 1);
  if (command === 'worktree') {
    if (commandArguments[0] === 'list' && commandArguments.slice(1).every(argument => ['--porcelain', '-z', '-v', '--verbose'].includes(argument))) {
      return { readOnly: true };
    }
    if (commandArguments.length !== 5 || commandArguments[0] !== 'add' || commandArguments[1] !== '-b' ||
        !COMMIT_PATTERN.test(commandArguments[4] || '')) throw new Error('Unsupported team Git worktree operation.');
    return { readOnly: false, createWorktree: true, branchName: commandArguments[2], worktreePath: commandArguments[3] };
  }
  if (command === 'symbolic-ref') {
    if (commandArguments.length === 1 && commandArguments[0] === 'HEAD') return { readOnly: true };
    throw new Error('Team Git only permits reading symbolic HEAD.');
  }
  if (READ_COMMANDS.has(command)) return { readOnly: true };
  if (!MUTATING_COMMANDS.has(command)) throw new Error('Unsupported team Git command.');
  if (command === 'add' && (commandArguments.length !== 3 || commandArguments[0] !== '-A' ||
      commandArguments[1] !== '--' || commandArguments[2] !== '.')) throw new Error('Unsupported team Git add operation.');
  if (command === 'commit' && (commandArguments.length !== 2 || commandArguments[0] !== '-m')) {
    throw new Error('Team Git commits require a message and cannot skip user hooks.');
  }
  if (command === 'write-tree' && commandArguments.length) throw new Error('Unsupported team Git write-tree operation.');
  if (command === 'read-tree' && (commandArguments.length !== 1 || commandArguments[0] !== 'HEAD')) throw new Error('Team Git only permits reading HEAD into its isolated index.');
  if (command === 'merge') {
    const expectedOptions = ['--no-ff', '--no-commit', '--no-autostash', '--no-overwrite-ignore', '--no-rerere-autoupdate'];
    if (commandArguments.length !== expectedOptions.length + 1 ||
        expectedOptions.some((option, index) => commandArguments[index] !== option) ||
        !COMMIT_PATTERN.test(commandArguments.at(-1))) throw new Error('Unsupported team Git merge operation.');
  }
  return { readOnly: false };
}

function inspectWriteTarget(repository, directory, operation) {
  if (!operation.createWorktree) {
    if (!repository.managed) throw new Error('Team Git may only modify a managed task worktree.');
    return repository;
  }
  const { branchName, worktreePath } = operation;
  const slug = typeof worktreePath === 'string' ? path.basename(worktreePath) : '';
  if (!TASK_DIRECTORY_PATTERN.test(slug) || branchName !== `nightshift/${slug}` || !path.isAbsolute(worktreePath) ||
      path.normalize(worktreePath) !== worktreePath || path.basename(path.dirname(worktreePath)) !== 'worktrees' ||
      isWithin(directory, worktreePath) || isWithin(repository.commonDirectory, worktreePath)) {
    throw new Error('The new task branch and managed worktree directory must match.');
  }
  requireCanonicalDirectory(path.dirname(worktreePath));
  const metadataDirectory = path.join(repository.commonDirectory, 'worktrees', slug);
  for (const location of [worktreePath, metadataDirectory, path.join(repository.commonDirectory, 'refs', 'heads', branchName)]) {
    if (fs.lstatSync(location, { throwIfNoEntry: false })) throw new Error('A new team worktree, metadata directory or branch already exists.');
  }
  return { ...repository, worktreePath, metadataDirectory, branchName };
}

function assertNoHardLinks(directory) {
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop();
    if (!fs.existsSync(current)) continue;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const filename = path.join(current, entry.name);
      const statistics = fs.lstatSync(filename);
      if (statistics.isDirectory()) pending.push(filename);
      else if (statistics.isFile() && statistics.nlink !== 1) throw new Error('Team Git refuses writable files with hard-link aliases.');
    }
  }
}

function assertSafeObjectTemporaries(objects) {
  for (const prefix of fs.readdirSync(objects)) {
    if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
    const directory = requireCanonicalDirectory(path.join(objects, prefix));
    for (const filename of fs.readdirSync(directory)) {
      if (!filename.startsWith('tmp_obj_')) continue;
      const statistics = fs.lstatSync(path.join(directory, filename));
      if (!statistics.isFile() || statistics.nlink !== 1) throw new Error('Unsafe existing Git object temporary file.');
    }
  }
}

function resolveGitExecutable(environment) {
  for (const directory of environment.PATH.split(path.delimiter)) {
    if (!path.isAbsolute(directory)) continue;
    const candidate = path.join(directory, 'git');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return fs.realpathSync(candidate);
    } catch { /* Continue to the next trusted host PATH entry. */ }
  }
  throw new Error('The trusted host Git executable is unavailable.');
}

function prepareTemporaryDirectory() {
  const environment = childEnvironment('verify');
  const parent = requireCanonicalDirectory(fs.realpathSync(environment.TMPDIR));
  const directory = path.join(parent, 'team-git');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  requireCanonicalDirectory(directory);
  const statistics = fs.lstatSync(directory);
  if (process.platform !== 'win32' && (statistics.uid !== process.getuid() || (statistics.mode & 0o077))) {
    throw new Error('The team Git temporary directory is not private.');
  }
  assertNoHardLinks(directory);
  return directory;
}

function wrapTeamGit(directory, args) {
  if (process.platform !== 'darwin') {
    if (!['linux', 'win32'].includes(process.platform)) throw new Error('Team Git requires an available native isolation backend.');
    const operation = validateArguments(args);
    const repository = readRepository(directory);
    const target = operation.readOnly ? null : inspectWriteTarget(repository, directory, operation);
    const environment = { ...childEnvironment('git') };
    environment.TMPDIR = environment.TMP = environment.TEMP = prepareTemporaryDirectory();
    delete environment.SSH_AUTH_SOCK;
    Object.assign(environment, { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' });
    return require('./team-git-staging').buildStagedGitInvocation({ directory, args, operation, repository, target, environment });
  }
  try { fs.accessSync(SANDBOX, fs.constants.X_OK); }
  catch { throw new Error('macOS sandbox-exec is unavailable; team Git has not been started.'); }
  const operation = validateArguments(args);
  const repository = readRepository(directory);
  const environment = { ...childEnvironment('git') };
  environment.TMPDIR = environment.TMP = environment.TEMP = prepareTemporaryDirectory();
  delete environment.SSH_AUTH_SOCK;
  Object.assign(environment, { GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0', GIT_MERGE_AUTOEDIT: 'no' });
  const parameters = [];
  const rules = ['(version 1)', '(allow default)', '(deny file-write*)', '(deny file-link)'];
  function filter(location, kind = 'literal') {
    const name = `TEAM_PATH_${parameters.length / 2}`;
    parameters.push('-D', `${name}=${location}`);
    return `(${kind} (param "${name}"))`;
  }
  function allowWrites(location) {
    rules.push(`(allow file-write* ${filter(location, 'subpath')})`);
  }
  // Reads remain unrestricted. No project/source write permission is granted for inspection commands.
  allowWrites(environment.TMPDIR);
  rules.push(`(allow file-write* ${filter('/dev/null')})`);
  if (!operation.readOnly) {
    const target = inspectWriteTarget(repository, directory, operation);
    for (const location of [target.worktreePath, target.metadataDirectory]) {
      if (!operation.createWorktree) assertNoHardLinks(location);
      allowWrites(location);
    }
    const { commonDirectory, branchName } = target;
    const branch = path.join(commonDirectory, 'refs', 'heads', branchName);
    const reflog = path.join(commonDirectory, 'logs', 'refs', 'heads', branchName);
    for (const filename of [branch, `${branch}.lock`, reflog, `${reflog}.lock`]) {
      const statistics = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (statistics && (!statistics.isFile() || statistics.nlink !== 1)) throw new Error('Unsafe task Git reference or reflog.');
      rules.push(`(allow file-write* ${filter(filename)})`);
    }
    for (const relative of ['worktrees', 'refs', 'refs/heads', 'refs/heads/nightshift',
      'logs', 'logs/refs', 'logs/refs/heads', 'logs/refs/heads/nightshift']) {
      const parent = path.join(commonDirectory, relative);
      if (fs.existsSync(parent)) requireCanonicalDirectory(parent);
      rules.push(`(allow file-write-create (require-all (vnode-type DIRECTORY) ${filter(parent)}))`);
    }
    const objects = requireCanonicalDirectory(path.join(commonDirectory, 'objects'));
    assertSafeObjectTemporaries(objects);
    const escapedObjects = objects.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // Seatbelt regexes do not support counted repetitions such as {2}.
    const objectNames = `(${'[0-9a-f]'.repeat(38)}|${'[0-9a-f]'.repeat(62)})`;
    const objectFiles = filter(`^${escapedObjects}/[0-9a-f][0-9a-f]/${objectNames}$`, 'regex');
    const objectDirectories = filter(`^${escapedObjects}/[0-9a-f][0-9a-f]$`, 'regex');
    const temporaryObjects = filter(`^${escapedObjects}/[0-9a-f][0-9a-f]/tmp_obj_[A-Za-z0-9_]+$`, 'regex');
    // Git refreshes existing object timestamps before reusing them, never their content or mode.
    rules.push(`(allow file-write-times ${objectFiles})`,
      `(allow file-write-create (require-all (vnode-type DIRECTORY) ${objectDirectories}))`,
      `(allow file-write-create (require-all (vnode-type REGULAR-FILE) ${objectFiles}))`,
      `(allow file-write-create (require-all (vnode-type REGULAR-FILE) ${temporaryObjects}))`,
      `(allow file-write-data file-write-mode file-write-unlink ${temporaryObjects})`);
  }
  // This invocation-only storage mode keeps hard links forbidden without disabling any user hook.
  // The sandbox refuses renaming onto an existing object; no repository/global config is changed.
  const gitArguments = ['--no-optional-locks', '-c', 'core.createObject=rename', ...args];
  return { command: SANDBOX, args: [...parameters, '-p', rules.join('\n'), resolveGitExecutable(environment), ...gitArguments], env: environment };
}

module.exports = { wrapTeamGit, getTeamGitTemporaryDirectory: prepareTemporaryDirectory };
