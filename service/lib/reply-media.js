'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const CAPTION_LIMIT = 1024;
const MAX_URL_CHARS = 2048;

const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g;
const IMG_TAG = /<img\b[^>]*>/gi;
const IMG_SRC = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const IMG_ALT = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

const realOrResolve = (value) => {
  try {
    return fs.realpathSync(value);
  } catch {
    return path.resolve(value);
  }
};

/**
 * The folders a lead reply may point a photo at. Proof screenshots live under
 * the OS temp opencode folder; project screenshots under Documents/Projects;
 * a lead may also embed a file from the session's own working directory. The
 * reply can never reach an arbitrary path (no scanning, no home directory).
 */
const allowedImageRoots = ({ sessionDirectory = null } = {}) => {
  const roots = [
    path.join(os.tmpdir(), 'opencode'),
    path.join(os.homedir(), 'Documents', 'Projects'),
  ];
  if (typeof sessionDirectory === 'string' && sessionDirectory.trim() && path.isAbsolute(sessionDirectory)) {
    const resolved = path.resolve(sessionDirectory);
    // A session opened at a filesystem root would otherwise allow every image
    // on the drive; the root itself is never a useful photo folder.
    if (path.dirname(resolved) !== resolved) roots.push(resolved);
  }
  return [...new Set(roots.map(realOrResolve))];
};

/**
 * The lead's media endpoint is wider than a reply embed: mockup captures often
 * land in the raw temp folder or anywhere under Documents, not only Projects.
 * A filesystem root is never added. Paths are resolved first, so a junction
 * root and its target compare as the same folder.
 */
const allowedMediaRoots = ({ sessionDirectory = null, tempDir = os.tmpdir(), homeDir = os.homedir() } = {}) => {
  const roots = [
    path.join(tempDir, 'opencode'),
    tempDir,
    path.join(homeDir, 'Documents'),
  ];
  if (typeof sessionDirectory === 'string' && sessionDirectory.trim() && path.isAbsolute(sessionDirectory)) {
    roots.push(sessionDirectory);
  }
  return [...new Set(roots
    .map(realOrResolve)
    .filter((root) => path.dirname(root) !== root))];
};

const isInside = (file, root) => {
  const relative = path.relative(root, file);
  if (!relative || path.isAbsolute(relative)) return false;
  // Only the parent directory itself is outside; a child named "..proof" is
  // still inside the root.
  return relative !== '..' && !relative.startsWith(`..${path.sep}`);
};

const imageKind = (file) => {
  let head;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      head = Buffer.alloc(8);
      fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
  if (head[0] === 0xff && head[1] === 0xd8) return { mime: 'image/jpeg', ext: 'jpg' };
  if (head[0] === 0x89 && head.toString('ascii', 1, 4) === 'PNG') return { mime: 'image/png', ext: 'png' };
  return null;
};

const fail = (reason) => ({ ok: false, reason });

const localPhoto = (target, roots) => {
  if (!path.isAbsolute(target)) return fail('not an absolute path or https URL');
  let file;
  try {
    file = fs.realpathSync(target);
  } catch {
    return fail('file not found');
  }
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return fail('file not found');
  }
  if (!stat.isFile()) return fail('not a file');
  if (stat.size > MAX_IMAGE_BYTES) return fail('larger than 10 MB');
  if (!roots.some((root) => isInside(file, root))) return fail('outside the allowed folders');
  const kind = imageKind(file);
  if (!kind) return fail('not a JPEG/PNG image');
  return {
    ok: true,
    photo: {
      kind: 'path',
      path: file,
      name: path.basename(file),
      mime: kind.mime,
    },
  };
};

const remotePhoto = (target) => {
  if (target.length > MAX_URL_CHARS) return fail('URL is too long');
  let url;
  try {
    url = new URL(target);
  } catch {
    return fail('not an absolute path or https URL');
  }
  if (url.protocol !== 'https:') return fail('only https URLs are supported');
  if (url.username || url.password) return fail('URL must not contain credentials');
  return { ok: true, photo: { kind: 'url', url: url.toString() } };
};

const labelFor = (alt, target) => {
  const cleanAlt = String(alt ?? '').replace(/\s+/g, ' ').trim();
  if (cleanAlt) return cleanAlt.slice(0, 80);
  if (/^https?:\/\//i.test(target)) {
    try {
      return path.basename(new URL(target).pathname) || 'image';
    } catch {
      return 'image';
    }
  }
  try {
    return path.basename(target) || 'image';
  } catch {
    return 'image';
  }
};

const tidy = (text) => String(text ?? '')
  .replace(/[ \t]+\n/g, '\n')
  .replace(/\n{3,}/g, '\n\n')
  .trim();

/**
 * Pull explicit image embeds out of a lead's final reply. Only markdown images
 * and <img src> are considered; nothing on disk is scanned. Valid embeds become
 * Telegram photo inputs and are removed from the text. An embed that cannot be
 * sent stays as one short "image not sent" line with the alt text or filename,
 * so the reason reaches the user without failing the turn.
 */
const extractReplyMedia = (reply, { roots = allowedImageRoots() } = {}) => {
  const text = String(reply ?? '');
  if (!text) return { text: '', images: [] };
  const matches = [];
  for (const match of text.matchAll(MARKDOWN_IMAGE)) {
    const raw = match[2];
    const target = raw.startsWith('<') && raw.endsWith('>') ? raw.slice(1, -1).trim() : raw;
    matches.push({ start: match.index, end: match.index + match[0].length, alt: match[1], target });
  }
  for (const match of text.matchAll(IMG_TAG)) {
    const tag = match[0];
    const src = IMG_SRC.exec(tag);
    if (!src) continue;
    const target = (src[1] ?? src[2] ?? src[3] ?? '').trim();
    if (!target) continue;
    const alt = IMG_ALT.exec(tag);
    matches.push({
      start: match.index,
      end: match.index + tag.length,
      alt: alt ? (alt[1] ?? alt[2] ?? '') : '',
      target,
    });
  }
  if (!matches.length) return { text, images: [] };
  matches.sort((left, right) => left.start - right.start);
  const images = [];
  const pieces = [];
  let cursor = 0;
  for (const entry of matches) {
    if (entry.start < cursor) continue;
    pieces.push(text.slice(cursor, entry.start));
    const resolved = /^https?:\/\//i.test(entry.target)
      ? remotePhoto(entry.target)
      : localPhoto(entry.target, roots);
    if (resolved.ok) {
      images.push(resolved.photo);
    } else {
      pieces.push(`🖼 ${labelFor(entry.alt, entry.target)} — image not sent: ${resolved.reason}`);
    }
    cursor = entry.end;
  }
  pieces.push(text.slice(cursor));
  return { text: tidy(pieces.join('')), images };
};

module.exports = {
  extractReplyMedia,
  allowedImageRoots,
  allowedMediaRoots,
  MAX_IMAGE_BYTES,
  CAPTION_LIMIT,
  MAX_URL_CHARS,
};
