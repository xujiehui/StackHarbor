'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');
const { captureLocalPage } = require('../src/local-capture');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nightshift-capture-'));
app.setPath('userData', directory);
app.dock?.hide();
app.on('window-all-closed', () => {});
const services = [];

async function listen(handler) {
  const service = http.createServer(handler);
  services.push(service);
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  return `http://127.0.0.1:${service.address().port}/`;
}

async function smoke() {
  let otherRequests = 0;
  const other = await listen((_request, response) => {
    otherRequests++;
    response.end();
  });
  const value = `');throw new Error('secret');//`;
  const url = await listen((request, response) => {
    if (request.url === '/redirect') return response.writeHead(302, { Location: other }).end();
    if (request.url === '/slow') return;
    if (request.url !== '/') return response.writeHead(503).end();
    response.writeHead(200, { 'Content-Type': 'text/html' }).end(`<!doctype html>
      <body style="margin:0"><div style="width:500px;height:10px"></div><input id="field"><button>OK</button>
      <input type="password"><input type="file"><img src="${other}"><a href="${other}">link</a>
      <script>
        console.error('secret');
        fetch('/failure?secret');
        window.open('${other}');
        document.querySelector('button').onclick = () => {
          if (document.querySelector('#field').value === ${JSON.stringify(value)} && !localStorage.used)
            setTimeout(() => document.body.id = 'done', 100);
          localStorage.used = 'yes';
        };
      </script>`);
  });
  const options = { url, width: 390, height: 844 };
  for (const width of [390, 1920]) {
    const result = await captureLocalPage({ ...options, width, actions: [
      { type: 'fill', selector: '#field', value }, { type: 'click', selector: 'button' },
      { type: 'wait', selector: '#done' }, { type: 'click', selector: 'a' },
    ] });
    assert.ok(Buffer.isBuffer(result.png));
    assert.equal(result.png.toString('ascii', 1, 4), 'PNG');
    assert.equal(result.png.readUInt32BE(16), width);
    assert.equal(result.png.readUInt32BE(20), options.height);
    assert.equal(result.overflow, Math.max(0, 500 - width));
    assert.ok(result.consoleErrors.length);
    assert.ok(result.requestErrors.some(message => message.includes('503')));
    assert.doesNotMatch([...result.consoleErrors, ...result.requestErrors].join(), /secret/);
    assert.equal(BrowserWindow.getAllWindows().length, 0);
  }
  for (const type of ['file', 'password']) {
    const actions = [{ type: 'fill', selector: `input[type=${type}]`, value }];
    await assert.rejects(captureLocalPage({ ...options, actions }), /敏感/);
  }
  await assert.rejects(captureLocalPage({ ...options, url: url + 'redirect' }));
  await assert.rejects(captureLocalPage({ ...options, url: url + 'slow', signal: AbortSignal.timeout(300) }), /取消/);
  await assert.rejects(captureLocalPage({ ...options, actions: [{ type: 'wait', selector: '#missing' }] }), /超时/);
  assert.equal(otherRequests, 0);
  const { captureEvidence, loadVisualImage } = require('../src/visual-evidence');
  const { saveReport, updateEvidence, exportEvidence } = require('../src/shift-history');
  const afterUrl = await listen((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><body style="background:red">fixture</body>');
  });
  const visual = await captureEvidence(directory, { beforeUrl: url, afterUrl, dataLabel: 'fixture', actions: [] },
    new AbortController().signal, captureLocalPage, require('electron').nativeImage);
  assert.deepEqual(visual.results.map(result => result.width), [1920, 1440, 1366, 1024, 390]);
  assert.equal(visual.screenshots.length, 15);
  assert.ok(visual.results.every(result => result.changedPixels > 0 && result.totalPixels === result.width * result.height));
  assert.equal(visual.results.at(-1).beforeOverflow, 110);
  assert.match(await loadVisualImage(directory, { visual }, visual.screenshots[0]), /^data:image\/png;base64,/);
  saveReport(directory, directory, { project: 'fixture', shiftStartedAt: 1, finishedAt: 2, rows: [{ id: 'T1', title: 'fixture' }] });
  updateEvidence(directory, directory, 1, 'T1', { visual, conclusion: '人工确认' });
  const exported = exportEvidence(directory, directory, 1, directory);
  assert.match(fs.readFileSync(path.join(exported, 'report.md'), 'utf8'), /人工确认/);
  for (const reference of visual.screenshots) assert.ok(fs.existsSync(path.join(exported, 'screenshots', reference)));
  assert.equal(BrowserWindow.getAllWindows().length, 0);
  console.log('Electron capture smoke passed');
}

app.whenReady().then(smoke).catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await Promise.all(services.map(service => new Promise(resolve => {
    service.close(resolve);
    service.closeAllConnections();
  })));
  fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3 });
  app.exit(process.exitCode || 0);
});
