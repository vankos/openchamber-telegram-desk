'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { redactString } = require('./log');

const CC_GUEST_ID = 'chamber-control';
const CC_PROXY_PATH = `/api/guests/${CC_GUEST_ID}/service/request`;
const CC_STATUS_PATH = `/api/guests/${CC_GUEST_ID}/service/status`;
const DEFAULT_TIMEOUT_MS = 6_000;

class ChamberControlError extends Error {
  constructor(message, code = 'CC_UNAVAILABLE', status = 0) {
    super(redactString(message));
    this.name = 'ChamberControlError';
    this.code = code;
    this.status = status;
  }
}

const trim = (value) => String(value ?? '').trim();

const normalizeBase = (value) => {
  const raw = trim(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url.origin;
  } catch {
    return null;
  }
};

const settingsFiles = ({ env = process.env, homeDir = os.homedir() } = {}) => {
  const files = [];
  if (trim(env.OPENCHAMBER_SETTINGS_FILE)) files.push(trim(env.OPENCHAMBER_SETTINGS_FILE));
  const configHome = trim(env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
  files.push(path.join(configHome, 'openchamber', 'settings.json'));
  if (trim(env.APPDATA)) files.push(path.join(env.APPDATA, 'openchamber', 'settings.json'));
  if (trim(env.LOCALAPPDATA)) files.push(path.join(env.LOCALAPPDATA, 'openchamber', 'settings.json'));
  return [...new Set(files)];
};

const readDesktopPort = ({ env = process.env, homeDir = os.homedir(), fsImpl = fs } = {}) => {
  for (const file of settingsFiles({ env, homeDir })) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      const port = Number(parsed?.desktopLocalPort);
      if (Number.isInteger(port) && port > 0 && port < 65_536) return port;
    } catch {
      // A missing settings file is normal outside the desktop app.
    }
  }
  return null;
};

/**
 * The app API origin is not injected into a host service. Use an explicit
 * override first, then the desktop settings file the app writes itself. The
 * host callback listener is deliberately not used: it is a different server.
 */
const discoverAppBases = ({ env = process.env, homeDir = os.homedir(), fsImpl = fs } = {}) => {
  const bases = [];
  const add = (value) => {
    const base = normalizeBase(value);
    if (base && !bases.includes(base)) bases.push(base);
  };
  add(env.TELEGRAM_DESK_APP_URL);
  add(env.OPENCHAMBER_APP_URL);
  add(env.OPENCHAMBER_AGENT_TOOL_URL);
  const configuredPort = Number(env.TELEGRAM_DESK_APP_PORT || env.OPENCHAMBER_APP_PORT || 0);
  const port = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort < 65_536
    ? configuredPort
    : readDesktopPort({ env, homeDir, fsImpl });
  if (port) {
    const host = trim(env.OPENCHAMBER_HOST) || '127.0.0.1';
    add(`http://${host}:${port}`);
    add(`http://127.0.0.1:${port}`);
  }
  return bases;
};

const runtimeFiles = ({ env = process.env, homeDir = os.homedir() } = {}) => {
  const dirs = [];
  if (trim(env.CHAMBER_CONTROL_DATA_DIR)) dirs.push(trim(env.CHAMBER_CONTROL_DATA_DIR));
  const own = trim(env.OPENCHAMBER_SERVICE_DATA_DIR);
  if (own) {
    const sibling = path.join(path.dirname(own), CC_GUEST_ID);
    if (sibling !== own) dirs.push(sibling);
  }
  const configHome = trim(env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
  dirs.push(path.join(configHome, 'openchamber', 'guest-data', CC_GUEST_ID));
  if (trim(env.APPDATA)) dirs.push(path.join(env.APPDATA, 'openchamber', 'guest-data', CC_GUEST_ID));
  return [...new Set(dirs)].map((dir) => path.join(dir, 'runtime.json'));
};

const readRuntime = ({ env = process.env, homeDir = os.homedir(), fsImpl = fs, runtimeFile = null } = {}) => {
  const files = runtimeFile ? [runtimeFile] : runtimeFiles({ env, homeDir });
  for (const file of files) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      const port = Number(parsed?.port);
      const token = trim(parsed?.token);
      if (Number.isInteger(port) && port > 0 && port < 65_536 && token) {
        return { port, token, base: `http://127.0.0.1:${port}` };
      }
    } catch {
      // Missing runtime.json means that service is not running.
    }
  }
  return null;
};

const stringBody = (body) => {
  if (body === undefined || body === null) return undefined;
  const text = JSON.stringify(body);
  return Buffer.byteLength(text, 'utf8') <= 64_000 ? text : undefined;
};

const safeBody = (value) => {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return { ok: false, error: value.slice(0, 800) };
  }
};

