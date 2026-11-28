'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  CC_PROXY_PATH,
  ChamberControlError,
  createChamberControlClient,
  discoverAppBases,
  readDesktopPort,
  readRuntime,
} = require('../service/lib/cc');

const response = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  async json() {
    return body;
  },
});

const makeRuntime = async (contents) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-cc-'));
  const file = path.join(dir, 'runtime.json');
  await fs.writeFile(file, JSON.stringify(contents), 'utf8');
  return { dir, file };
};

test('the app origin comes from an explicit override first', () => {
  const bases = discoverAppBases({
    env: {
      TELEGRAM_DESK_APP_URL: 'http://127.0.0.1:61001',
      OPENCHAMBER_APP_URL: 'http://127.0.0.1:61002/',
      OPENCHAMBER_APP_PORT: '61003',
    },
    homeDir: os.homedir(),
    fsImpl: { readFileSync() { throw new Error('no settings'); } },
  });
  assert.deepEqual(bases, [
    'http://127.0.0.1:61001',
    'http://127.0.0.1:61002',
    'http://127.0.0.1:61003',
  ]);
});

test('the desktop settings file supplies the app port when no override is set', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-settings-'));
  const file = path.join(dir, 'settings.json');
  await fs.writeFile(file, JSON.stringify({ desktopLocalPort: 57123 }), 'utf8');
  const port = readDesktopPort({
    env: { OPENCHAMBER_SETTINGS_FILE: file },
    homeDir: dir,
    fsImpl: { readFileSync: (name) => require('node:fs').readFileSync(name, 'utf8') },
  });
  assert.equal(port, 57123);
  const bases = discoverAppBases({
    env: { OPENCHAMBER_SETTINGS_FILE: file },
    homeDir: dir,
    fsImpl: { readFileSync: (name) => require('node:fs').readFileSync(name, 'utf8') },
  });
  assert.deepEqual(bases, ['http://127.0.0.1:57123']);
});

test('runtime.json discovery accepts only a valid loopback port and token', async () => {
  const good = await makeRuntime({ port: 55286, token: 'runtime-secret' });
  const runtime = readRuntime({ runtimeFile: good.file });
  assert.deepEqual(runtime, { port: 55286, token: 'runtime-secret', base: 'http://127.0.0.1:55286' });
  const bad = await makeRuntime({ port: 0, token: '' });
  assert.equal(readRuntime({ runtimeFile: bad.file }), null);
});

test('a read call goes through the app proxy with a string body and no token', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return response(200, {
      status: 200,
      body: JSON.stringify({ ok: true, tasks: [{ id: 'task_1' }], queue: { paused: false } }),
    });
  };
  const client = createChamberControlClient({
    appBase: 'http://127.0.0.1:57123',
    fetchImpl,
    env: {},
    fsImpl: { readFileSync() { throw new Error('unavailable'); } },
  });
  const result = await client.tasks();
  assert.equal(result.tasks.length, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `http://127.0.0.1:57123${CC_PROXY_PATH}`);
  const payload = JSON.parse(calls[0].options.body);
  assert.deepEqual(payload, { method: 'GET', path: '/api/tasks' });
  assert.equal(calls[0].options.headers.Authorization, undefined);
});

test('crew tasks ask for running and queued tasks with a limit', async () => {
  let payload = null;
  const fetchImpl = async (url, options) => {
    payload = JSON.parse(options.body);
    return response(200, {
      status: 200,
      body: JSON.stringify({ ok: true, tasks: [{ id: 'ctask_1', status: 'running' }] }),
    });
  };
  const client = createChamberControlClient({
    appBase: 'http://127.0.0.1:57123',
    fetchImpl,
    env: {},
  });
  const result = await client.crewTasks({ status: 'running,queued', limit: 100 });
  assert.equal(result.tasks.length, 1);
  assert.deepEqual(payload, {
    method: 'GET',
    path: '/api/crew/tasks',
    query: { status: 'running,queued', limit: '100' },
  });
});

