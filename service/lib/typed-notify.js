'use strict';

const TYPES = {
  started: { label: '🚀 Started' },
  result: { label: '✅ Result' },
  question: { label: '❓ Question' },
};

const DEDUPE_TTL_MS = 10 * 60 * 1000;

class TypedNotifyError extends Error {
  constructor(message, code = 'NOTIFY_FAILED', status = 400) {
    super(String(message));
    this.name = 'TypedNotifyError';
    this.code = code;
    this.status = status;
  }
}

const normalizeType = (value) => {
  const type = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(TYPES, type) ? type : null;
};

const formatTypedText = (type, text) => {
  const definition = TYPES[type];
  if (!definition) throw new TypedNotifyError('type must be started, result or question', 'NOTIFY_BAD_TYPE');
  const body = typeof text === 'string' ? text.trim() : '';
  return body ? `${definition.label}\n\n${body}` : definition.label;
};

const createTypedNotifier = ({
  media,
  store = null,
  logger = null,
  clock = Date.now,
} = {}) => {
  const sent = new Map();

  const prune = () => {
    const cutoff = clock() - DEDUPE_TTL_MS;
    for (const [key, value] of sent) {
      if ((value?.at ?? 0) < cutoff) sent.delete(key);
    }
    while (sent.size > 200) sent.delete(sent.keys().next().value);
  };

  const send = async ({
    chatId,
    type,
    text,
    images,
    requestId = null,
    sessionId = null,
    sessionTitle = null,
    roots,
  }) => {
    const normalizedType = normalizeType(type);
    if (!normalizedType) throw new TypedNotifyError('type must be started, result or question', 'NOTIFY_BAD_TYPE');
    const key = typeof requestId === 'string' && requestId.trim() ? requestId.trim().slice(0, 200) : null;
    if (key) {
      const existing = typeof store?.getTypedNotify === 'function'
        ? store.getTypedNotify(key)
        : sent.get(key);
      if (existing) return { ...existing.result, duplicate: true };
    }
    const body = formatTypedText(normalizedType, text);
    const result = await media.send({
      chatId,
      text: body,
      images,
      sessionId,
      sessionTitle,
      roots,
    });
    if (key) {
      const record = { at: clock(), result: { type: normalizedType, ...result } };
      if (typeof store?.recordTypedNotify === 'function') store.recordTypedNotify(key, record.result);
      else sent.set(key, record);
      prune();
      logger?.debug?.('Typed Telegram notify recorded', { type: normalizedType, requestId: key });
    }
    return { type: normalizedType, ...result };
  };

  return { send };
};

module.exports = {
  TYPES,
  TypedNotifyError,
  createTypedNotifier,
  formatTypedText,
  normalizeType,
};