const errorMessage = (body, fallback) => {
  const raw = body?.error;
  if (typeof raw === 'string' && raw.trim()) return raw;
  if (raw && typeof raw === 'object' && typeof raw.message === 'string') return raw.message;
  if (typeof body?.message === 'string' && body.message.trim()) return body.message;
  return fallback;
};

const targetError = (status, body) => {
  const message = errorMessage(body, `Chamber Control answered HTTP ${status}`);
  if (status === 404) return new ChamberControlError(message, 'CC_NOT_FOUND', status);
  if (status === 409) return new ChamberControlError(message, 'CC_CONFLICT', status);
  if (status === 401 || status === 403) return new ChamberControlError(message, 'CC_UNAUTHORIZED', status);
  if (status === 400) return new ChamberControlError(message, 'CC_BAD_REQUEST', status);
  if (status === 503) return new ChamberControlError(message, 'CC_NOT_READY', status);
  return new ChamberControlError(message, 'CC_REQUEST_FAILED', status);
};

const proxyError = (status, body) => {
  const code = String(body?.error ?? '');
  const message = status === 404
    ? 'Chamber Control is not installed or its service route is not available.'
    : errorMessage(body, `OpenChamber answered HTTP ${status}`);
  if (status === 404) return { fallback: true, error: new ChamberControlError(message, 'CC_UNAVAILABLE', status) };
  if (status === 401 || status === 403) {
    return { fallback: true, error: new ChamberControlError('OpenChamber did not allow the local menu request.', 'CC_UNAVAILABLE', status) };
  }
  if (code === 'NO_SERVICE' || code === 'DISABLED') {
    return { fallback: false, error: new ChamberControlError(message, 'CC_UNAVAILABLE', status) };
  }
  if (code === 'SERVICE_FAILED' || code === 'REQUEST_FAILED' || code === 'RESPONSE_TOO_LARGE') {
    return { fallback: false, error: new ChamberControlError(message, 'CC_NOT_READY', status) };
  }
  return { fallback: false, error: new ChamberControlError(message, 'CC_REQUEST_FAILED', status) };
};

