'use strict';

const { redactString } = require('./log');

class OpenCodeError extends Error {
  constructor(message, code = 'OPENCODE_UNAVAILABLE', status = 0) {
    super(redactString(message));
    this.name = 'OpenCodeError';
    this.code = code;
    this.status = status;
  }
}

const firstNumber = (...values) => {
  for (const value of values) {
    if (Number.isFinite(value)) return value;
  }
  return 0;
};

const normalizeSession = (item) => {
  if (!item || typeof item !== 'object') return null;
  const id = item.id ?? item.sessionID ?? item.sessionId;
  if (typeof id !== 'string' || !id) return null;
  const time = item.time && typeof item.time === 'object' ? item.time : {};
  return {
    id,
    title: typeof item.title === 'string' ? item.title : (typeof item.name === 'string' ? item.name : null),
    parentId: item.parentID ?? item.parentId ?? null,
    directory: item.directory ?? item.path ?? null,
    updatedAt: firstNumber(time.updated, time.created, item.updatedAt, item.createdAt),
    archived: Boolean(time.archived ?? item.archivedAt),
  };
};

const normalizeMessage = (item) => {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.id !== 'string' || !item.id) return null;
  if (typeof item.type !== 'string' || !item.type) return null;
  return {
    id: item.id,
    type: item.type,
    text: typeof item.text === 'string' ? item.text : null,
    content: Array.isArray(item.content) ? item.content : null,
    metadata: item.metadata && typeof item.metadata === 'object' ? item.metadata : null,
    createdAt: firstNumber(item.time?.created, item.createdAt, item.time?.completed),
  };
};

const extractSessionArray = (body) => {
  if (Array.isArray(body)) return body;
  if (!body || typeof body !== 'object') return [];
  for (const key of ['data', 'sessions', 'items', 'result', 'active']) {
    if (Array.isArray(body[key])) return body[key];
  }
  return [];
};

const createOpenCodeClient = ({
  baseUrl,
  token,
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
} = {}) => {
  const base = String(baseUrl ?? '').replace(/\/+$/, '');
  const available = Boolean(base && token);

  const request = async (path, { timeout = timeoutMs } = {}) => {
    if (!available) throw new OpenCodeError('OpenCode access is not available', 'OPENCODE_UNAVAILABLE', 0);
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new OpenCodeError('OpenCode did not answer', 'OPENCODE_UNAVAILABLE', 0);
    }
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok) {
      throw new OpenCodeError(body?.message ?? `OpenCode answered HTTP ${response.status}`, 'OPENCODE_REQUEST_FAILED', response.status);
    }
    return body;
  };

  const readAllSessions = async () => {
    const body = await request('/api/session');
    return extractSessionArray(body)
      .map(normalizeSession)
      .filter(Boolean)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  };

  return {
    available,
    // Public list: active sessions only, newest first, capped as before.
    async listSessions() {
      return (await readAllSessions())
        .filter((session) => !session.archived)
        .slice(0, 100);
    },
    // Internal read for startup validation: ask the API for archived sessions
    // explicitly, so a known id can be confirmed archived even though the public
    // active list hides it. A missing record is not proof of anything.
    async findArchivedSession(sessionId) {
      if (typeof sessionId !== 'string' || !sessionId) return null;
      const body = await request('/api/session?archived=true&limit=100');
      const sessions = extractSessionArray(body)
        .map(normalizeSession)
        .filter(Boolean);
      const found = sessions.find((session) => session.id === sessionId);
      return found?.archived === true ? found : null;
    },
    async listActiveSessionIds() {
      const body = await request('/api/session/active');
      const values = extractSessionArray(body);
      return new Set(values.map((item) => (typeof item === 'string' ? item : item?.id)).filter(Boolean));
    },
    // Read newest messages for turn-origin classification. Keep this short:
    // the host waits only 10 s for a session-event handler.
    async messages(sessionId, { limit = 40, timeout = 4_000 } = {}) {
      if (typeof sessionId !== 'string' || !sessionId) return [];
      const body = await request(
        `/api/session/${encodeURIComponent(sessionId)}/message?limit=${Math.max(1, Math.min(100, Number(limit) || 40))}`,
        { timeout },
      );
      return extractSessionArray(body)
        .map(normalizeMessage)
        .filter(Boolean)
        .sort((left, right) => (right.createdAt || 0) - (left.createdAt || 0));
    },
  };
};

module.exports = {
  OpenCodeError,
  createOpenCodeClient,
  normalizeMessage,
  normalizeSession,
  extractSessionArray,
};
