'use strict';

const { runTextCli } = require('./text-cli');
const { validateModel } = require('./renderer/ai-config');

const instructions = '你是项目需求助手。仅根据提供的对话回答最后一个问题，澄清目标、范围与验收标准，按需整理可交给开发者的任务说明。没有仓库访问或执行权限，不声称已创建、检查或执行任务。';

async function askConversation(options, authorize, execute) {
  const { project, messages, provider = 'codex', model = '' } = options || {};
  if (typeof project !== 'string' || !project.trim() || project.length > 255 || /[\r\n]/.test(project)) throw new Error('请选择有效项目。');
  if (!['codex', 'claude'].includes(provider)) throw new Error('请选择有效的对话工具。');
  validateModel(model);
  if (!Array.isArray(messages) || messages.length % 2 !== 1 || messages.length > 199) throw new Error('对话无效或过长，请新建对话。');
  let length = 0;
  const history = Array.from(messages, (message, index) => {
    const role = index % 2 ? 'assistant' : 'user';
    if (message?.role !== role || typeof message.content !== 'string' || !message.content.trim()) throw new Error('对话内容无效。');
    length += message.content.length;
    if (length > 100000) throw new Error('对话超过 100000 字符，请新建对话。');
    return { role, content: message.content };
  });
  const providerName = provider === 'codex' ? 'Codex CLI' : 'Claude Code';
  const confirmed = await authorize({
    type: 'warning', message: `向 ${providerName} 发送本轮对话？`,
    detail: `${options.rolePolicy ? `角色：${options.rolePolicy.role.name} v${options.rolePolicy.role.version}。` : ''}模型：${model || 'CLI 默认模型'}。将发送项目名「${project}」及本对话全部 ${history.length} 条消息（共 ${length} 字符）。请确认不含敏感信息。仅讨论，不读取仓库、不执行任务。`,
    buttons: ['取消', '授权本轮并发送'], defaultId: 0, cancelId: 0,
  });
  if (confirmed !== true) return null;

  const result = await runTextCli({ provider, model, instructions, input: JSON.stringify({ project, messages: history }),
    rolePolicy: options.rolePolicy, roleDataDir: options.roleDataDir }, execute);
  return result.text;
}

module.exports = { askConversation };
