'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const { escapeHtml } = require('./format');
const { redactString, safeError } = require('./log');
const { CAPTION_LIMIT } = require('./reply-media');

const MAX_IMAGES = 10;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const TEXT_LIMIT = 4096;

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const EXTENSION_MIME = {
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.gif': 'image/gif',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.txt': 'text/plain',
  '.webp': 'image/webp',
  '.zip': 'application/zip',
};

class MediaError extends Error {
  constructor(message, {
    code = 'MEDIA_FAILED',
    status = 400,
    images = null,
    sent = null,
    partial = false,
    cause = null,
  } = {}) {
    super(redactString(message));
    this.name = 'MediaError';
    this.code = code;
    this.status = status;
    this.images = images;
    this.sent = sent;
    this.partial = partial;
    if (cause) this.cause = cause;
  }
}

const isInside = (file, root) => {
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative)) return false;
  // Only the parent directory itself is outside; a child named "..proof" is
  // still inside the root. Symlinks and junctions are resolved before this
  // check by realpath.
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
};

const mimeForExtension = (file) => EXTENSION_MIME[path.extname(file).toLowerCase()] ?? null;

const sniff = (head, file) => {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    return { mime: 'image/jpeg', photo: true };
  }
  if (head.length >= 8 && head.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return { mime: 'image/png', photo: true };
  }
  if (head.length >= 6) {
    const ascii = head.toString('ascii', 0, 6);
    if (ascii === 'GIF87a' || ascii === 'GIF89a') return { mime: 'image/gif', photo: false };
  }
  if (head.length >= 12 && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP') {
    return { mime: 'image/webp', photo: false };
  }
  if (head.length >= 4 && head.toString('ascii', 0, 4) === '%PDF') {
    return { mime: 'application/pdf', photo: false };
  }
  if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) {
    return { mime: 'image/bmp', photo: false };
  }
  if (head.length >= 4) {
    const tiff = head.subarray(0, 4).toString('hex');
    if (tiff === '49492a00' || tiff === '4d4d002a') return { mime: 'image/tiff', photo: false };
  }
  if (head.length >= 12 && head.toString('ascii', 4, 8) === 'ftyp') {
    const brand = head.toString('ascii', 8, 12);
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) {
      return { mime: 'image/heic', photo: false };
    }
  }
  const text = head.toString('utf8', 0, Math.min(head.length, 64)).trimStart().toLowerCase();
  if (text.startsWith('<svg') || text.startsWith('<?xml') && text.includes('<svg')) {
    return { mime: 'image/svg+xml', photo: false };
  }
  return { mime: mimeForExtension(file) || 'application/octet-stream', photo: false };
};

const inspectImage = async (rawPath, roots) => {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return { ok: false, path: null, code: 'MEDIA_BAD_PATH', error: 'Each image must be a local file path.' };
  }
  const value = rawPath.trim();
  if (value.includes('\0')) {
    return { ok: false, path: value, code: 'MEDIA_BAD_PATH', error: 'The path contains a null character.' };
  }
  if (!path.isAbsolute(value)) {
    return { ok: false, path: value, code: 'MEDIA_NOT_ABSOLUTE', error: 'Use an absolute path.' };
  }
  let file;
  try {
    file = await fs.realpath(value);
  } catch {
    return { ok: false, path: value, code: 'MEDIA_NOT_FOUND', error: 'File not found.' };
  }
  if (!roots.some((root) => file === root || isInside(file, root))) {
    return {
      ok: false,
      path: value,
      code: 'MEDIA_OUTSIDE_ROOTS',
      error: 'The file is outside the folders a lead may send from.',
    };
  }
  let stat;
  try {
    stat = await fs.stat(file);
  } catch {
    return { ok: false, path: value, code: 'MEDIA_NOT_FOUND', error: 'File not found.' };
  }
  if (!stat.isFile()) {
    return { ok: false, path: value, code: 'MEDIA_NOT_FILE', error: 'Not a regular file.' };
  }
  if (stat.size <= 0) {
    return { ok: false, path: value, code: 'MEDIA_EMPTY', error: 'The file is empty.' };
  }
  if (stat.size > MAX_DOCUMENT_BYTES) {
    return {
      ok: false,
      path: value,
      code: 'MEDIA_TOO_LARGE',
      error: `The file is larger than ${MAX_DOCUMENT_BYTES / (1024 * 1024)} MB.`,
    };
  }
  let head;
  try {
    const handle = await fs.open(file, 'r');
    try {
      head = Buffer.alloc(64);
      const { bytesRead } = await handle.read(head, 0, head.length, 0);
      head = head.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  } catch {
    return { ok: false, path: value, code: 'MEDIA_READ_FAILED', error: 'The file could not be read.' };
  }
  const kind = sniff(head, file);
  return {
    ok: true,
    item: {
      path: file,
      name: path.basename(file),
      mime: kind.mime,
      kind: kind.photo && stat.size <= MAX_PHOTO_BYTES ? 'photo' : 'document',
      bytes: stat.size,
      stat: {
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
        ino: stat.ino,
        dev: stat.dev,
      },
    },
  };
};

