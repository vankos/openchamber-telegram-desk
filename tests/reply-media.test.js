'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  allowedImageRoots,
  allowedMediaRoots,
  extractReplyMedia,
  MAX_IMAGE_BYTES,
} = require('../service/lib/reply-media');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const tempRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'opencode', 'telegram-media-'));

const writePng = (dir, name = 'proof.png') => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, PNG);
  return file;
};

test('a markdown image under the temp opencode root becomes a photo and is stripped', () => {
  const dir = tempRoot();
  try {
    const file = writePng(dir);
    const result = extractReplyMedia(`Proof is ready.\n\n![proof](${file})\n\nAll tests pass.`);
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].kind, 'path');
    assert.equal(result.images[0].path, fs.realpathSync(file));
    assert.equal(result.images[0].mime, 'image/png');
    assert.equal(result.text, 'Proof is ready.\n\nAll tests pass.');
    assert.doesNotMatch(result.text, /!\[/);
    assert.doesNotMatch(result.text, /proof\.png/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an <img src> embed is accepted and its alt is kept only when it fails', () => {
  const dir = tempRoot();
  try {
    const file = writePng(dir);
    const good = extractReplyMedia(`Before\n<img src="${file}" alt="shot">\nAfter`);
    assert.equal(good.images.length, 1);
    assert.equal(good.text, 'Before\n\nAfter');

    const missing = extractReplyMedia(`Before\n<img src="${path.join(dir, 'gone.png')}" alt="missing shot">\nAfter`);
    assert.equal(missing.images.length, 0);
    assert.match(missing.text, /🖼 missing shot — image not sent: file not found/);

    const noAlt = extractReplyMedia(`![${''}](${path.join(dir, 'nameless.png')})`.replace('![', '!['));
    assert.match(noAlt.text, /nameless\.png — image not sent: file not found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('multiple images keep their order and a missing one stays as one filename line', () => {
  const dir = tempRoot();
  try {
    const first = writePng(dir, 'one.png');
    const second = writePng(dir, 'two.png');
    const gone = path.join(dir, 'three.png');
    const result = extractReplyMedia(`![one](${first})\n![gone](${gone})\n![two](${second})`);
    assert.deepEqual(result.images.map((photo) => path.basename(photo.path)), ['one.png', 'two.png']);
    assert.match(result.text, /🖼 gone — image not sent: file not found/);
    assert.doesNotMatch(result.text, /!\[/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('oversized, non-image and outside-root files are refused with a reason', () => {
  const dir = tempRoot();
  try {
    const huge = path.join(dir, 'huge.png');
    const fd = fs.openSync(huge, 'w');
    fs.writeSync(fd, PNG);
    fs.ftruncateSync(fd, MAX_IMAGE_BYTES + 1);
    fs.closeSync(fd);
    const hugeResult = extractReplyMedia(`![huge](${huge})`);
    assert.equal(hugeResult.images.length, 0);
    assert.match(hugeResult.text, /larger than 10 MB/);

    const fake = path.join(dir, 'fake.png');
    fs.writeFileSync(fake, 'not really a png');
    const fakeResult = extractReplyMedia(`![fake](${fake})`);
    assert.equal(fakeResult.images.length, 0);
    assert.match(fakeResult.text, /not a JPEG\/PNG image/);

    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-media-outside-'));
    const outside = writePng(outsideDir, 'outside.png');
    const outsideResult = extractReplyMedia(`![shot](${outside})`);
    assert.equal(outsideResult.images.length, 0);
    assert.match(outsideResult.text, /outside the allowed folders/);
    fs.rmSync(outsideDir, { recursive: true, force: true });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('https URLs are accepted, http/credentials/relative ones are refused', () => {
  const good = extractReplyMedia('![remote](https://example.com/proof.png)');
  assert.equal(good.images.length, 1);
  assert.deepEqual(good.images[0], { kind: 'url', url: 'https://example.com/proof.png' });
  assert.equal(good.text, '');

  const http = extractReplyMedia('![bad](http://example.com/a.png)');
  assert.equal(http.images.length, 0);
  assert.match(http.text, /only https URLs are supported/);

  const creds = extractReplyMedia('![bad](https://user:pass@example.com/a.png)');
  assert.equal(creds.images.length, 0);
  assert.match(creds.text, /must not contain credentials/);

  const relative = extractReplyMedia('![bad](screenshots/a.png)');
  assert.equal(relative.images.length, 0);
  assert.match(relative.text, /not an absolute path or https URL/);
});

test('a session directory is an allowed root for its own screenshots', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-session-'));
  try {
    const file = writePng(dataDir, 'session-proof.png');
    const roots = allowedImageRoots({ sessionDirectory: dataDir });
    const result = extractReplyMedia(`![proof](${file})`, { roots });
    assert.equal(result.images.length, 1);
    assert.equal(result.text, '');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('a filesystem root is never added as a session root', () => {
  const driveRoot = path.parse(os.homedir()).root;
  const roots = allowedImageRoots({ sessionDirectory: driveRoot });
  assert.equal(roots.includes(path.resolve(driveRoot)), false);
});

test('media roots cover raw temp, temp opencode, Documents and the lead folder', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-media-temp-'));
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-media-home-'));
  const opencode = path.join(tempDir, 'opencode');
  const documents = path.join(homeDir, 'Documents');
  const session = path.join(homeDir, 'worktree');
  fs.mkdirSync(opencode);
  fs.mkdirSync(documents);
  fs.mkdirSync(session);
  try {
    const roots = allowedMediaRoots({ tempDir, homeDir, sessionDirectory: session });
    assert.ok(roots.includes(fs.realpathSync(tempDir)));
    assert.ok(roots.includes(fs.realpathSync(opencode)));
    assert.ok(roots.includes(fs.realpathSync(documents)));
    assert.ok(roots.includes(fs.realpathSync(session)));
    assert.equal(roots.includes(path.parse(tempDir).root), false);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

test('a junction root compares by its target', { skip: process.platform !== 'win32' }, () => {
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'td-media-junction-target-'));
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'td-media-junction-parent-'));
  const link = path.join(parent, 'linked');
  try {
    const file = writePng(target, 'junction.png');
    fs.symlinkSync(target, link, 'junction');
    const roots = allowedMediaRoots({ sessionDirectory: link });
    const result = extractReplyMedia(`![proof](${file})`, { roots });
    assert.equal(result.images.length, 1);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
    fs.rmSync(target, { recursive: true, force: true });
  }
});

test('a child whose name starts with two dots is still inside the root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'td-media-dots-'));
  try {
    const file = writePng(dir, '..proof.png');
    const result = extractReplyMedia(`![proof](${file})`, { roots: [fs.realpathSync(dir)] });
    assert.equal(result.images.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('text without image embeds is returned unchanged', () => {
  const text = 'Plain report\n\nSTATUS: done';
  const result = extractReplyMedia(text);
  assert.equal(result.text, text);
  assert.deepEqual(result.images, []);
});
