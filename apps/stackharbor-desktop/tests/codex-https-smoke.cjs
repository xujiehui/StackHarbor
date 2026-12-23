'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { NightShiftDesktopEngine } = require('../src/engine');
const { wrapCommand } = require('../src/execution-policy');
const { buildCodexTextArguments } = require('../src/text-cli');

async function main() {
  assert.equal(process.platform, 'darwin', 'This test verifies macOS certificate access inside the sandbox.');
  assert.ok(process.argv[2], 'Usage: npm run test:codex-https -- https://your-authenticated-gateway/v1');
  const endpoint = new URL(process.argv[2]);
  assert.equal(endpoint.protocol, 'https:');
  assert.ok(!endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, 'Use a gateway URL without credentials.');
  const originalEnvironment = process.env;
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-codex-https-')));
  try {
    const workingDirectory = path.join(root, 'worktree');
    const runtimeDirectory = path.join(root, 'codex-home');
    const temporaryDirectory = path.join(root, 'temporary');
    for (const directory of [workingDirectory, runtimeDirectory, temporaryDirectory]) fs.mkdirSync(directory);
    fs.writeFileSync(path.join(runtimeDirectory, 'config.toml'), [
      'model_provider = "unauthenticated_https_probe"', 'model = "nightshift-no-inference-probe"',
      '[model_providers.unauthenticated_https_probe]', 'name = "Unauthenticated HTTPS diagnostic"',
      `base_url = ${JSON.stringify(endpoint.href.replace(/\/$/, ''))}`, 'wire_api = "responses"',
      'requires_openai_auth = false', 'request_max_retries = 0', 'stream_max_retries = 0',
    ].join('\n'));
    // Keep native certificate verification and system proxy discovery; never load real credentials or MCPs.
    process.env = { PATH: originalEnvironment.PATH, HOME: root, CODEX_HOME: runtimeDirectory, TMPDIR: temporaryDirectory };
    const engine = new NightShiftDesktopEngine(root);
    engine.wrapCommand = wrapCommand;
    const args = buildCodexTextArguments([], 'HTTPS transport diagnostic only. Do not execute tools.');
    args.unshift('-c', 'features.unbounded_connection_retries=false');
    const run = { taskId: 'https-probe', runtime: 'codex', canceled: false };
    const result = await engine._spawnWithTimeout('codex', args, workingDirectory, run, 20000, 'review',
      'Unauthenticated HTTPS connectivity probe. No project content.', 'codex');
    assert.equal(result.timedOut, false, 'Gateway probe timed out.');
    const events = result.stdout.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line));
    const failure = events.find(event => event.type === 'turn.failed')?.error?.message || '';
    assert.match(failure, /unexpected status 401 Unauthorized/, 'Expected an HTTP 401 response, not a transport error.');
    assert.doesNotMatch(`${result.stderr}\n${result.stdout}`, /Connection failed|error sending request|failed to initialize in-process app-server client/);
    assert.equal(result.code, 1, 'The deliberately unauthenticated probe should be rejected by the gateway.');
    console.log(`PASS: sandboxed real Codex completed verified HTTPS to ${endpoint.origin} and received HTTP 401.`);
    console.log('PASS: no real account, API key, project content, paid inference, or disabled certificate verification used.');
  } finally {
    process.env = originalEnvironment;
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
