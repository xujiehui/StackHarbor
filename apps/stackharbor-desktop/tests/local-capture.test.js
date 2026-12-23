'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { captureLocalPage } = require('../src/local-capture');

const options = { url: 'http://127.0.0.1:3000/', width: 390, height: 844, signal: AbortSignal.abort() };

test('仅接受带端口的回环 HTTP，取消时无需创建窗口', async () => {
  for (const url of ['http://localhost:8080/path?q=1', options.url]) {
    await assert.rejects(captureLocalPage({ ...options, url }), /已取消/);
  }
  for (const url of ['file:///tmp/a', 'https://localhost:80/', 'http://localhost/', 'http://localhost:0/',
    'http://localhost:65536/', 'http://localhost:80@other.test/', 'http://localhost.test:80/',
    'http://127.1:80/', 'http://2130706433:80/', 'http://0.0.0.0:80/', 'http://localhost:80\\other/']) {
    await assert.rejects(captureLocalPage({ ...options, url }), /本机 HTTP/);
  }
});

test('拒绝越界尺寸、任意脚本、错误操作及超长输入', async () => {
  for (const width of [0, -1, 4097, 1.5, '390', NaN]) {
    await assert.rejects(captureLocalPage({ ...options, width }), /尺寸/);
  }
  const click = { type: 'click', selector: '#button' };
  for (const actions of [null, {}, [null], Array(21).fill(click), [ { ...click, type: 'eval' } ],
    [{ ...click, script: 'secret' }], [{ ...click, selector: ' ' }], [{ ...click, selector: 'x'.repeat(257) }],
    [{ ...click, type: 'fill' }], [{ ...click, type: 'fill', value: 'x'.repeat(1025) }]]) {
    await assert.rejects(captureLocalPage({ ...options, actions }), /操作/);
  }
});
