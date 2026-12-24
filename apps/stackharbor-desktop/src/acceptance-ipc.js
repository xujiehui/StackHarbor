'use strict';

const { ipcMain, dialog, nativeImage } = require('electron');
const { captureLocalPage } = require('./local-capture');
const { readDiffContext, openDiffEditor } = require('./diff-context');
const { validateVisualOptions, captureEvidence, loadVisualImage } = require('./visual-evidence');
const { updateEvidence, exportEvidence } = require('./shift-history');
const { redactSecrets } = require('./renderer/privacy');

function registerAcceptance(engine, getWindow, busy, trackOperation) {
  let controller;
  function findTask(repoPath, taskId) {
    const task = engine.loadState()?.repositories?.[repoPath]?.queue.tasks.find(item => item.id === taskId);
    if (!task || !Number.isSafeInteger(task.shiftStartedAt)) throw new Error('未找到任务或对应的批次记录');
    return task;
  }
  ipcMain.handle('nightshift:diff-context', (_event, ...args) => readDiffContext(engine, ...args));
  ipcMain.handle('nightshift:diff-editor', (_event, ...args) => openDiffEditor(engine, ...args));
  ipcMain.handle('nightshift:visual-image', (_event, repoPath, taskId, relative) =>
    loadVisualImage(engine.userDataDir, findTask(repoPath, taskId), relative));
  ipcMain.handle('nightshift:conclusion', (_event, repoPath, taskId, text) => {
    if (busy() || typeof text !== 'string' || text.length > 8000) throw new Error('请在批次结束后填写有效结论');
    const task = findTask(repoPath, taskId);
    const returned = task.status === 'queued' && task.reviewReturn?.shiftStartedAt === task.shiftStartedAt;
    const runId = task.runs?.filter(run => run.shiftStartedAt === task.shiftStartedAt).at(-1)?.id;
    if (returned && task.reviewReturn.runId !== runId) throw new Error('打回与执行记录不匹配。');
    const decision = ['approved', 'merged', 'published', 'discarded'].includes(task.status);
    const patch = { conclusion: redactSecrets(text) };
    if (returned || decision) patch.statusCode = returned ? 'returned' : task.status;
    return updateEvidence(engine.userDataDir, repoPath, task.shiftStartedAt, taskId, patch, runId);
  });
  ipcMain.handle('nightshift:export-evidence', async (_event, repoPath, timestamp) => {
    const choice = await dialog.showOpenDialog(getWindow(), { title: '选择证据包保存目录（截图可能含敏感信息）', properties: ['openDirectory', 'createDirectory'] });
    if (choice.canceled) return { canceled: true };
    const exported = await exportEvidence(engine.userDataDir, repoPath, timestamp, choice.filePaths[0]);
    return { canceled: false, path: typeof exported === 'string' ? exported : exported.path };
  });
  ipcMain.handle('nightshift:run-visual', (_event, repoPath, taskId, options) => {
    if (controller || busy()) throw new Error('请等待当前操作完成');
    const task = findTask(repoPath, taskId);
    validateVisualOptions(options);
    controller = new AbortController();
    const { signal } = controller;
    return trackOperation(async () => {
      try {
        const steps = options.actions.map(action => `${action.type} ${action.selector}`).join('\n');
        const confirmation = await dialog.showMessageBox(getWindow(), { type: 'warning', buttons: ['取消', '确认执行'], defaultId: 0, cancelId: 0,
          message: '确认对两个本地页面分别执行 5 次操作？',
          detail: `${options.beforeUrl}\n${options.afterUrl}\n${steps}\n请确认两端使用相同测试数据。操作可能改变数据，截图不会自动打码。不会启动或关闭你的服务。` });
        if (confirmation.response !== 1 || signal.aborted) return { canceled: true };
        const visual = await captureEvidence(engine.userDataDir, options, signal, captureLocalPage, nativeImage);
        const report = await updateEvidence(engine.userDataDir, repoPath, task.shiftStartedAt, taskId, { visual });
        return { ...visual, report };
      } catch (error) {
        if (signal.aborted) return { canceled: true };
        throw new Error(redactSecrets(error.message));
      } finally { controller = null; }
    });
  });
  const cancel = () => controller?.abort();
  ipcMain.handle('nightshift:cancel-visual', cancel);
  return { cancel, running: () => Boolean(controller) };
}

module.exports = { registerAcceptance };
