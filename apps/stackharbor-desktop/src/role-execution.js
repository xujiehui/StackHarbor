'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { runRole } = require('./role-runtime');
const { createRoleModel } = require('./role-cli');
const { assertPolicyCurrent } = require('./team-store');
const { callAuthorizedTool } = require('./team-mcp');
const { redactSecrets } = require('./renderer/privacy');
const { readToolCredential, hasStoredCredential } = require('./execution-policy');
const { buildShellInvocation } = require('./platform-process');

async function executeRole(engine, policy, input, worktreePath, run, deadline, emit, protectedPaths) {
  const controller = run.controller || (run.controller = new AbortController());
  const timer = setTimeout(() => controller.abort(), Math.max(1, deadline - Date.now()));
  let model;
  try {
    assertPolicyCurrent(engine.userDataDir, policy);
    if (policy.account.source === 'stored' && !hasStoredCredential(policy.provider)) throw new Error('所选安全存储账号尚未配置凭据。');
    run.checkpoint?.();
    if (run.canceled) controller.abort();
    model = await (engine.roleModelFactory || createRoleModel)({ policy, signal: controller.signal,
      onEvent: event => emit(event.type, event.message || '角色进程状态更新', event) });
    const result = await runRole({ policy: { ...policy, ...(protectedPaths ? { protectedPaths } : {}) }, input, worktreePath, signal: controller.signal,
      callModel: options => model.callModel(options),
      checkAuthorization: () => { assertPolicyCurrent(engine.userDataDir, policy); run.checkpoint?.(); },
      onEvent: event => {
        if (event.type === 'role_tool' && event.status === 'started' && ['mcp', 'run_command'].includes(event.tool)) {
          run.sideEffects = true;
          emit(event.type, event.message || '角色工具执行', { ...event, sideEffects: true });
          run.checkpoint?.();
          return;
        }
        emit(event.type, event.message || '角色工具执行', event);
      },
      callMcp: async (server, tool, parameters, signal) => {
        const credential = readToolCredential(engine.userDataDir, server.id, server.url);
        const result = await callAuthorizedTool(server, tool, parameters, signal, credential);
        function removeCredential(value) {
          if (typeof value === 'string') return credential ? value.replaceAll(credential, '[已隐藏]') : value;
          if (Array.isArray(value)) return value.map(removeCredential);
          if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, content]) => [key, removeCredential(content)]));
          return value;
        }
        return removeCredential(result);
      },
      executeCommand: async (command, directory) => {
        // 宿主已批准的完整命令也必须经过外层沙箱，不能降级为裸 shell。
        if (!engine.wrapCommand) throw new Error('角色命令缺少必需的沙箱包装，已阻止执行。');
        const invocation = buildShellInvocation(command);
        const result = await engine._spawnWithTimeout(invocation.command, invocation.args, directory, run,
          Math.max(1, Math.min(600000, deadline - Date.now())), 'verify');
        if (result.code !== 0) throw new Error(`获准命令执行失败（退出码 ${result.code}）：${redactSecrets(result.stderr || result.stdout).slice(-4000)}`);
        return { stdout: redactSecrets(result.stdout), stderr: redactSecrets(result.stderr), code: result.code };
      },
    });
    return { code: 0, stdout: result.summary, stderr: '', summary: result.summary, severity: result.severity };
  } catch (error) {
    if (controller.signal.aborted) return { code: 124, timedOut: !run.canceled, stdout: '', stderr: '角色执行已取消或超时。', errorText: '角色执行已取消或超时。' };
    const failureKind = ['auth', 'network', 'service', 'rate_limit', 'proxy', 'missing', 'timeout'].includes(error.kind) ? error.kind : 'cli';
    return { code: 1, stdout: '', stderr: redactSecrets(error.message), errorText: redactSecrets(error.message),
      failureKind, rateLimited: failureKind === 'rate_limit' };
  } finally {
    clearTimeout(timer);
    await model?.close();
  }
}

function saveRoleArtifact(userDataDir, policy, summary) {
  const root = path.join(userDataDir, 'role-artifacts');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(root).isSymbolicLink()) throw new Error('角色产物目录不可为链接。');
  const artifact = { id: randomUUID(), roleId: policy.role.id, roleVersion: policy.role.version,
    kind: policy.role.kind, summary: redactSecrets(summary), createdAt: Date.now() };
  fs.writeFileSync(path.join(root, `${artifact.id}.json`), JSON.stringify(artifact), { flag: 'wx', mode: 0o600 });
  return artifact;
}

module.exports = { executeRole, saveRoleArtifact };
