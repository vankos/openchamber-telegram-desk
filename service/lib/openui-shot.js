'use strict';

// Headless Chrome/Edge screenshotter for openui-lang blocks.
//
// It uses the system browser over CDP, so Telegram Desk stays dependency-free:
// no bundled Chromium and no Playwright. The service runs on Node 24/Electron,
// where the global WebSocket is available. If no browser or CDP is available,
// the caller drops the block and sends the text instead.

const { spawn } = require('node:child_process');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const BROWSER_CANDIDATES = () => {
  const env = process.env;
  if (env.CHROME_PATH) return [env.CHROME_PATH];
  if (process.platform === 'win32') {
    // OpenChamber starts guest services with a sanitized environment that does
    // not include ProgramFiles/ProgramFiles(x86); fall back to the standard
    // install roots so Chrome/Edge is still found.
    const drive = env.SystemDrive || 'C:';
    const programFiles = env.ProgramFiles || `${drive}\\Program Files`;
    const programFilesX86 = env['ProgramFiles(x86)'] || `${drive}\\Program Files (x86)`;
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return [
      path.join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(localAppData, 'Chromium', 'Application', 'chrome.exe'),
    ];
  }
  if (process.platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    ];
  }
  return ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
};

const findBrowser = () => {
  const candidates = BROWSER_CANDIDATES();
  for (const candidate of candidates) {
    try {
      const stat = require('node:fs').statSync(candidate);
      if (stat.isFile()) return candidate;
    } catch { /* not installed */ }
  }
  return null;
};

class CdpError extends Error {
  constructor(message) {
    super(String(message));
    this.name = 'CdpError';
    this.code = 'OPENUI_CDP';
  }
}

class CdpClient {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    this.handlers = new Map();
    socket.addEventListener('message', (event) => {
      let message = null;
      try { message = JSON.parse(String(event.data)); } catch { return; }
      if (message.id) {
        const entry = this.pending.get(message.id);
        if (!entry) return;
        this.pending.delete(message.id);
        if (message.error) entry.reject(new CdpError(message.error.message || 'CDP error'));
        else entry.resolve(message.result ?? {});
        return;
      }
      const list = this.handlers.get(message.method);
      if (list) for (const handler of list) handler(message.params ?? {});
    });
    socket.addEventListener('close', () => {
      for (const entry of this.pending.values()) entry.reject(new CdpError('CDP connection closed'));
      this.pending.clear();
    });
  }

  send(method, params = {}) {
    if (this.socket.readyState !== 1) return Promise.reject(new CdpError('CDP is not connected'));
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try { this.socket.send(JSON.stringify({ id, method, params })); } catch (error) {
        this.pending.delete(id);
        reject(new CdpError(error?.message || 'CDP send failed'));
      }
    });
  }

  on(method, handler) {
    const list = this.handlers.get(method) || [];
    list.push(handler);
    this.handlers.set(method, list);
  }

  close() {
    try { this.socket.close(); } catch { /* ignore */ }
  }
}

const openSocket = (url, timeoutMs) => new Promise((resolve, reject) => {
  if (typeof WebSocket !== 'function') {
    reject(new CdpError('This Node build has no global WebSocket; openui screenshots need Node 22+'));
    return;
  }
  const socket = new WebSocket(url);
  const timer = setTimeout(() => {
    try { socket.close(); } catch { /* ignore */ }
    reject(new CdpError('CDP websocket timed out'));
  }, timeoutMs);
  socket.addEventListener('open', () => { clearTimeout(timer); resolve(socket); }, { once: true });
  socket.addEventListener('error', () => { clearTimeout(timer); reject(new CdpError('CDP websocket failed')); }, { once: true });
});

const evaluate = async (client, expression) => {
  const result = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (result.exceptionDetails) throw new CdpError(result.exceptionDetails.text || 'Page evaluation failed');
  return result.result?.value;
};