const sameFileStat = (before, after) => Boolean(
  before
  && after?.isFile?.()
  && before.size === after.size
  && before.mtimeMs === after.mtimeMs
  && before.ctimeMs === after.ctimeMs
  && before.ino === after.ino
  && before.dev === after.dev,
);

const mediaFileChangedError = () => new MediaError(
  'An image changed after it was validated; nothing was sent.',
  { code: 'MEDIA_FILE_CHANGED', status: 409 },
);

/**
 * Re-check the file immediately before the upload. The accepted bytes are the
 * snapshot taken at validation, so a rename or in-place edit between validation
 * and sending can never upload stale bytes with a 200.
 */
const assertUnchanged = async (items = []) => {
  for (const item of items) {
    let buffer;
    let after;
    try {
      buffer = await fs.readFile(item.path);
      after = await fs.stat(item.path);
    } catch {
      throw mediaFileChangedError();
    }
    const digest = crypto.createHash('sha256').update(buffer).digest('hex');
    if (!sameFileStat(item.stat, after) || digest !== item.hash) throw mediaFileChangedError();
  }
};

const normalizeText = (value, field, limit) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new MediaError(`${field} must be a string.`, { code: 'MEDIA_BAD_REQUEST', status: 400 });
  }
  const text = value.trim();
  if (!text) return null;
  if (text.length > limit) {
    throw new MediaError(`${field} is longer than ${limit} characters.`, {
      code: 'MEDIA_BAD_REQUEST',
      status: 400,
    });
  }
  return text;
};

const prepareRequest = async ({ images, caption, text, roots }) => {
  if (images !== undefined && !Array.isArray(images)) {
    throw new MediaError('images must be an array of absolute file paths.', {
      code: 'MEDIA_BAD_REQUEST',
      status: 400,
    });
  }
  const list = images ?? [];
  if (list.length > MAX_IMAGES) {
    throw new MediaError(`At most ${MAX_IMAGES} images can be sent in one request.`, {
      code: 'MEDIA_TOO_MANY',
      status: 400,
    });
  }
  const normalizedCaption = normalizeText(caption, 'caption', CAPTION_LIMIT);
  const normalizedText = normalizeText(text, 'text', TEXT_LIMIT);
  if (!list.length && !normalizedText) {
    throw new MediaError('Send at least one image or a text message.', {
      code: 'MEDIA_EMPTY_REQUEST',
      status: 400,
    });
  }
  if (normalizedCaption && !list.length) {
    throw new MediaError('caption needs at least one image.', {
      code: 'MEDIA_BAD_REQUEST',
      status: 400,
    });
  }
  if (!Array.isArray(roots) || !roots.length) {
    throw new MediaError('No allowed image folder is known for the lead.', {
      code: 'MEDIA_NO_ROOTS',
      status: 400,
    });
  }

  const items = [];
  const failures = [];
  let totalBytes = 0;
  for (const rawPath of list) {
    const inspected = await inspectImage(rawPath, roots);
    if (!inspected.ok) {
      failures.push({ path: inspected.path, code: inspected.code, error: inspected.error });
      continue;
    }
    totalBytes += inspected.item.bytes;
    items.push(inspected.item);
  }
  if (failures.length) {
    const tooLarge = failures.some((failure) => failure.code === 'MEDIA_TOO_LARGE');
    throw new MediaError(
      failures.length === 1
        ? `Image not sent: ${failures[0].error}`
        : `${failures.length} images could not be sent.`,
      { code: failures[0].code, status: tooLarge ? 413 : 400, images: failures },
    );
  }
  if (totalBytes > MAX_TOTAL_BYTES) {
    throw new MediaError(`The images total more than ${MAX_TOTAL_BYTES / (1024 * 1024)} MB.`, {
      code: 'MEDIA_TOTAL_TOO_LARGE',
      status: 413,
    });
  }
  // Snapshot the accepted bytes once the total cap is known. A read followed
  // by a stat must still match the validation stat; otherwise the caller gets
  // a 409 instead of sending a mix of old and new files.
  for (const item of items) {
    let buffer;
    let after;
    try {
      buffer = await fs.readFile(item.path);
      after = await fs.stat(item.path);
    } catch {
      throw mediaFileChangedError();
    }
    if (!sameFileStat(item.stat, after) || buffer.length !== item.stat.size) {
      throw mediaFileChangedError();
    }
    item.buffer = buffer;
    item.hash = crypto.createHash('sha256').update(buffer).digest('hex');
  }
  return {
    images: items,
    caption: normalizedCaption,
    text: normalizedText,
    totalBytes,
  };
};

const wrappedTelegramError = (error) => {
  const detail = safeError(error);
  const noToken = error?.code === 'NO_TOKEN';
  const message = noToken
    ? 'The bot token is not configured.'
    : `Telegram refused the images: ${detail.description ?? detail.message ?? 'send failed'}`;
  const wrapped = new MediaError(message, {
    code: noToken ? 'NO_TOKEN' : 'MEDIA_TELEGRAM_FAILED',
    status: noToken ? 503 : 502,
    cause: error,
  });
  const status = Number(error?.status ?? (Number.isInteger(error?.code) ? error.code : 0)) || null;
  wrapped.telegram = {
    code: error?.code ?? null,
    status,
    transient: error?.transient === true,
    retryAfter: error?.retryAfter ?? null,
  };
  return wrapped;
};

