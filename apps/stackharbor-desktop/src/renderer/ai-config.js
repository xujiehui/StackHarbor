'use strict';

const aiConfiguration = (() => {
  function validateModel(model) {
    if (typeof model !== 'string' || (model && !/^[a-zA-Z0-9][\w.:/-]{0,99}$/.test(model))) {
      throw new Error('模型 ID 无效，请填写不超过 100 字符的模型名称，或留空沿用 CLI 默认。');
    }
    return model;
  }

  function validateSettings(settings) {
    if (!settings || settings.version !== 1 || !['codex', 'claude'].includes(settings.provider) ||
        !settings.models || Array.isArray(settings.models)) throw new Error('AI 设置格式无效。');
    return { version: 1, provider: settings.provider,
      models: { codex: validateModel(settings.models.codex), claude: validateModel(settings.models.claude) } };
  }

  function defaultSettings() {
    return { version: 1, provider: 'codex', models: { codex: '', claude: '' } };
  }

  function resolveDefaults(settings = defaultSettings(), provider = settings.provider) {
    if (!['codex', 'claude'].includes(provider)) throw new Error('请选择有效的 AI 工具。');
    return { provider, model: validateModel(settings.models[provider]) };
  }

  return { validateModel, validateSettings, defaultSettings, resolveDefaults };
})();

if (typeof module !== 'undefined') module.exports = aiConfiguration;
