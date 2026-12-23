'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { defaultSettings, validateSettings, resolveDefaults } = require('./renderer/ai-config');
const { runTextCli } = require('./text-cli');

function loadAiSettings(userDataDirectory) {
  try {
    return validateSettings(JSON.parse(fs.readFileSync(path.join(userDataDirectory, 'ai-settings.json'), 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') return defaultSettings();
    throw new Error('AI 设置读取失败，请在 AI 设置页检查或重新保存。原文件未被改写。');
  }
}

function saveAiSettings(userDataDirectory, input) {
  const settings = validateSettings(input);
  fs.mkdirSync(userDataDirectory, { recursive: true, mode: 0o700 });
  const filename = path.join(userDataDirectory, 'ai-settings.json');
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(settings), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, filename);
  } catch {
    throw new Error('AI 设置保存失败，请检查磁盘空间和目录权限。');
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return settings;
}

async function testAiConnection(input, authorize, execute) {
  const { provider, model } = resolveDefaults(validateSettings(input));
  const providerName = provider === 'codex' ? 'Codex CLI' : 'Claude Code';
  const confirmed = await authorize({
    type: 'warning', message: `测试 ${providerName} 模型连通性？`,
    detail: `模型：${model || 'CLI 默认模型'}。将发送一条固定测试消息，不发送项目、源码或历史对话。测试不改写 CLI 配置。`,
    buttons: ['取消', '测试模型'], defaultId: 0, cancelId: 0,
  });
  if (confirmed !== true) return { canceled: true };
  const startedAt = Date.now();
  try {
    const result = await runTextCli({ provider, model,
      instructions: 'This is a connectivity test. Do not use tools. Reply with exactly NIGHTSHIFT_OK.',
      input: 'Reply with exactly NIGHTSHIFT_OK.', timeout: 60000 }, execute);
    if (result.text !== 'NIGHTSHIFT_OK') return { ok: false, provider, model, kind: 'response', elapsedMs: Date.now() - startedAt,
      message: '模型已有响应，但未返回约定的测试标记，请检查模型兼容性后重试。' };
    return { ok: true, provider, model, elapsedMs: Date.now() - startedAt, message: '模型已返回有效响应，连通性测试通过。' };
  } catch (error) {
    return { ok: false, provider, model, elapsedMs: Date.now() - startedAt, kind: error.kind || 'cli', message: error.message };
  }
}

module.exports = { loadAiSettings, saveAiSettings, testAiConnection };
