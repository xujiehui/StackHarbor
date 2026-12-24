'use strict';

const { executeFile, terminateProcessTree } = require('./platform-process');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { childEnvironment } = require('./execution-policy');
const { validateModel } = require('./renderer/ai-config');

function cliFailure(provider, error, output = '') {
  const label = provider === 'codex' ? 'Codex CLI' : 'Claude Code';
  let kind = 'cli';
  let message = `${label} 请求失败，请检查 CLI 版本、登录状态和网络。`;
  if (['ENOENT', 'EACCES'].includes(error?.code)) { kind = 'missing'; message = `未找到或无法启动 ${label}，请检查安装和 PATH。`; }
  else if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') { kind = 'output'; message = `${label} 输出过长，请缩小请求范围。`; }
  else if (error?.killed) { kind = 'timeout'; message = `${label} 请求超时或被终止。`; }
  else if (/\b401\b|\b403\b|unauthorized|not (?:logged|signed) in|authentication|invalid[ _-]api[ _-]key|未登录/i.test(output)) {
    kind = 'auth'; message = `${label} 登录或授权无效，请在终端重新登录并检查服务权限。`;
  } else if (/model.{0,100}(?:not found|not available|not supported|unsupported|does not exist)|(?:unknown|invalid|unsupported).{0,40}model|model_not_found|模型.*(?:不存在|不支持)/i.test(output)) {
    kind = 'model'; message = `${label} 无法使用所选模型，请核对模型 ID、服务支持和账号权限。`;
  } else if (/\b429\b|rate.?limit|quota|限流|额度/i.test(output)) {
    kind = 'quota'; message = `${label} 请求被限流或服务受限，请稍后重试并检查服务可用性。`;
  } else if (/ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|network|fetch failed|connection|proxy|网络/i.test(output)) {
    kind = 'network'; message = `${label} 网络或代理连接失败，请检查网络与 CLI 服务地址。`;
  }
  return Object.assign(new Error(message), { kind });
}

function parseCodexServers(output) {
  try {
    const servers = JSON.parse(output);
    if (!Array.isArray(servers) || servers.some(server => typeof server?.name !== 'string' || !server.name || server.name.length > 255)) throw new Error();
    return servers;
  } catch { throw new Error('无法读取 Codex CLI 的 MCP 配置，请检查 CLI 版本。'); }
}

function buildCodexTextArguments(servers, instructions, model = '') {
  validateModel(model);
  // Empty tables are merged with user config; explicitly disable each discovered server.
  const serverOverrides = servers.map(server => `${JSON.stringify(server.name)}={command="/usr/bin/false",enabled=false}`).join(',');
  const disabledFeatures = ['shell_tool', 'unified_exec', 'apps', 'hooks', 'plugins', 'browser_use', 'computer_use', 'code_mode', 'js_repl', 'multi_agent', 'view_image'];
  return ['-s', 'read-only', '-a', 'never', ...disabledFeatures.flatMap(feature => ['-c', `features.${feature}=false`]),
    '-c', `mcp_servers={${serverOverrides}}`, '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
    '-c', `developer_instructions=${JSON.stringify(instructions)}`, 'exec', '--skip-git-repo-check', '--ephemeral', '--json',
    ...(model ? [`--model=${model}`] : []), '-'];
}

function parseCodexReply(output) {
  let events;
  try { events = output.split(/\r?\n/).filter(line => line.trim()).map(line => JSON.parse(line)); }
  catch { throw cliFailure('codex'); }
  if (!events.some(event => event?.type === 'turn.completed') || events.some(event => ['error', 'turn.failed'].includes(event?.type))) {
    throw cliFailure('codex', null, output);
  }
  const reply = events.filter(event => event?.type === 'item.completed' && event.item?.type === 'agent_message').at(-1)?.item.text;
  if (typeof reply !== 'string' || !reply.trim()) throw cliFailure('codex');
  return reply.trim();
}

async function runTextCli({ provider = 'codex', model = '', instructions, input, timeout = 120000, rolePolicy, roleDataDir }, execute = executeFile) {
  if (rolePolicy) {
    const { assertPolicyCurrent } = require('./team-store');
    const { hasStoredCredential } = require('./execution-policy');
    assertPolicyCurrent(roleDataDir, rolePolicy);
    if (rolePolicy.role.kind === 'execute') throw new Error('对话与需求拆解只能使用只读角色。');
    if (rolePolicy.account.source === 'stored' && !hasStoredCredential(rolePolicy.provider)) throw new Error('所选安全存储账号尚未配置凭据。');
    const result = await require('./role-cli').runRoleText({ policy: { ...rolePolicy, timeoutMs: timeout },
      instructions: `${rolePolicy.instructions}\n\n宿主任务规则（优先于角色自定义提示词）：\n${instructions}`, input });
    assertPolicyCurrent(roleDataDir, rolePolicy);
    return result;
  }
  if (!['codex', 'claude'].includes(provider)) throw new Error('请选择有效的 AI 工具。');
  validateModel(model);
  const directory = await mkdtemp(join(tmpdir(), 'nightshift-chat-'));
  const deadline = Date.now() + timeout;
  const executeCli = (args, content) => new Promise((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(cliFailure(provider, { killed: true }));
    const child = execute(provider, args, {
      env: childEnvironment(provider), cwd: directory, timeout: args[0] === 'mcp' ? Math.min(8000, remaining) : remaining,
      killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8',
    }, (error, stdout, stderr) => {
      if (error) return reject(cliFailure(provider, error, `${stdout || ''}\n${stderr || ''}`));
      resolve(stdout);
    });
    child.stdin.on('error', () => terminateProcessTree(child, 'SIGKILL'));
    child.stdin.end(content);
  });
  try {
    let args;
    if (provider === 'codex') {
      const servers = parseCodexServers(await executeCli(['mcp', 'list', '--json']));
      args = buildCodexTextArguments(servers, instructions, model);
    } else {
      const instructionArguments = ['--system-prompt', instructions];
      if (process.platform === 'win32') {
        // Batch shims cannot safely carry multiline arguments; keep instructions out of cmd.exe.
        const instructionFile = join(directory, 'instructions.txt');
        await writeFile(instructionFile, instructions, { flag: 'wx', mode: 0o600 });
        instructionArguments.splice(0, 2, '--system-prompt-file', instructionFile);
      }
      args = ['-p', '--output-format', 'json', '--tools', '', '--permission-mode', 'dontAsk',
        '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--disable-slash-commands', '--setting-sources', '',
        '--no-session-persistence', ...(model ? [`--model=${model}`] : []),
        ...instructionArguments];
    }
    const output = await executeCli(args, input);
    if (provider === 'codex') return { text: parseCodexReply(output) };
    let response;
    try { response = JSON.parse(output); } catch { throw cliFailure(provider); }
    if (response?.is_error || response?.subtype !== 'success' || typeof response.result !== 'string' || !response.result.trim()) throw cliFailure(provider, null, output);
    return { text: response.result.trim() };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

module.exports = { runTextCli, buildCodexTextArguments, parseCodexServers, parseCodexReply };
