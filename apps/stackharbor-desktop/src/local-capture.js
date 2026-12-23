'use strict';

const { randomUUID } = require('node:crypto');

class CaptureError extends Error {}

function validateTarget(url, width, height) {
  const match = typeof url === 'string' && url.length <= 2048 &&
    /^http:\/\/(?:127\.0\.0\.1|localhost):([1-9]\d{0,4})(?:\/[^\s\\\x00-\x1f]*)?$/.exec(url);
  if (!match || Number(match[1]) > 65535) throw new CaptureError('仅支持带端口的本机 HTTP 地址');
  if (![width, height].every(size => Number.isInteger(size) && size > 0 && size <= 4096)) {
    throw new CaptureError('截图尺寸无效');
  }
  return new URL(url);
}

function validateActions(actions) {
  if (!Array.isArray(actions) || actions.length > 20) throw new CaptureError('操作列表无效或超过 20 步');
  return Array.from(actions, action => {
    const { type, selector, value } = action || {};
    if (!['click', 'fill', 'wait'].includes(type) || typeof selector !== 'string' ||
        selector.length > 256 || !selector.trim() || Array.isArray(action) ||
        Object.keys(action).some(key => !['type', 'selector', 'value'].includes(key)) ||
        (type === 'fill' ? typeof value !== 'string' || value.length > 1024 : value !== undefined)) {
      throw new CaptureError('页面操作无效');
    }
    return { type, selector, value };
  });
}

function restrictSession(session, contents, origin, report) {
  function allowed(url) {
    const target = URL.parse(url);
    return target?.protocol === 'http:' && target.origin === origin && !target.username && !target.password;
  }
  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.setDevicePermissionHandler(() => false);
  session.on('will-download', event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('login', (event, _details, _auth, callback) => {
    event.preventDefault();
    callback();
  });
  for (const name of ['will-frame-navigate', 'will-redirect', 'will-navigate']) {
    contents.on(name, event => {
      if (!allowed(event.url)) {
        event.preventDefault();
        report('已拦截非同源跳转');
      }
    });
  }
  session.webRequest.onBeforeRequest((details, callback) => {
    const cancel = !allowed(details.url);
    if (cancel) report('已拦截非同源请求');
    callback({ cancel });
  });
  session.webRequest.onHeadersReceived(({ responseHeaders = {} }, callback) => {
    const headers = { ...responseHeaders };
    const policy = Object.keys(headers).find(key => key.toLowerCase() === 'content-security-policy') || 'Content-Security-Policy';
    headers[policy] = [...(headers[policy] || []),
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; object-src 'none'; worker-src 'none'; form-action 'self'; base-uri 'self'; sandbox allow-scripts allow-same-origin allow-forms"];
    headers['X-DNS-Prefetch-Control'] = ['off'];
    callback({ responseHeaders: headers });
  });
  session.webRequest.onCompleted(({ statusCode, resourceType }) => {
    if (statusCode >= 400) report(`${resourceType} HTTP ${statusCode}`);
  });
  session.webRequest.onErrorOccurred(({ resourceType }) => report(`${resourceType} 请求失败`));
  return allowed;
}

// Runs in an isolated world. Action fields are passed as data, never as source code.
async function performAction({ type, selector, value }) {
  const deadline = Date.now() + 4000;
  let element = document.querySelector(selector);
  while (!element && type === 'wait' && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
    element = document.querySelector(selector);
  }
  if (!element) return 'missing';
  const control = element.closest('label')?.control || element;
  if ([control, element].some(node => node instanceof HTMLInputElement && ['password', 'file'].includes(node.type))) return 'unsafe';
  if (type === 'wait') return 'ok';
  if (element.matches(':disabled')) return 'invalid';
  if (type === 'click') {
    if (element.closest('a,area')?.protocol === 'javascript:') return 'unsafe';
    element.click();
  } else {
    if (!(element instanceof HTMLTextAreaElement || (element instanceof HTMLInputElement &&
        ['text', 'email', 'tel', 'search', 'url', 'number'].includes(element.type))) || element.readOnly) return 'invalid';
    element.value = value;
    for (const name of ['input', 'change']) element.dispatchEvent(new Event(name, { bubbles: true }));
  }
  return 'ok';
}

async function captureLocalPage({ url, width, height, actions = [], signal }) {
  const target = validateTarget(url, width, height);
  const steps = validateActions(actions);
  if (signal?.aborted) throw new CaptureError('截图已取消');
  const { BrowserWindow, session } = require('electron');
  const consoleErrors = [];
  const requestErrors = [];
  let captureWindow, timer, cancel;
  try {
    const isolated = session.fromPartition(`capture-${randomUUID()}`, { cache: false });
    captureWindow = new BrowserWindow({
      width, height, show: false, frame: false, useContentSize: true, enableLargerThanScreen: true,
      webPreferences: {
        session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false,
        webSecurity: true, disableDialogs: true, backgroundThrottling: false, webviewTag: false,
      },
    });
    const contents = captureWindow.webContents;
    const allowed = restrictSession(isolated, contents, target.origin, message => {
      if (requestErrors.length < 50) requestErrors.push(message);
    });
    contents.on('console-message', event => {
      if (event.level === 'error' && consoleErrors.length < 50) consoleErrors.push(`控制台错误（行 ${event.lineNumber}）`);
    });
    const interrupted = new Promise((_, reject) => {
      cancel = () => reject(new CaptureError('截图已取消'));
      signal?.addEventListener('abort', cancel, { once: true });
      timer = setTimeout(() => reject(new CaptureError('截图超时')), 20000);
    });
    async function run() {
      await isolated.setProxy({ mode: 'direct' });
      await contents.loadURL(target.href);
      contents.debugger.attach();
      await contents.debugger.sendCommand('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      for (const step of steps) {
        if (!allowed(contents.getURL())) throw new CaptureError('页面来源无效');
        const { frameTree } = await contents.debugger.sendCommand('Page.getFrameTree');
        const { executionContextId } = await contents.debugger.sendCommand('Page.createIsolatedWorld', { frameId: frameTree.frame.id });
        const { result } = await contents.debugger.sendCommand('Runtime.callFunctionOn', {
          executionContextId, functionDeclaration: performAction.toString(), arguments: [{ value: step }],
          awaitPromise: true, returnByValue: true,
        });
        if (result.value === 'missing') throw new CaptureError('未找到操作元素或等待超时');
        if (result.value === 'unsafe') throw new CaptureError('已拒绝敏感控件或不安全操作');
        if (result.value !== 'ok') throw new CaptureError('页面操作失败');
      }
      const overflow = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code: `
        document.fonts.ready.then(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() =>
          resolve(Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth))))))
      ` }]);
      const { data } = await contents.debugger.sendCommand('Page.captureScreenshot', { format: 'png' });
      if (!allowed(contents.getURL())) throw new CaptureError('页面来源无效');
      return { png: Buffer.from(data, 'base64'), consoleErrors: [...consoleErrors], requestErrors: [...requestErrors], overflow };
    }
    return await Promise.race([interrupted, run()]);
  } catch (error) {
    if (error instanceof CaptureError) throw error;
    throw new CaptureError('本地页面采集失败，请检查服务及页面操作');
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
    if (captureWindow && !captureWindow.isDestroyed()) captureWindow.destroy();
  }
}

module.exports = { captureLocalPage };