const createChamberControlClient = ({
  env = process.env,
  fetchImpl = globalThis.fetch,
  logger = null,
  clock = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  homeDir = os.homedir(),
  fsImpl = fs,
  appBase = null,
  runtimeFile = null,
} = {}) => {
  const configuredBase = normalizeBase(appBase);
  const bases = configuredBase ? [configuredBase] : discoverAppBases({ env, homeDir, fsImpl });
  let lastRoute = '';
  let lastStatus = 0;
  let lastErrorCode = null;

  const record = (route, code, status) => {
    lastRoute = route;
    lastErrorCode = code;
    lastStatus = status;
  };

  const fetchJson = async (url, options) => {
    let response;
    try {
      response = await fetchImpl(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
    } catch (error) {
      // A closed port is safe to retry on the CC loopback path. A timeout or a
      // dropped connection is not: the target may have acted already.
      const offline = ['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH']
        .includes(error?.cause?.code ?? error?.code);
      const failure = new ChamberControlError('Chamber Control did not answer.', 'CC_UNAVAILABLE', 0);
      if (offline) failure.fallback = true;
      throw failure;
    }
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    return { response, body };
  };

  const viaProxy = async (base, method, route, query, body) => {
    const payload = { method, path: route };
    if (query && Object.keys(query).length) {
      payload.query = Object.fromEntries(Object.entries(query).map(([key, value]) => [key, String(value)]));
    }
    const encoded = stringBody(body);
    if (encoded !== undefined) payload.body = encoded;
    const { response, body: envelope } = await fetchJson(`${base}${CC_PROXY_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const failure = proxyError(response.status, envelope);
      throw Object.assign(failure.error, { fallback: failure.fallback });
    }
    const status = Number(envelope?.status);
    if (!Number.isInteger(status)) {
      throw new ChamberControlError('OpenChamber returned an unreadable service answer.', 'CC_BAD_RESPONSE', 0);
    }
    const target = safeBody(envelope.body);
    if (status >= 400) {
      record(route, 'TARGET_ERROR', status);
      throw targetError(status, target);
    }
    if (target && target.ok === false) {
      record(route, 'TARGET_ERROR', status);
      throw targetError(Number(target.status) || status, target);
    }
    return target;
  };

  const viaLoopback = async (runtime, method, route, query, body) => {
    const url = new URL(route, runtime.base);
    if (query) {
      for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    }
    const encoded = stringBody(body);
    const { response, body: target } = await fetchJson(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${runtime.token}`,
        Accept: 'application/json',
        ...(encoded === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(encoded === undefined ? {} : { body: encoded }),
    });
    if (!response.ok) {
      record(route, 'TARGET_ERROR', response.status);
      throw targetError(response.status, target);
    }
    if (target && target.ok === false) {
      record(route, 'TARGET_ERROR', response.status);
      throw targetError(Number(target.status) || response.status, target);
    }
    return target;
  };

  const request = async (method, route, { query = null, body = null } = {}) => {
    let proxyErrorSeen = null;
    for (const base of bases) {
      try {
        return await viaProxy(base, method, route, query, body);
      } catch (error) {
        if (error?.fallback === true) {
          proxyErrorSeen = error;
          continue;
        }
        throw error;
      }
    }
    const runtime = readRuntime({ env, homeDir, fsImpl, runtimeFile });
    if (runtime) {
      try {
        return await viaLoopback(runtime, method, route, query, body);
      } catch (error) {
        if (error instanceof ChamberControlError) throw error;
        throw new ChamberControlError('Chamber Control did not answer.', 'CC_UNAVAILABLE', 0);
      }
    }
    record(route, 'CC_UNAVAILABLE', 0);
    throw proxyErrorSeen ?? new ChamberControlError(
      'Chamber Control is not installed, enabled, or ready. Install and enable it in OpenChamber, then refresh.',
      'CC_UNAVAILABLE',
      0,
    );
  };

  const get = (route, query = null) => request('GET', route, { query });
  const post = (route, body = undefined) => request('POST', route, { body });
  const remove = (route, body = undefined) => request('DELETE', route, { body });
  const idPart = (value) => encodeURIComponent(String(value ?? ''));

  const status = async () => {
    try {
      const result = await get('/status');
      record('/status', null, 200);
      return result;
    } catch (error) {
      record('/status', error?.code ?? 'CC_UNAVAILABLE', error?.status ?? 0);
      throw error;
    }
  };

  const health = async () => {
    try {
      const result = await get('/health');
      record('/health', null, 200);
      return result;
    } catch (error) {
      record('/health', error?.code ?? 'CC_UNAVAILABLE', error?.status ?? 0);
      throw error;
    }
  };

  const probe = async () => {
    try {
      const result = await health();
      return { ok: true, version: result?.version ?? null };
    } catch (error) {
      logger?.debug?.('Chamber Control health probe failed', { code: error?.code, status: error?.status });
      return {
        ok: false,
        code: error?.code ?? 'CC_UNAVAILABLE',
        message: error?.message ?? 'Chamber Control is not available.',
      };
    }
  };

  return {
    available: bases.length > 0,
    appBases: [...bases],
    clock,
    get lastError() {
      return { route: lastRoute, code: lastErrorCode, status: lastStatus };
    },
    request,
    probe,
    status,
    health,
    inbox: async ({ all = false } = {}) => get('/api/inbox', all ? { all: '1' } : null),
    answerInbox: (id, answer) => post(`/api/inbox/${idPart(id)}/answer`, answer),
    snoozeInbox: (id, minutes = 15) => post(`/api/inbox/${idPart(id)}/snooze`, { minutes }),
    pulse: () => get('/api/pulse'),
    pulseAction: (body) => post('/api/pulse/action', body),
    resolveAlert: (id) => post(`/api/pulse/${idPart(id)}/resolve`),
    snoozeAlert: (id, minutes = 15) => post(`/api/pulse/${idPart(id)}/snooze`, { minutes }),
    tasks: () => get('/api/tasks'),
    approveTask: (id) => post(`/api/tasks/${idPart(id)}/approve`),
    cancelTask: (id) => post(`/api/tasks/${idPart(id)}/cancel`),
    retryTask: (id) => post(`/api/tasks/${idPart(id)}/retry`),
    queuePause: (reason = '') => post('/api/queue/pause', { reason }),
    queueResume: () => post('/api/queue/resume'),
    lead: () => get('/api/lead'),
    setLead: (sessionId) => post('/api/lead', { sessionId }),
    workers: () => get('/api/crew/workers'),
    crewTasks: ({ status = null, workerId = null, limit = 100 } = {}) => get('/api/crew/tasks', {
      ...(status ? { status } : {}),
      ...(workerId ? { workerId } : {}),
      limit,
    }),
    worker: (id) => get(`/api/crew/workers/${idPart(id)}`),
    pauseWorker: (id, reason = '') => post(`/api/crew/workers/${idPart(id)}/pause`, { reason }),
    resumeWorker: (id) => post(`/api/crew/workers/${idPart(id)}/resume`),
    removeWorker: (id, force = false) => remove(`/api/crew/workers/${idPart(id)}`, force ? { force: true } : undefined),
    ledger: ({ q = '', limit = 100 } = {}) => get('/api/ledger', { q, limit }),
    search: (q, limit = 10) => get('/api/search', { q, limit }),
    away: () => get('/api/away'),
    goAway: (note = '') => post('/api/away', { note }),
    comeBack: () => post('/api/away/back'),
    policy: () => get('/api/policy'),
  };
};

module.exports = {
  CC_GUEST_ID,
  CC_PROXY_PATH,
  CC_STATUS_PATH,
  ChamberControlError,
  createChamberControlClient,
  discoverAppBases,
  readDesktopPort,
  readRuntime,
  settingsFiles,
};
