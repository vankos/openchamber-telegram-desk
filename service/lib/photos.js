'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { discoverAppBases } = require('./app-discovery');

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;
const MEDIA_TTL_MS = 60 * 60 * 1000;
const APP_TIMEOUT_MS = 20_000;
const SESSION_DIRECTORY_TTL_MS = 5 * 60 * 1000;
const DEFAULT_CAPTION = 'Photo from Telegram.';
const ALBUM_CAPTION = 'Photo from a Telegram album.';

const IMAGE_EXTENSIONS = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'image/heif': '.heif',
};

class PhotoError extends Error {
  constructor(message, code = 'PHOTO_FAILED') {
    super(String(message));
    this.name = 'PhotoError';
    this.code = code;
  }
}

const extensionFor = (mime, name) => {
  if (IMAGE_EXTENSIONS[mime]) return IMAGE_EXTENSIONS[mime];
  const ext = path.extname(String(name ?? '')).toLowerCase();
  return /^\.[a-z0-9]{1,6}$/.test(ext) ? ext : '.img';
};

const safeName = (name, mime) => {
  const base = path.basename(String(name ?? '').trim()).replace(/[^\w.-]+/g, '_').slice(0, 120);
  if (base && base !== '.' && base !== '..') return base;
  return `image${extensionFor(mime, '')}`;
};

const createPhotoSender = ({
  telegram,
  env = process.env,
  dataDir,
  fetchImpl = globalThis.fetch,
  logger = null,
  clock = Date.now,
  appBase = null,
  maxPhotoBytes = MAX_PHOTO_BYTES,
  maxDocumentBytes = MAX_DOCUMENT_BYTES,
  timeoutMs = APP_TIMEOUT_MS,
} = {}) => {
  const mediaDir = path.join(dataDir, 'media');
  let base = appBase ? String(appBase).replace(/\/+$/, '') : null;
  const directoryCache = new Map();

  const origin = () => {
    if (!base) base = discoverAppBases({ env })[0] ?? null;
    return base;
  };

  const prune = async () => {
    let names;
    try {
      names = await fs.readdir(mediaDir);
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(mediaDir, name);
      try {
        const stat = await fs.stat(file);
        if (clock() - stat.mtimeMs > MEDIA_TTL_MS) await fs.rm(file, { force: true });
      } catch {
        /* a file removed concurrently is fine */
      }
    }
  };

  const sessionDirectory = async (sessionId) => {
    const cached = directoryCache.get(sessionId);
    if (cached && clock() - cached.at < SESSION_DIRECTORY_TTL_MS) return cached.directory;
    const app = origin();
    if (!app) return null;
    try {
      const response = await fetchImpl(`${app}/api/session/${encodeURIComponent(sessionId)}`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return null;
      const body = await response.json().catch(() => null);
      const directory = body?.data?.location?.directory
        ?? body?.location?.directory
        ?? body?.data?.directory
        ?? null;
      const value = typeof directory === 'string' && directory.trim() ? directory.trim() : null;
      directoryCache.set(sessionId, { directory: value, at: clock() });
      return value;
    } catch {
      return null;
    }
  };

  const postPrompt = async (app, sessionId, directory, body) => {
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : '';
    const response = await fetchImpl(`${app}/api/session/${encodeURIComponent(sessionId)}/prompt${query}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...(directory ? { 'x-opencode-directory': directory } : {}),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text().catch(() => '');
    return { response, text };
  };

  const sendPhoto = async ({ sessionId, media, caption = '', album = false } = {}) => {
    if (!telegram || typeof telegram.getFile !== 'function' || typeof telegram.downloadFile !== 'function') {
      throw new PhotoError('Photo delivery is not configured.', 'PHOTO_UNAVAILABLE');
    }
    const fileId = String(media?.fileId ?? '').trim();
    if (!fileId) throw new PhotoError('The photo has no file.', 'PHOTO_BAD_FILE');
    const app = origin();
    if (!app) throw new PhotoError('OpenChamber address is not known, so the photo cannot be attached.', 'PHOTO_APP_UNAVAILABLE');

    const document = media.kind === 'document';
    const limit = document ? maxDocumentBytes : maxPhotoBytes;
    const declared = Number(media.size);
    if (Number.isFinite(declared) && declared > limit) {
      throw new PhotoError('That image is too large to send.', 'PHOTO_TOO_LARGE');
    }

    let file;
    try {
      file = await telegram.getFile(fileId);
    } catch {
      throw new PhotoError('Could not read the image from Telegram.', 'PHOTO_TELEGRAM_FAILED');
    }
    const filePath = String(file?.file_path ?? '').trim();
    if (!filePath) throw new PhotoError('Telegram returned no file path for the image.', 'PHOTO_TELEGRAM_FAILED');

    let bytes;
    try {
      bytes = await telegram.downloadFile(filePath, { maxBytes: limit });
    } catch (error) {
      if (error?.code === 'TOO_LARGE') throw new PhotoError('That image is too large to send.', 'PHOTO_TOO_LARGE');
      throw new PhotoError('Could not download the image from Telegram.', 'PHOTO_TELEGRAM_FAILED');
    }

    const mime = typeof media.mime === 'string' && media.mime.startsWith('image/') ? media.mime : 'image/jpeg';
    const name = safeName(media.name, mime);
    const saved = path.join(mediaDir, `photo-${clock()}-${crypto.randomUUID().slice(0, 8)}${extensionFor(mime, name)}`);
    try {
      await fs.mkdir(mediaDir, { recursive: true, mode: 0o700 });
      await prune();
      await fs.writeFile(saved, bytes, { mode: 0o600 });
    } catch (error) {
      logger?.warn?.('Could not store a Telegram image', { code: error?.code });
      throw new PhotoError('Could not store the image for OpenChamber.', 'PHOTO_STORE_FAILED');
    }

    const text = String(caption ?? '').trim().slice(0, 2_000)
      || (album ? ALBUM_CAPTION : DEFAULT_CAPTION);
    const directory = await sessionDirectory(sessionId);
    let posted;
    try {
      posted = await postPrompt(app, sessionId, directory, {
        text,
        files: [{ uri: pathToFileURL(saved).href, name }],
      });
    } catch {
      throw new PhotoError('OpenChamber did not answer the photo prompt.', 'PHOTO_APP_UNAVAILABLE');
    }

    // Some hosts only read data URLs from a guest-triggered prompt. Retry once
    // with the same bytes if the file URL is refused, never as text-only.
    if (!posted.response.ok && (posted.response.status === 400 || posted.response.status === 422)) {
      try {
        posted = await postPrompt(app, sessionId, directory, {
          text,
          files: [{ uri: `data:${mime};base64,${bytes.toString('base64')}`, name }],
        });
      } catch {
        throw new PhotoError('OpenChamber did not answer the photo prompt.', 'PHOTO_APP_UNAVAILABLE');
      }
    }

    if (!posted.response.ok) {
      logger?.debug?.('Photo prompt refused', { status: posted.response.status });
      throw new PhotoError(
        `OpenChamber refused the photo (HTTP ${posted.response.status}).`,
        'PHOTO_APP_REJECTED',
      );
    }

    logger?.debug?.('Photo sent to the session', { bytes: bytes.length, sessionId });
    return { name, saved, text };
  };

  void prune().catch(() => {});

  return {
    sendPhoto,
    mediaDir,
  };
};

module.exports = {
  ALBUM_CAPTION,
  DEFAULT_CAPTION,
  MAX_DOCUMENT_BYTES,
  MAX_PHOTO_BYTES,
  MEDIA_TTL_MS,
  PhotoError,
  createPhotoSender,
  safeName,
};
