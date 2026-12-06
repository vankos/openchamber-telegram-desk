'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createLogger } = require('../service/lib/log');
const { createMediaAuth, generateToken } = require('../service/lib/media-auth');

const make = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-media-auth-'));
  return {
    dir,
    cleanup: () => fs.rm(dir, { recursive: true, force: true }),
  };
};

test('the first start generates a token file and verifies only that token', async () => {
  const h = await make();
  const logs = [];
  const auth = createMediaAuth({
    dataDir: h.dir,
    logger: createLogger({ stream: { write: (line) => logs.push(line) }, clock: () => 1_000 }),
  });
  try {
    const token = await auth.load();
    assert.equal(token.length, 43);
    assert.equal((await fs.readFile(path.join(h.dir, 'media-token'), 'utf8')).trim(), token);
    assert.equal(auth.verify(token), true);
    assert.equal(auth.verify('wrong'), false);
    assert.equal(auth.verify(''), false);
    assert.ok(!logs.join('\n').includes(token), 'the token never reaches the logs');
  } finally {
    await h.cleanup();
  }
});

test('an existing token file is reused and a malformed one is replaced', async () => {
  const h = await make();
  try {
    const token = generateToken();
    await fs.writeFile(path.join(h.dir, 'media-token'), `${token}\n`);
    const auth = createMediaAuth({ dataDir: h.dir });
    assert.equal(await auth.load(), token);

    await fs.writeFile(path.join(h.dir, 'media-token'), 'short\n');
    const second = createMediaAuth({ dataDir: h.dir });
    const replaced = await second.load();
    assert.notEqual(replaced, 'short');
    assert.equal(second.verify(replaced), true);
  } finally {
    await h.cleanup();
  }
});

test('an integration token overrides the generated file', async () => {
  const h = await make();
  try {
    const auth = createMediaAuth({ dataDir: h.dir });
    await auth.load();
    const override = generateToken();
    assert.equal(auth.verify(override, override), true);
    assert.equal(auth.verify(auth.token, override), false);
    assert.equal(auth.verify(override, 'short'), false);
  } finally {
    await h.cleanup();
  }
});