test('a POST body is JSON text inside the proxy envelope', async () => {
  let seen = null;
  const fetchImpl = async (url, options) => {
    seen = JSON.parse(options.body);
    return response(200, { status: 200, body: '{"ok":true,"task":{"id":"task_1"}}' });
  };
  const client = createChamberControlClient({
    appBase: 'http://127.0.0.1:57123',
    fetchImpl,
    env: {},
  });
  await client.queuePause('maintenance');
  assert.equal(seen.method, 'POST');
  assert.equal(seen.path, '/api/queue/pause');
  assert.equal(typeof seen.body, 'string');
  assert.deepEqual(JSON.parse(seen.body), { reason: 'maintenance' });
});

test('falls back to the CC loopback runtime when the app proxy route is missing', async () => {
  const runtime = await makeRuntime({ port: 55286, token: 'runtime-secret-token' });
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('/api/guests/chamber-control/service/request')) {
      return response(404, { error: 'not-found' });
    }
    return response(200, { ok: true, items: [{ id: 'inbox_1' }] });
  };
  const client = createChamberControlClient({
    appBase: 'http://127.0.0.1:57123',
    runtimeFile: runtime.file,
    fetchImpl,
    env: {},
  });
  const result = await client.inbox();
  assert.equal(result.items.length, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /^http:\/\/127\.0\.0\.1:55286\/api\/inbox/);
  assert.equal(calls[1].options.headers.Authorization, 'Bearer runtime-secret-token');
});

test('a target CC error keeps its status and message but never a token', async () => {
  const client = createChamberControlClient({
    appBase: 'http://127.0.0.1:57123',
    fetchImpl: async () => response(200, {
      status: 409,
      body: JSON.stringify({ ok: false, error: 'worker has running tasks' }),
    }),
    env: {},
    fsImpl: { readFileSync() { throw new Error('unavailable'); } },
  });
  await assert.rejects(client.removeWorker('wrk_1'), (error) => {
    assert.ok(error instanceof ChamberControlError);
    assert.equal(error.code, 'CC_CONFLICT');
    assert.equal(error.status, 409);
    assert.match(error.message, /worker has running tasks/);
    assert.ok(!error.message.includes('runtime-secret-token'));
    return true;
  });
});

test('CC not ready and unavailable both fail clearly without a crash', async () => {
  const notReady = createChamberControlClient({
    appBase: 'http://127.0.0.1:57123',
    fetchImpl: async () => response(200, { status: 503, body: '{"ok":false,"error":"starting"}' }),
    env: {},
    fsImpl: { readFileSync() { throw new Error('unavailable'); } },
  });
  await assert.rejects(notReady.status(), (error) => error.code === 'CC_NOT_READY');

  const unavailable = createChamberControlClient({
    appBase: 'http://127.0.0.1:57123',
    fetchImpl: async () => response(404, { error: 'not-found' }),
    runtimeFile: path.join(os.tmpdir(), 'telegram-desk-no-such-runtime.json'),
    env: {},
    fsImpl: { readFileSync() { throw new Error('unavailable'); } },
  });
  await assert.rejects(unavailable.status(), (error) => error.code === 'CC_UNAVAILABLE');
  const probe = await unavailable.probe();
  assert.equal(probe.ok, false);
  assert.equal(probe.code, 'CC_UNAVAILABLE');
});

test('a loopback 401 error does not include the runtime token in its message or logs', async () => {
  const runtime = await makeRuntime({ port: 55286, token: 'super-secret-runtime-token' });
  const logs = [];
  const client = createChamberControlClient({
    appBase: 'http://127.0.0.1:57123',
    runtimeFile: runtime.file,
    fetchImpl: async (url) => {
      if (url.includes('/service/request')) return response(404, { error: 'not-found' });
      return response(401, { ok: false, error: 'Unauthorized' });
    },
    logger: {
      debug: (...args) => logs.push(args),
      info: (...args) => logs.push(args),
      warn: (...args) => logs.push(args),
      error: (...args) => logs.push(args),
    },
    env: {},
  });
  await assert.rejects(client.inbox(), (error) => {
    assert.ok(!error.message.includes('super-secret-runtime-token'));
    return true;
  });
  assert.ok(!JSON.stringify(logs).includes('super-secret-runtime-token'));
});
