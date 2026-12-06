'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createOpenUiOutbound } = require('../service/lib/openui-outbound');

const block = (name) => `\`\`\`openui-lang\nroot = Text("${name}");\n\`\`\``;
const image = (name) => ({ buffer: Buffer.from(`png-${name}`), width: 720, height: 100 });

const logs = () => {
  const entries = [];
  return { entries, warn: (message, detail) => entries.push({ message, detail }) };
};

test('strips blocks, renders one image per block and caches by program', async () => {
  const calls = [];
  const outbound = createOpenUiOutbound({
    renderer: async (program) => { calls.push(program); return image(program.length); },
  });
  const text = `Before\n${block('one')}\nMiddle\n${block('two')}\nAfter`;
  const prepared = await outbound.prepare(text);
  assert.equal(prepared.images.length, 2);
  assert.equal(prepared.text, 'Before\n\nMiddle\n\nAfter');
  assert.equal(calls.length, 2);
  const again = await outbound.prepare(block('one'));
  assert.equal(again.images.length, 1);
  assert.equal(calls.length, 2, 'the second render is served from the cache');
});

test('a render error drops that image but keeps the cleaned text', async () => {
  const logger = logs();
  let count = 0;
  const outbound = createOpenUiOutbound({
    logger,
    renderer: async () => {
      count += 1;
      if (count === 1) throw new Error('chrome unavailable');
      return image('ok');
    },
  });
  const prepared = await outbound.prepare(`${block('bad')}\n${block('good')}`);
  assert.equal(prepared.images.length, 1);
  assert.equal(prepared.text, '');
  assert.equal(logger.entries.length, 1);
  assert.match(logger.entries[0].detail.message, /chrome unavailable/);
});

test('an empty block is stripped without an image and without an error', async () => {
  const logger = logs();
  const outbound = createOpenUiOutbound({ logger, renderer: async () => image('x') });
  const prepared = await outbound.prepare('Text\n```openui-lang\n\n```\nMore');
  assert.equal(prepared.images.length, 0);
  assert.equal(prepared.text, 'Text\n\nMore');
  assert.equal(logger.entries.length, 0);
});

test('a slow block respects the per-block timeout and keeps the text', async () => {
  const logger = logs();
  const outbound = createOpenUiOutbound({
    logger,
    timeoutMs: 60,
    batchTimeoutMs: 200,
    renderer: () => new Promise(() => {}),
  });
  const started = Date.now();
  const prepared = await outbound.prepare(block('slow'));
  assert.equal(prepared.images.length, 0);
  assert.equal(prepared.text, '');
  assert.ok(Date.now() - started < 1_500, 'the timeout returns promptly');
  assert.equal(logger.entries.length, 1);
  assert.match(logger.entries[0].detail.message, /timed out/);
});

test('the batch deadline stops after slow blocks and keeps the clean text', async () => {
  const logger = logs();
  let now = 0;
  const outbound = createOpenUiOutbound({
    logger,
    clock: () => now,
    timeoutMs: 5_000,
    batchTimeoutMs: 2_000,
    renderer: async () => {
      now += 1_100;
      return image('slow');
    },
  });
  const prepared = await outbound.prepare(`${block('one')}\n${block('two')}\n${block('three')}`);
  assert.equal(prepared.images.length, 2);
  assert.equal(prepared.text, '');
  assert.equal(logger.entries.length, 1);
  assert.match(logger.entries[0].message, /batch deadline/);
});

test('text without a block is returned unchanged and no renderer runs', async () => {
  let called = 0;
  const outbound = createOpenUiOutbound({ renderer: async () => { called += 1; return image('x'); } });
  const prepared = await outbound.prepare('plain text');
  assert.deepEqual(prepared, { text: 'plain text', images: [] });
  assert.equal(called, 0);
});

test('the disk cache keeps at most cacheLimit files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-openui-cache-limit-'));
  try {
    const outbound = createOpenUiOutbound({
      cacheDir: dir,
      cacheLimit: 2,
      renderer: async (program) => ({ buffer: Buffer.from(program), width: 720, height: 100 }),
    });
    for (const name of ['one', 'two', 'three']) await outbound.prepare(block(name));
    const files = (await fs.readdir(dir)).filter((name) => name.endsWith('.png'));
    assert.equal(files.length, 2);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a missing system browser drops the block and keeps the clean text', async () => {
  const previous = process.env.CHROME_PATH;
  process.env.CHROME_PATH = path.join(os.tmpdir(), 'td-definitely-missing-chrome.exe');
  try {
    const logger = logs();
    const outbound = createOpenUiOutbound({ logger, timeoutMs: 500, batchTimeoutMs: 500 });
    const prepared = await outbound.prepare(block('missing-browser'));
    assert.equal(prepared.images.length, 0);
    assert.equal(prepared.text, '');
    assert.equal(logger.entries.length, 1);
    assert.match(logger.entries[0].detail.message, /Chrome|browser/i);
  } finally {
    if (previous === undefined) delete process.env.CHROME_PATH;
    else process.env.CHROME_PATH = previous;
  }
});

test('a rendered block is cached on disk by sha256 for the next process', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-openui-cache-'));
  const bytes = Buffer.from('disk-cache-image');
  let renders = 0;
  try {
    const first = createOpenUiOutbound({
      cacheDir: dir,
      renderer: async () => { renders += 1; return { buffer: bytes, width: 720, height: 100 }; },
    });
    const one = await first.prepare(block('cached'));
    assert.equal(one.images.length, 1);
    assert.equal(renders, 1);
    const files = await fs.readdir(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /^[a-f0-9]{64}\.png$/);

    const second = createOpenUiOutbound({
      cacheDir: dir,
      renderer: async () => { throw new Error('the disk cache should be used'); },
    });
    const two = await second.prepare(block('cached'));
    assert.equal(two.images.length, 1);
    assert.equal(two.images[0].buffer.equals(bytes), true);
    assert.equal(renders, 1);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
