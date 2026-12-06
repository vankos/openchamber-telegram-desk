'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const { extractOpenUiBlocks, hasOpenUiBlocks } = require('./openui-lang');
const { renderOpenUiProgram } = require('./openui-render');
const { renderHtmlToPng } = require('./openui-shot');

const DEFAULT_WIDTH = 720;
const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_BATCH_TIMEOUT_MS = 2_000;
const DEFAULT_CACHE_LIMIT = 50;
const CACHE_VERSION = 'openui-snapshot-v1';

const pngSize = (buffer) => {
  if (buffer.length < 24) return null;
  if (!buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
};

const withTimeout = (promise, timeoutMs, message) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(message || `openui render timed out after ${timeoutMs} ms`)), timeoutMs);
  promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
});

const defaultRenderer = async (program, { width = DEFAULT_WIDTH, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) => {
  const html = renderOpenUiProgram(program, { theme: 'dark', width });
  return renderHtmlToPng(html, { width, timeoutMs });
};

const createOpenUiOutbound = ({
  renderer = defaultRenderer,
  logger = null,
  clock = Date.now,
  width = DEFAULT_WIDTH,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  batchTimeoutMs = DEFAULT_BATCH_TIMEOUT_MS,
  cacheLimit = DEFAULT_CACHE_LIMIT,
  cacheDir = null,
} = {}) => {
  const cache = new Map();
  const cacheMax = Math.max(1, Number(cacheLimit) || DEFAULT_CACHE_LIMIT);
  const cacheFile = (key) => (cacheDir ? path.join(cacheDir, `${key}.png`) : null);

  const readDiskCache = async (key) => {
    const file = cacheFile(key);
    if (!file) return null;
    try {
      const buffer = await fs.readFile(file);
      if (!buffer.length) return null;
      const size = pngSize(buffer);
      return {
        buffer,
        name: `openui-${key.slice(0, 10)}.png`,
        mime: 'image/png',
        bytes: buffer.length,
        width: size?.width || width,
        height: size?.height || null,
      };
    } catch {
      return null;
    }
  };

  const writeDiskCache = async (key, image) => {
    const file = cacheFile(key);
    if (!file) return;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, image.buffer);
    } catch (error) {
      logger?.warn?.('openui: cache write failed; the screenshot is still sent', {
        message: String(error?.message || error).slice(0, 200),
      });
    }
  };

  const pruneDiskCache = async () => {
    if (!cacheDir) return;
    try {
      const names = (await fs.readdir(cacheDir)).filter((name) => name.endsWith('.png'));
      if (names.length <= cacheMax) return;
      const entries = await Promise.all(names.map(async (name) => ({
        name,
        mtime: (await fs.stat(path.join(cacheDir, name))).mtimeMs,
      })));
      entries.sort((left, right) => left.mtime - right.mtime);
      for (const entry of entries.slice(0, entries.length - cacheMax)) {
        await fs.rm(path.join(cacheDir, entry.name), { force: true });
      }
    } catch {
      // A cache is an optimisation; never fail a screenshot because pruning did.
    }
  };

  const cacheGet = (key) => {
    if (!cache.has(key)) return null;
    const value = cache.get(key);
    cache.delete(key);
    cache.set(key, value);
    return value;
  };

  const cacheSet = (key, value) => {
    cache.set(key, value);
    while (cache.size > cacheMax) {
      cache.delete(cache.keys().next().value);
    }
  };

  const renderOne = async (program) => {
    const key = crypto.createHash('sha256').update(CACHE_VERSION).update('\0').update(String(program)).digest('hex');
    const cached = cacheGet(key) || await readDiskCache(key);
    if (cached) {
      cacheSet(key, cached);
      return cached;
    }
    const result = await withTimeout(
      renderer(program, { width, timeoutMs }),
      timeoutMs,
      `openui render timed out after ${timeoutMs} ms`,
    );
    if (!result?.buffer?.length) throw new Error('openui renderer returned no image');
    const image = {
      buffer: result.buffer,
      name: `openui-${key.slice(0, 10)}.png`,
      mime: 'image/png',
      bytes: result.buffer.length,
      width: result.width || width,
      height: result.height || null,
    };
    cacheSet(key, image);
    await writeDiskCache(key, image);
    await pruneDiskCache();
    return image;
  };

  const prepare = async (text, { batchTimeoutMs: customBatchTimeout = batchTimeoutMs } = {}) => {
    const source = String(text ?? '');
    if (!hasOpenUiBlocks(source)) return { text: source, images: [] };
    const parsed = extractOpenUiBlocks(source);
    const images = [];
    const deadline = clock() + Math.max(200, Number(customBatchTimeout) || DEFAULT_BATCH_TIMEOUT_MS);
    for (const block of parsed.blocks) {
      if (clock() >= deadline) {
        logger?.warn?.('openui: batch deadline reached; remaining blocks are text-only', { blocks: parsed.blocks.length });
        break;
      }
      try {
        images.push(await renderOne(block));
      } catch (error) {
        logger?.warn?.('openui: block screenshot failed; sending text without it', {
          code: error?.code || 'OPENUI_RENDER',
          message: String(error?.message || error).slice(0, 200),
        });
      }
    }
    return { text: parsed.text, images };
  };

  return {
    hasBlocks: (text) => hasOpenUiBlocks(text),
    strip: (text) => extractOpenUiBlocks(text).text,
    prepare,
    prepareText: async (text) => (await prepare(text)).text,
    renderOne,
    _cache: cache,
  };
};

module.exports = {
  DEFAULT_BATCH_TIMEOUT_MS,
  DEFAULT_CACHE_LIMIT,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WIDTH,
  createOpenUiOutbound,
  defaultRenderer,
};
