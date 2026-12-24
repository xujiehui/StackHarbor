'use strict';

const fileSystem = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

if (process.platform === 'win32' || process.argv.includes('--windows')) {
  const directory = path.join(__dirname, '..', 'native', 'windows-helper');
  const outputDirectory = path.join(directory, 'bin');
  fileSystem.mkdirSync(outputDirectory, { recursive: true });
  const requestedArchitecture = process.argv.find(argument => argument.startsWith('--arch='))?.slice('--arch='.length);
  const architectures = requestedArchitecture ? [requestedArchitecture] : ['x64', 'arm64'];
  for (const architecture of architectures) {
    if (!['x64', 'arm64'].includes(architecture)) throw new Error('Unsupported Windows helper architecture.');
    console.log(`Building Windows native isolation helper (${architecture})`);
    execFileSync('go', ['build', '-trimpath', '-ldflags=-s -w', '-o',
      path.join(outputDirectory, `stackharbor-helper-${architecture}.exe`), '.'], {
      cwd: directory, stdio: 'inherit', env: { ...process.env, CGO_ENABLED: '0', GOOS: 'windows', GOARCH: architecture === 'x64' ? 'amd64' : architecture },
    });
  }
}
