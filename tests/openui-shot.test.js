'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { renderOpenUiProgram } = require('../service/lib/openui-render');
const { CdpClient, findBrowser, renderHtmlToPng } = require('../service/lib/openui-shot');

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const fakeSocket = () => {
  const listeners = new Map();
  const socket = {
    readyState: 1,
    sent: [],
    addEventListener(type, handler) {
      const list = listeners.get(type) || [];
      list.push(handler);
      listeners.set(type, list);
    },
    send(raw) {
      socket.sent.push(JSON.parse(raw));
    },
    close() {
      socket.readyState = 3;
      for (const handler of listeners.get('close') || []) handler({});
    },
    emit(message) {
      for (const handler of listeners.get('message') || []) handler({ data: JSON.stringify(message) });
    },
  };
  return socket;
};

test('the CDP client resolves replies, rejects errors and closes pending calls', async () => {
  const socket = fakeSocket();
  const client = new CdpClient(socket);
  const events = [];
  client.on('Page.loadEventFired', (params) => events.push(params));

  const enabled = client.send('Page.enable');
  assert.equal(socket.sent[0].method, 'Page.enable');
  socket.emit({ id: 1, result: { ok: true } });
  assert.deepEqual(await enabled, { ok: true });

  const failed = client.send('Bad.method');
  socket.emit({ id: 2, error: { message: 'CDP exploded' } });
  await assert.rejects(failed, (error) => error.code === 'OPENUI_CDP' && /exploded/.test(error.message));

  const hanging = client.send('Page.captureScreenshot');
  socket.emit({ method: 'Page.loadEventFired', params: { timestamp: 1 } });
  assert.deepEqual(events, [{ timestamp: 1 }]);
  socket.close();
  await assert.rejects(hanging, /connection closed/);
});

test('findBrowser works when a guest service hides ProgramFiles from the environment', () => {
  const saved = {
    programFiles: process.env.ProgramFiles,
    programFilesX86: process.env['ProgramFiles(x86)'],
    chromePath: process.env.CHROME_PATH,
  };
  delete process.env.ProgramFiles;
  delete process.env['ProgramFiles(x86)'];
  delete process.env.CHROME_PATH;
  try {
    assert.ok(findBrowser(), 'Chrome/Edge must be found from the standard install roots');
  } finally {
    if (saved.programFiles === undefined) delete process.env.ProgramFiles;
    else process.env.ProgramFiles = saved.programFiles;
    if (saved.programFilesX86 === undefined) delete process.env['ProgramFiles(x86)'];
    else process.env['ProgramFiles(x86)'] = saved.programFilesX86;
    if (saved.chromePath === undefined) delete process.env.CHROME_PATH;
    else process.env.CHROME_PATH = saved.chromePath;
  }
});

test('renders an openui block to a 720 CSS px PNG through the system browser', { timeout: 20000 }, async () => {
  assert.ok(findBrowser(), 'Chrome/Edge is required for the render test; set CHROME_PATH if it is not on a default path.');
  const html = renderOpenUiProgram('root = Card("Smoke", [Text("Hello **world**"), Badge("live")]);');
  const shot = await renderHtmlToPng(html, { timeoutMs: 5000 });
  assert.ok(shot.buffer.length > 100, 'the screenshot has bytes');
  assert.equal(shot.buffer.subarray(0, 8).equals(PNG), true, 'the screenshot is a PNG');
  assert.equal(shot.width, 720);
  assert.ok(shot.height >= 60, `the content height is captured (${shot.height})`);
});
