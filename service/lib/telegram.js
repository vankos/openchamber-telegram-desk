'use strict';

const fsp = require('node:fs/promises');

const { redactString } = require('./log');

class TelegramError extends Error {
  constructor(message, {
    method = '',
    code = 0,
    description = '',
    transient = false,
    retryAfter = null,
  } = {}) {
    super(redactString(message));
    this.name = 'TelegramError';
    this.method = method;
    this.code = code;
    this.description = redactString(description || message);
    this.transient = transient;
    this.retryAfter = retryAfter;
  }
}

const DEFAULT_ALLOWED_UPDATES = ['message', 'callback_query', 'message_reaction'];

const createTelegramClient = ({
  token = null,
  apiBase = process.env.TELEGRAM_DESK_API_BASE || 'https://api.telegram.org',
  fetchImpl = globalThis.fetch,
  clock = Date.now,
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  retryAttempts = 3,
  retryBaseDelayMs = 1_000,
  retryMaxDelayMs = 60_000,
} = {}) => {
  let botToken = token;
  const base = String(apiBase).replace(/\/+$/, '');

  const setToken = (next) => {
    botToken = next || null;
  };

  // Only errors explicitly marked transient (network, timeout, 429, 5xx) are
  // retried. A 429 wait comes from Telegram's retry_after; the rest backs off
  // exponentially. The cap keeps a voice note handler from stalling for minutes.
  const retryDelayMs = (error, attempt) => {
    const retryAfter = Number(error?.retryAfter);
    if (Number.isFinite(retryAfter) && retryAfter > 0) {
      return Math.min(retryMaxDelayMs, Math.round(retryAfter * 1000));
    }
    return Math.min(retryMaxDelayMs, retryBaseDelayMs * 2 ** Math.max(0, attempt - 1));
  };

  const withTransientRetry = async (operation) => {
    const attempts = Math.max(1, Math.floor(Number(retryAttempts) || 1));
    let attempt = 0;
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        attempt += 1;
        if (error?.transient !== true || attempt >= attempts) throw error;
        await sleepImpl(retryDelayMs(error, attempt));
      }
    }
  };

  const call = async (method, params = {}, { timeoutMs, signal } = {}) => {
    if (!botToken) throw new TelegramError('Bot token is not configured', { method, code: 'NO_TOKEN', transient: false });
    const wait = timeoutMs ?? (method === 'getUpdates' ? 45_000 : 20_000);
    const payload = {};
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) payload[key] = value;
    }
    const timeout = AbortSignal.timeout(wait);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response;
    try {
      response = await fetchImpl(`${base}/bot${botToken}/${method}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(payload),
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) throw new TelegramError(`${method}: aborted`, { method, transient: true });
      throw new TelegramError(`${method}: network error`, { method, transient: true });
    }
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (body && body.ok === true) return body.result;
    const code = Number(body?.error_code ?? response.status ?? 0);
    const description = String(body?.description ?? `HTTP ${response.status}`);
    const retryAfter = Number(body?.parameters?.retry_after ?? 0) || null;
    const transient = code === 429 || code >= 500 || response.status === 429 || response.status >= 500;
    throw new TelegramError(`${method}: ${description}`, {
      method,
      code,
      description,
      transient,
      retryAfter,
    });
  };

  const shouldFallbackToPlain = (error) => (
    error instanceof TelegramError
    && error.code === 400
    && /parse|entit|tag/i.test(error.description)
  );

  // Photo and album uploads are multipart; the JSON `call` path cannot carry a
  // file. The response errors keep the same shape, so the outbox retry and 429
  // handling is unchanged.
  const postForm = async (method, form, { timeoutMs = 30_000 } = {}) => {
    if (!botToken) throw new TelegramError('Bot token is not configured', { method, code: 'NO_TOKEN', transient: false });
    let response;
    try {
      response = await fetchImpl(`${base}/bot${botToken}/${method}`, {
        method: 'POST',
        headers: { Accept: 'application/json' },
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new TelegramError(`${method}: network error`, { method, transient: true });
    }
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (body && body.ok === true) return body.result;
    const code = Number(body?.error_code ?? response.status ?? 0);
    const description = String(body?.description ?? `HTTP ${response.status}`);
    const retryAfter = Number(body?.parameters?.retry_after ?? 0) || null;
    const transient = code === 429 || code >= 500 || response.status === 429 || response.status >= 500;
    throw new TelegramError(`${method}: ${description}`, { method, code, description, transient, retryAfter });
  };

  const photoForm = async ({ chatId, photo, caption, captionPlain, replyToMessageId, disableNotification, plainCaption }) => {
    const form = new FormData();
    form.set('chat_id', String(chatId));
    if (photo.kind === 'url') {
      form.set('photo', photo.url);
    } else {
      const data = photo.buffer ?? await fsp.readFile(photo.path);
      form.set('photo', new Blob([data], { type: photo.mime || 'application/octet-stream' }), photo.name || 'photo.jpg');
    }
    const text = plainCaption ? captionPlain : caption;
    if (text) {
      form.set('caption', text);
      if (!plainCaption) form.set('parse_mode', 'HTML');
    }
    if (disableNotification) form.set('disable_notification', 'true');
    if (replyToMessageId) {
      form.set('reply_parameters', JSON.stringify({ message_id: replyToMessageId, allow_sending_without_reply: true }));
    }
    return form;
  };

  const mediaGroupForm = async ({ chatId, photos, caption, captionPlain, replyToMessageId, disableNotification, plainCaption }) => {
    const form = new FormData();
    form.set('chat_id', String(chatId));
    const media = [];
    for (let index = 0; index < photos.length; index += 1) {
      const photo = photos[index];
      const item = {
        type: photo.asDocument ? 'document' : 'photo',
        media: photo.kind === 'url' ? photo.url : `attach://photo_${index}`,
      };
      if (index === 0 && (plainCaption ? captionPlain : caption)) {
        item.caption = plainCaption ? captionPlain : caption;
        if (!plainCaption) item.parse_mode = 'HTML';
      }
      media.push(item);
      if (photo.kind !== 'url') {
        const data = photo.buffer ?? await fsp.readFile(photo.path);
        form.set(`photo_${index}`, new Blob([data], { type: photo.mime || 'application/octet-stream' }), photo.name || `photo_${index}.jpg`);
      }
    }
    form.set('media', JSON.stringify(media));
    if (disableNotification) form.set('disable_notification', 'true');
    if (replyToMessageId) {
      form.set('reply_parameters', JSON.stringify({ message_id: replyToMessageId, allow_sending_without_reply: true }));
    }
    return form;
  };

  const documentForm = async ({ chatId, document, caption, captionPlain, replyToMessageId, disableNotification, plainCaption }) => {
    const form = new FormData();
    form.set('chat_id', String(chatId));
    if (document.kind === 'url') {
      form.set('document', document.url);
    } else {
      const data = document.buffer ?? await fsp.readFile(document.path);
      form.set('document', new Blob([data], { type: document.mime || 'application/octet-stream' }), document.name || 'document');
    }
    const text = plainCaption ? captionPlain : caption;
    if (text) {
      form.set('caption', text);
      if (!plainCaption) form.set('parse_mode', 'HTML');
    }
    if (disableNotification) form.set('disable_notification', 'true');
    if (replyToMessageId) {
      form.set('reply_parameters', JSON.stringify({ message_id: replyToMessageId, allow_sending_without_reply: true }));
    }
    return form;
  };

  return {
    setToken,
    get token() {
      return botToken;
    },
    call,
    async getMe() {
      return call('getMe');
    },
    async getUpdates({ offset = 0, timeout = 30, allowedUpdates = DEFAULT_ALLOWED_UPDATES, signal = null } = {}) {
      const result = await call('getUpdates', {
        offset: Number.isFinite(offset) ? offset : 0,
        timeout,
        allowed_updates: allowedUpdates,
        limit: 100,
      }, { timeoutMs: (timeout + 15) * 1000, signal });
      return Array.isArray(result) ? result : [];
    },
    async sendMessage({
      chatId,
      text,
      plain = null,
      keyboard = null,
      replyToMessageId = null,
      disableNotification = false,
      timeoutMs = undefined,
    }) {
      const payload = {
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(disableNotification ? { disable_notification: true } : {}),
        ...(replyToMessageId ? { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } } : {}),
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      };
      try {
        return await call('sendMessage', payload, { timeoutMs });
      } catch (error) {
        if (!plain || !shouldFallbackToPlain(error)) throw error;
        const fallback = { ...payload, text: plain };
        delete fallback.parse_mode;
        return call('sendMessage', fallback, { timeoutMs });
      }
    },
    async sendPhoto({
      chatId,
      photo,
      caption = null,
      captionPlain = null,
      replyToMessageId = null,
      disableNotification = false,
    }) {
      const build = (plainCaption) => photoForm({
        chatId,
        photo,
        caption,
        captionPlain,
        replyToMessageId,
        disableNotification,
        plainCaption,
      });
      try {
        return await postForm('sendPhoto', await build(false));
      } catch (error) {
        if (!captionPlain || !shouldFallbackToPlain(error)) throw error;
        return postForm('sendPhoto', await build(true));
      }
    },
    async sendDocument({
      chatId,
      document,
      caption = null,
      captionPlain = null,
      replyToMessageId = null,
      disableNotification = false,
    }) {
      const build = (plainCaption) => documentForm({
        chatId,
        document,
        caption,
        captionPlain,
        replyToMessageId,
        disableNotification,
        plainCaption,
      });
      try {
        return await postForm('sendDocument', await build(false), { timeoutMs: 120_000 });
      } catch (error) {
        if (!captionPlain || !shouldFallbackToPlain(error)) throw error;
        return postForm('sendDocument', await build(true), { timeoutMs: 120_000 });
      }
    },
    async sendMediaGroup({
      chatId,
      photos = [],
      caption = null,
      captionPlain = null,
      replyToMessageId = null,
      disableNotification = false,
    }) {
      const build = (plainCaption) => mediaGroupForm({
        chatId,
        photos,
        caption,
        captionPlain,
        replyToMessageId,
        disableNotification,
        plainCaption,
      });
      try {
        return await postForm('sendMediaGroup', await build(false), { timeoutMs: 120_000 });
      } catch (error) {
        if (!captionPlain || !shouldFallbackToPlain(error)) throw error;
        return postForm('sendMediaGroup', await build(true), { timeoutMs: 120_000 });
      }
    },
    async sendRichMessage({
      chatId,
      rich,
      keyboard = null,
      replyToMessageId = null,
      disableNotification = false,
    }) {
      const payload = {
        chat_id: chatId,
        rich_message: rich,
        ...(disableNotification ? { disable_notification: true } : {}),
        ...(replyToMessageId ? { reply_parameters: { message_id: replyToMessageId, allow_sending_without_reply: true } } : {}),
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : {}),
      };
      return call('sendRichMessage', payload);
    },
    async editMessageText({
      chatId,
      messageId,
      text,
      plain = null,
      keyboard = null,
      timeoutMs = undefined,
    }) {
      const payload = {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...(keyboard ? { reply_markup: { inline_keyboard: keyboard } } : { reply_markup: { inline_keyboard: [] } }),
      };
      try {
        return await call('editMessageText', payload, { timeoutMs });
      } catch (error) {
        if (shouldFallbackToPlain(error) && plain) {
          const fallback = { ...payload, text: plain };
          delete fallback.parse_mode;
          try {
            return await call('editMessageText', fallback, { timeoutMs });
          } catch (fallbackError) {
            if (fallbackError instanceof TelegramError && /not modified/i.test(fallbackError.description)) return null;
            throw fallbackError;
          }
        }
        if (error instanceof TelegramError && /not modified/i.test(error.description)) return null;
        throw error;
      }
    },
    async editMessageReplyMarkup({ chatId, messageId, keyboard = [] }) {
      try {
        return await call('editMessageReplyMarkup', {
          chat_id: chatId,
          message_id: messageId,
          reply_markup: { inline_keyboard: keyboard },
        });
      } catch (error) {
        if (error instanceof TelegramError && /not modified/i.test(error.description)) return null;
        throw error;
      }
    },
    async answerCallbackQuery({ callbackQueryId, text = '', showAlert = false }) {
      return call('answerCallbackQuery', {
        callback_query_id: callbackQueryId,
        ...(text ? { text: String(text).slice(0, 200) } : {}),
        ...(showAlert ? { show_alert: true } : {}),
      }, { timeoutMs: 10_000 });
    },
    async getFile(fileId) {
      return withTransientRetry(() => call('getFile', { file_id: String(fileId ?? '') }));
    },
    /**
     * Download a file Telegram already described with getFile. The bot token is
     * part of the URL; it must never reach an error message or a log. A
     * transient failure is retried with backoff, 429 waits for Retry-After, and
     * 4xx/BAD_PATH/TOO_LARGE are final.
     */
    async downloadFile(filePath, { maxBytes = 20 * 1024 * 1024 } = {}) {
      if (!botToken) throw new TelegramError('Bot token is not configured', { method: 'downloadFile', code: 'NO_TOKEN' });
      const clean = String(filePath ?? '').trim().replace(/^\/+/, '');
      if (!clean || clean.includes('..') || clean.includes('\\') || clean.includes('\0')) {
        throw new TelegramError('Telegram returned an invalid file path', { method: 'downloadFile', code: 'BAD_PATH' });
      }
      return withTransientRetry(async () => {
        let response;
        try {
          response = await fetchImpl(`${base}/file/bot${botToken}/${clean}`, {
            method: 'GET',
            signal: AbortSignal.timeout(30_000),
          });
        } catch {
          // A network failure is transient; the URL with the token is not repeated.
          throw new TelegramError('downloadFile: network error', { method: 'downloadFile', transient: true });
        }
        if (!response.ok) {
          const retryAfter = Number(response.headers.get('retry-after')) || null;
          throw new TelegramError(`downloadFile: HTTP ${response.status}`, {
            method: 'downloadFile',
            code: response.status,
            transient: response.status === 429 || response.status >= 500,
            retryAfter,
          });
        }
        const declared = Number(response.headers.get('content-length'));
        if (Number.isFinite(declared) && declared > maxBytes) {
          throw new TelegramError('downloadFile: file is too large', { method: 'downloadFile', code: 'TOO_LARGE' });
        }
        let buffer;
        try {
          buffer = Buffer.from(await response.arrayBuffer());
        } catch {
          throw new TelegramError('downloadFile: could not read the file', { method: 'downloadFile', transient: true });
        }
        if (buffer.length > maxBytes) {
          throw new TelegramError('downloadFile: file is too large', { method: 'downloadFile', code: 'TOO_LARGE' });
        }
        return buffer;
      });
    },
    async sendChatAction({ chatId, action = 'typing' }) {
      return call('sendChatAction', { chat_id: chatId, action }, { timeoutMs: 10_000 });
    },
    async setMyCommands(commands) {
      return call('setMyCommands', { commands }, { timeoutMs: 10_000 });
    },
    clock,
  };
};

module.exports = {
  TelegramError,
  createTelegramClient,
  DEFAULT_ALLOWED_UPDATES,
};
