'use strict';

const { ipcMain, dialog } = require('electron');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { childEnvironment, hasStoredCredential, configureToolCredential, readToolCredential } = require('./execution-policy');
const { loadTeam, saveTeamEntry, saveProjectGrant } = require('./team-store');
const { inspectServer } = require('./team-mcp');
const { redactSecrets } = require('./renderer/privacy');
const execute = promisify(execFile);

function registerTeamIpc({ engine, getWindow, isBusy, trackOperation }) {
  function assertSource(event, writing = false) {
    if (event.sender !== getWindow()?.webContents) throw new Error('无效的团队配置访问来源。');
    if (writing && isBusy()) throw new Error('请等待当前执行或操作结束后修改团队与授权。');
  }

  ipcMain.handle('nightshift:load-team', event => {
    assertSource(event);
    return loadTeam(engine.userDataDir);
  });

  ipcMain.handle('nightshift:save-team-entry', (event, kind, input, revision) => {
    assertSource(event, true);
    if (kind === 'roles' && input?.enabled === false) {
      const references = Object.entries(engine.loadState()?.repositories || {}).flatMap(([repoPath, profile]) =>
        (profile.queue?.tasks || []).filter(task => ['queued', 'cooling_down'].includes(task.status) &&
          (task.roleId === input.id || task.teamPlan?.steps?.some(step => step.roleId === input.id)))
          .map(task => `${repoPath} · ${task.id} · ${task.title}`));
      if (references.length) return trackOperation(async () => {
        const confirmation = await dialog.showMessageBox(getWindow(), { type: 'warning', message: '此角色仍被待执行任务引用，确认停用？',
          detail: `${references.slice(0, 30).join('\n')}\n共 ${references.length} 项。停用后这些任务将无法启动，不会自动替换角色。`,
          buttons: ['取消', '停用并阻止相关新运行'], defaultId: 0, cancelId: 0 });
        if (confirmation.response !== 1) return { canceled: true };
        assertSource(event);
        return saveTeamEntry(engine.userDataDir, kind, input, revision);
      });
    }
    return saveTeamEntry(engine.userDataDir, kind, input, revision);
  });

  ipcMain.handle('nightshift:save-team-grant', (event, repoPath, input, revision) => {
    assertSource(event, true);
    if (!engine.loadState()?.repositories?.[repoPath]) throw new Error('请先选择并保存本地项目。');
    return trackOperation(async () => {
      const catalog = loadTeam(engine.userDataDir);
      const scopeDetails = (input.mcpTools || []).slice(0, 20).map(reference => {
        const [serverId, toolName] = reference.split(':');
        const server = catalog.servers.find(entry => entry.id === serverId);
        const tool = server?.tools.find(entry => entry.name === toolName);
        return tool ? `${server.name} / ${tool.name}\n地址：${server.url}\n本地归属：${tool.projectRepoPath || repoPath}\n固定参数：${redactSecrets(JSON.stringify(tool.bindings)).slice(0, 2000)}` : `${reference}（定义不可用）`;
      });
      const result = await dialog.showMessageBox(getWindow(), {
        type: 'warning', message: '确认此项目的 AI 团队授权？',
        detail: [repoPath, `角色：${(input.roleIds || []).join('、') || '无'}`,
          `执行器：${(input.providers || []).join('、') || '无'} · 账号引用：${(input.accountIds || []).join('、') || '无'}`,
          `读取项目：${input.permissions?.read === true ? '允许' : '不允许'} · 修改代码：${input.permissions?.write === true ? '允许' : '不允许'}`,
          `完整命令白名单：${(input.permissions?.commands || []).join('\n') || '无'}`,
          `Skills：${(input.skillIds || []).join('、') || '无'}`,
          `MCP 工具：${(input.mcpTools || []).join('、') || '无'}`,
          ...scopeDetails,
          '命令和远端工具可能修改数据。只批准可信内容。启用不等于启动，实际执行仍需单独确认。',
        ].join('\n'), buttons: ['取消', '保存项目授权'], defaultId: 0, cancelId: 0,
      });
      if (result.response !== 1) return { canceled: true };
      assertSource(event);
      return saveProjectGrant(engine.userDataDir, repoPath, input, revision);
    });
  });

  ipcMain.handle('nightshift:inspect-team-connection', (event, provider) => {
    assertSource(event, true);
    if (!['codex', 'claude'].includes(provider)) throw new Error('未知的执行器。');
    return trackOperation(async () => {
      let loggedIn = false;
      try {
        const result = await execute(provider, provider === 'codex' ? ['login', 'status'] : ['auth', 'status'], {
          env: childEnvironment(provider, provider, 'cli'), cwd: os.tmpdir(), timeout: 8000, maxBuffer: 16384,
        });
        loggedIn = /"loggedIn"\s*:\s*true|logged in|已登录/i.test(`${result.stdout}\n${result.stderr}`);
      } catch { /* 只返回连接状态，不回显 CLI 的账号输出。 */ }
      return { provider, loggedIn, stored: hasStoredCredential(provider),
        message: loggedIn ? 'CLI 已登录；角色隔离运行仍会单独核验认证兼容性。' : '未确认 CLI 登录，请在终端检查或配置安全存储凭据。' };
    });
  });

  ipcMain.handle('nightshift:inspect-team-server', (event, serverId) => {
    assertSource(event, true);
    const server = loadTeam(engine.userDataDir).servers.find(entry => entry.id === serverId && entry.enabled);
    if (!server) throw new Error('未找到启用的 MCP 服务器。');
    return trackOperation(async () => {
      try { return { ok: true, tools: await inspectServer(server, undefined, readToolCredential(engine.userDataDir, server.id, server.url)) }; }
      catch { return { ok: false, message: 'MCP 连接或认证失败。未自动授权或调用任何业务工具，请检查服务配置。' }; }
    });
  });

  ipcMain.handle('nightshift:team-server-credential', (event, serverId, value) => {
    assertSource(event, true);
    const server = loadTeam(engine.userDataDir).servers.find(candidate => candidate.id === serverId);
    if (!server) throw new Error('请先保存 MCP 服务器。');
    configureToolCredential(engine.userDataDir, serverId, value, server.url);
    return { ok: true };
  });

  ipcMain.handle('nightshift:accept-role-report', (event, repoPath, taskId) => {
    assertSource(event, true);
    const profile = engine.loadState()?.repositories?.[repoPath];
    const task = profile?.queue.tasks.find(candidate => candidate.id === taskId);
    if (!task?.reportOnly || task.status !== 'ready_for_review' || !/^[a-f\d-]{36}$/.test(task.artifact?.id || '')) {
      throw new Error('未找到可验收的只读报告产物。');
    }
    const filename = path.join(engine.userDataDir, 'role-artifacts', `${task.artifact.id}.json`);
    const descriptor = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const statistics = fs.fstatSync(descriptor);
      if (!statistics.isFile() || statistics.nlink !== 1 || statistics.size > 128 * 1024) throw new Error('报告产物无效。');
      const artifact = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
      if (artifact.id !== task.artifact.id || artifact.summary !== task.artifact.summary) throw new Error('报告与宿主保存的产物不一致。');
    } finally { fs.closeSync(descriptor); }
    return trackOperation(async () => {
      const confirmation = await dialog.showMessageBox(getWindow(), {
        type: 'question', message: `确认验收报告 ${task.id}？`,
        detail: '此操作只记录报告验收，不合并代码、不创建代码提交、不推送远程。',
        buttons: ['取消', '验收报告'], defaultId: 0, cancelId: 0,
      });
      if (confirmation.response !== 1) return { canceled: true };
      if (task.worktree) {
        engine.confirmReview(task.id, repoPath, task.worktree, task.inputCommitSha || task.worktree.baseSha, profile.queue.protectedPaths);
        return engine.discardLocalTask(task.id, repoPath, task.worktree);
      }
      return { ok: true };
    });
  });
}

module.exports = { registerTeamIpc };