const filesystemSendError = (error) => {
  if (typeof error?.code !== 'string') return null;
  if (!['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR'].includes(error.code)) return null;
  return new MediaError(
    'An image changed after it was validated; nothing was sent.',
    { code: 'MEDIA_FILE_CHANGED', status: 409, cause: error },
  );
};

const createMediaSender = ({
  telegram,
  store,
  logger = null,
  clock = Date.now,
  beforeSend = null,
} = {}) => {
  const record = (chatId, message, { sessionId, sessionTitle }) => {
    const messageId = message?.message_id;
    if (!sessionId || !Number.isSafeInteger(messageId) || typeof store?.recordMessage !== 'function') return null;
    store.recordMessage(chatId, messageId, { sessionId, sessionTitle, kind: 'media' });
    return messageId;
  };

  const send = async ({
    chatId,
    images,
    caption,
    text,
    sessionId = null,
    sessionTitle = null,
    roots,
  }) => {
    if (!Number.isSafeInteger(chatId) || chatId === 0) {
      throw new MediaError('No paired Telegram chat is available.', { code: 'MEDIA_NO_CHAT', status: 409 });
    }
    if (
      typeof telegram?.sendMessage !== 'function'
      || typeof telegram?.sendPhoto !== 'function'
      || typeof telegram?.sendMediaGroup !== 'function'
      || typeof telegram?.sendDocument !== 'function'
    ) {
      throw new MediaError('Media sending is not configured in this Telegram Desk build.', {
        code: 'MEDIA_UNAVAILABLE',
        status: 503,
      });
    }

    const plan = await prepareRequest({ images, caption, text, roots });
    // Integration tests inject a file change here to prove the send path
    // returns 409; production leaves this null.
    if (typeof beforeSend === 'function') await beforeSend(plan);
    await assertUnchanged(plan.images);
    const captionHtml = plan.caption ? escapeHtml(plan.caption) : null;
    const media = plan.images.map((item) => ({
      kind: 'path',
      path: item.path,
      name: item.name,
      mime: item.mime,
      buffer: item.buffer,
      asDocument: item.kind === 'document',
    }));

    let messages;
    try {
      if (!media.length) {
        messages = [];
      } else if (media.length === 1) {
        const item = media[0];
        const message = item.asDocument
          ? await telegram.sendDocument({
            chatId,
            document: item,
            caption: captionHtml,
            captionPlain: plan.caption,
          })
          : await telegram.sendPhoto({
            chatId,
            photo: item,
            caption: captionHtml,
            captionPlain: plan.caption,
          });
        messages = [message];
      } else {
        messages = await telegram.sendMediaGroup({
          chatId,
          photos: media,
          caption: captionHtml,
          captionPlain: plan.caption,
        });
      }
    } catch (error) {
      throw filesystemSendError(error) ?? wrappedTelegramError(error);
    }

    const list = Array.isArray(messages) ? messages : [];
    const sentImages = plan.images.map((item, index) => ({
      path: item.path,
      name: item.name,
      kind: item.kind,
      bytes: item.bytes,
      messageId: Number.isSafeInteger(list[index]?.message_id) ? list[index].message_id : null,
    }));
    const route = { sessionId, sessionTitle };
    for (const message of list) record(chatId, message, route);

    let textMessageId = null;
    if (plan.text) {
      try {
        const message = await telegram.sendMessage({
          chatId,
          text: escapeHtml(plan.text),
          plain: plan.text,
        });
        textMessageId = record(chatId, message, route);
        if (textMessageId === null && Number.isSafeInteger(message?.message_id)) textMessageId = message.message_id;
      } catch (error) {
        const detail = safeError(error);
        const partial = sentImages.length > 0;
        const reason = detail.description ?? detail.message ?? 'send failed';
        throw new MediaError(
          partial
            ? `The images were sent, but the text message failed: ${reason}`
            : `The text message failed: ${reason}`,
          {
            code: 'MEDIA_TEXT_FAILED',
            status: 502,
            images: partial ? sentImages : null,
            sent: partial ? { images: sentImages, textMessageId: null } : null,
            partial,
            cause: error,
          },
        );
      }
    }

    const photos = sentImages.filter((item) => item.kind === 'photo').length;
    logger?.debug?.('Mockup media sent to Telegram', {
      chatId,
      images: sentImages.length,
      photos,
      documents: sentImages.length - photos,
      text: Boolean(plan.text),
      bytes: plan.totalBytes,
      at: clock(),
    });

    return {
      images: sentImages,
      textMessageId,
      bytes: plan.totalBytes,
    };
  };

  return { send, prepareRequest };
};

module.exports = {
  MAX_IMAGES,
  MAX_PHOTO_BYTES,
  MAX_DOCUMENT_BYTES,
  MAX_TOTAL_BYTES,
  TEXT_LIMIT,
  MediaError,
  assertUnchanged,
  createMediaSender,
  prepareRequest,
};