const screenshotHtml = async (html, { width = 720, timeoutMs = 2_000 } = {}) => {
  const browser = findBrowser();
  if (!browser) throw new CdpError('Chrome/Edge was not found for openui screenshots');
  const profileDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'td-openui-'));
  const pageFile = path.join(profileDir, 'block.html');
  await fsp.writeFile(pageFile, html, 'utf8');
  const child = spawn(browser, [
    '--headless=new',
    '--disable-gpu',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-background-networking',
    '--force-device-scale-factor=2',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    'about:blank',
  ], { stdio: 'ignore', windowsHide: true });
  let spawnError = null;
  child.on('error', (error) => {
    spawnError = error;
    try { child.kill(); } catch { /* ignore */ }
  });
  // A hung page must never hold Chrome alive: killing the process rejects any
  // pending CDP call and lets the caller keep the text-only message.
  const killTimer = setTimeout(() => {
    try { child.kill(); } catch { /* ignore */ }
  }, Math.max(200, Number(timeoutMs) || 2_000));
  let socket = null;
  try {
    const activePortFile = path.join(profileDir, 'DevToolsActivePort');
    let port = null;
    const portDeadline = Date.now() + Math.max(400, Math.floor(timeoutMs * 0.5));
    while (!port && Date.now() < portDeadline) {
      if (spawnError) throw new CdpError(`Chrome could not start: ${spawnError.message || spawnError}`);
      await wait(30);
      try {
        const raw = await fsp.readFile(activePortFile, 'utf8');
        port = Number(String(raw).split(/\r?\n/)[0]);
      } catch { /* starting */ }
    }
    if (!port) {
      if (spawnError) throw new CdpError(`Chrome could not start: ${spawnError.message || spawnError}`);
      throw new CdpError('Chrome did not expose a DevTools port');
    }
    let target = null;
    const targetDeadline = Date.now() + Math.max(300, Math.floor(timeoutMs * 0.25));
    while (!target && Date.now() < targetDeadline) {
      await wait(30);
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        target = list.find((entry) => entry.type === 'page') || null;
      } catch { /* starting */ }
    }
    if (!target?.webSocketDebuggerUrl) throw new CdpError('Chrome did not expose a page target');
    socket = await openSocket(target.webSocketDebuggerUrl, Math.max(400, Math.floor(timeoutMs * 0.5)));
    const client = new CdpClient(socket);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 2,
      mobile: false,
      screenWidth: width,
      screenHeight: 900,
    });
    await client.send('Page.navigate', { url: pathToFileURL(pageFile).href });
    const ready = await evaluate(client, `(async () => {
      if (document.readyState !== 'complete') await new Promise((resolve) => window.addEventListener('load', resolve, { once: true }));
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return true;
    })()`);
    if (!ready) throw new CdpError('The openui page did not become ready');
    const size = await evaluate(client, `(() => {
      const root = document.getElementById('openui');
      const rect = root ? root.getBoundingClientRect() : null;
      return {
        width: Math.max(${width}, Math.ceil(document.documentElement.scrollWidth || 0), rect ? Math.ceil(rect.width + 32) : ${width}),
        height: Math.max(1, rect ? Math.ceil(rect.height + 33) : Math.ceil(document.documentElement.scrollHeight || 1)),
      };
    })()`);
    const captureWidth = Math.max(width, Number(size?.width) || width);
    const captureHeight = Math.max(1, Number(size?.height) || 1);
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: captureWidth,
      height: captureHeight,
      deviceScaleFactor: 2,
      mobile: false,
      screenWidth: captureWidth,
      screenHeight: captureHeight,
    });
    const shot = await client.send('Page.captureScreenshot', {
      format: 'png',
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: captureWidth, height: captureHeight, scale: 1 },
    });
    if (!shot?.data) throw new CdpError('Chrome returned no screenshot data');
    return { buffer: Buffer.from(shot.data, 'base64'), width: captureWidth, height: captureHeight };
  } finally {
    clearTimeout(killTimer);
    if (socket) {
      try { socket.close(); } catch { /* ignore */ }
    }
    try { child.kill(); } catch { /* ignore */ }
    await fsp.rm(profileDir, { recursive: true, force: true }).catch(() => {});
  }
};

const withTimeout = (promise, timeoutMs, onTimeout) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => {
    try { onTimeout?.(); } catch { /* ignore */ }
    reject(new CdpError(`openui screenshot timed out after ${timeoutMs} ms`));
  }, timeoutMs);
  promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
});

const renderHtmlToPng = (html, options = {}) => withTimeout(
  screenshotHtml(html, options),
  Math.max(200, Number(options.timeoutMs) || 2_000),
);

module.exports = {
  CdpClient,
  CdpError,
  findBrowser,
  renderHtmlToPng,
  screenshotHtml,
};
