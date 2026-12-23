'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fileSystem = require('node:fs');
const operatingSystem = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const workspaceDirectory = path.resolve(__dirname, '../../..');

for (const entryPoint of ['scripts/build-and-install-mac-intel.sh', 'build-and-install-mac-intel.sh']) {
  test(`${entryPoint} resolves the workspace from an unrelated working directory`, context => {
    const fixtureDirectory = fileSystem.mkdtempSync(path.join(operatingSystem.tmpdir(), 'stackharbor-installer-'));
    context.after(() => fileSystem.rmSync(fixtureDirectory, { recursive: true, force: true }));
    const binaryDirectory = path.join(fixtureDirectory, 'bin');
    const commandLog = path.join(fixtureDirectory, 'commands.log');
    fileSystem.mkdirSync(binaryDirectory);
    fileSystem.writeFileSync(path.join(binaryDirectory, 'uname'), '#!/bin/sh\nprintf "Darwin\\n"\n', { mode: 0o700 });
    fileSystem.writeFileSync(path.join(binaryDirectory, 'node'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });

    // Stub side-effecting commands; this check never installs dependencies or an application.
    for (const commandName of ['npx', 'npm', 'ls']) {
      const commandSource = `#!/bin/sh\nprintf '%s\\t${commandName}\\t%s\\n' "$PWD" "$*" >> "$STACKHARBOR_INSTALLER_TEST_LOG"\n`;
      fileSystem.writeFileSync(path.join(binaryDirectory, commandName), commandSource, { mode: 0o700 });
    }

    const result = spawnSync('/bin/bash', [path.join(workspaceDirectory, entryPoint)], {
      cwd: fixtureDirectory,
      env: {
        ...process.env,
        PATH: `${binaryDirectory}${path.delimiter}${process.env.PATH}`,
        STACKHARBOR_INSTALLER_TEST_LOG: commandLog,
      },
      input: 'n\n',
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const commands = fileSystem.readFileSync(commandLog, 'utf8').trim().split('\n').map(line => line.split('\t'));
    assert.ok(commands.every(([workingDirectory]) => workingDirectory === workspaceDirectory));
    assert.deepEqual(commands.map(([, commandName]) => commandName), ['npx', 'npm', 'npm', 'ls']);
    assert.deepEqual(commands.slice(0, 3).map(([, commandName, argumentsText]) => [commandName, argumentsText]), [
      ['npx', '--yes pnpm@10.34.10 install --frozen-lockfile'],
      ['npm', 'run test:desktop'],
      ['npm', 'run dist:mac-intel'],
    ]);
  });
}
