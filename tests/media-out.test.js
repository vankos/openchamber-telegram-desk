'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { silentLogger } = require('../service/lib/log');
const { createTelegramClient } = require('../service/lib/telegram');
const { removeDir } = require('./helpers/remove-dir');
const {
  MediaError,
  assertUnchanged,
  createMediaSender,
  prepareRequest,
  MAX_DOCUMENT_BYTES,
  MAX_PHOTO_BYTES,
} = require('../service/lib/media-out');

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const make = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-media-out-'));
  const root = path.join(dir, 'images');
  await fs.mkdir(root, { recursive: true });
  const store = new Store({ dir: path.join(dir, 'store'), clock: () => 1_000, logger: silentLogger });
  await store.load();
  const calls = { photo: [], group: [], document: [], message: [] };
  let nextId = 100;
  const telegram = {
    async sendPhoto(payload) {
      calls.photo.push(payload);
      nextId += 1;
      return { message_id: nextId };
    },
    async sendDocument(payload) {
      calls.document.push(payload);
      nextId += 1;
      return { message_id: nextId };
    },
    async sendMediaGroup(payload) {
      calls.group.push(payload);
      return payload.photos.map(() => {
        nextId += 1;
        return { message_id: nextId };
      });
    },
    async sendMessage(payload) {
      calls.message.push(payload);
      nextId += 1;
      return { message_id: nextId };
    },
  };
  const sender = createMediaSender({ telegram, store, logger: silentLogger, clock: () => 1_000 });
  const write = async (name, bytes = PNG) => {
    const file = path.join(root, name);
    await fs.writeFile(file, bytes);
    return file;
  };
  return {
    dir,
    root,
    store,
    sender,
    calls,
    write,
    cleanup: async () => removeDir(dir, { store }),
  };
};

test('one image goes as a captioned photo and the text follows as a message', async () => {
  const h = await make();
  try {
    const file = await h.write('mockup.png');
    const result = await h.sender.send({
      chatId: 100,
      images: [file],
      caption: 'Mockup: login <screen>',
      text: 'Approve the layout?',
      sessionId: 'ses_lead',
      sessionTitle: 'Lead',
      roots: [h.root],
    });

    assert.equal(h.calls.photo.length, 1);
    assert.equal(h.calls.photo[0].chatId, 100);
    assert.equal(h.calls.photo[0].photo.asDocument, false);
    assert.equal(Buffer.isBuffer(h.calls.photo[0].photo.buffer), true);
    assert.equal(h.calls.photo[0].caption, 'Mockup: login &lt;screen&gt;');
    assert.equal(h.calls.photo[0].captionPlain, 'Mockup: login <screen>');
    assert.equal(h.calls.message.length, 1);
    assert.equal(h.calls.message[0].text, 'Approve the layout?');
    assert.equal(result.images.length, 1);
    assert.equal(result.images[0].kind, 'photo');
    assert.equal(result.images[0].messageId, 101);
    assert.equal(result.textMessageId, 102);
    assert.equal(h.store.messageRoute(100, 101).sessionId, 'ses_lead');
    assert.equal(h.store.messageRoute(100, 102).sessionId, 'ses_lead');
    assert.equal(h.store.messageRoute(100, 101).kind, 'media');
  } finally {
    await h.cleanup();
  }
});

test('text without images sends one plain message and no media call', async () => {
  const h = await make();
  try {
    const result = await h.sender.send({
      chatId: 100,
      text: 'Mockup is on the way.',
      sessionId: 'ses_lead',
      roots: [h.root],
    });
    assert.equal(h.calls.photo.length + h.calls.group.length + h.calls.document.length, 0);
    assert.equal(h.calls.message.length, 1);
    assert.equal(h.calls.message[0].plain, 'Mockup is on the way.');
    assert.equal(result.images.length, 0);
    assert.equal(result.textMessageId, 101);
    assert.equal(h.store.messageRoute(100, 101).sessionId, 'ses_lead');
  } finally {
    await h.cleanup();
  }
});

test('two images go as one media group with the caption on the first', async () => {
  const h = await make();
  try {
    const first = await h.write('one.png');
    const second = await h.write('two.png');
    const result = await h.sender.send({
      chatId: 100,
      images: [first, second],
      caption: 'Before and after',
      roots: [h.root],
    });

    assert.equal(h.calls.group.length, 1);
    assert.equal(h.calls.group[0].photos.length, 2);
    assert.equal(h.calls.group[0].caption, 'Before and after');
    assert.equal(h.calls.group[0].photos[0].asDocument, false);
    assert.equal(h.calls.photo.length, 0);
    assert.deepEqual(result.images.map((item) => item.messageId), [101, 102]);
  } finally {
    await h.cleanup();
  }
});

test('ten images fit one media group and are not split', async () => {
  const h = await make();
  try {
    const images = [];
    for (let index = 0; index < 10; index += 1) images.push(await h.write(`p${index}.png`));
    const result = await h.sender.send({ chatId: 100, images, roots: [h.root] });

    assert.equal(h.calls.group.length, 1);
    assert.equal(h.calls.group[0].photos.length, 10);
    assert.equal(h.calls.photo.length, 0);
    assert.equal(result.images.length, 10);
  } finally {
    await h.cleanup();
  }
});

test('a missing file fails the whole request before anything is sent', async () => {
  const h = await make();
  try {
    const good = await h.write('good.png');
    await assert.rejects(
      () => h.sender.send({
        chatId: 100,
        images: [good, path.join(h.root, 'missing.png')],
        roots: [h.root],
      }),
      (error) => {
        assert.ok(error instanceof MediaError);
        assert.equal(error.status, 400);
        assert.equal(error.code, 'MEDIA_NOT_FOUND');
        assert.equal(error.images.length, 1);
        assert.equal(error.images[0].error, 'File not found.');
        return true;
      },
    );
    assert.equal(h.calls.photo.length, 0);
    assert.equal(h.calls.group.length, 0);
    assert.equal(h.calls.document.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('a file outside the allowed roots is refused', async () => {
  const h = await make();
  try {
    const outside = path.join(h.dir, 'outside.png');
    await fs.writeFile(outside, PNG);
    await assert.rejects(
      () => h.sender.send({ chatId: 100, images: [outside], roots: [h.root] }),
      (error) => {
        assert.equal(error.code, 'MEDIA_OUTSIDE_ROOTS');
        return true;
      },
    );
    assert.equal(h.calls.photo.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('a path equal to an allowed root is not-a-file, not outside-roots', async () => {
  const h = await make();
  try {
    const root = await fs.realpath(h.root);
    await assert.rejects(
      () => h.sender.send({ chatId: 100, images: [root], roots: [root] }),
      (error) => {
        assert.equal(error.code, 'MEDIA_NOT_FILE');
        assert.equal(error.status, 400);
        return true;
      },
    );
    assert.equal(h.calls.photo.length + h.calls.group.length + h.calls.document.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('an image over the photo limit is sent as a document', async () => {
  const h = await make();
  try {
    const big = Buffer.alloc(MAX_PHOTO_BYTES + 1);
    PNG.copy(big, 0);
    const file = await h.write('large.png', big);
    const result = await h.sender.send({ chatId: 100, images: [file], caption: 'Large proof', roots: [h.root] });

    assert.equal(h.calls.document.length, 1);
    assert.equal(h.calls.photo.length, 0);
    assert.equal(h.calls.document[0].document.asDocument, true);
    assert.equal(h.calls.document[0].document.mime, 'image/png');
    assert.equal(result.images[0].kind, 'document');
  } finally {
    await h.cleanup();
  }
});

test('a file over the document limit is a per-file 413', async () => {
  const h = await make();
  try {
    const file = path.join(h.root, 'huge.png');
    await fs.writeFile(file, '');
    await fs.truncate(file, MAX_DOCUMENT_BYTES + 1);
    await assert.rejects(
      () => h.sender.send({ chatId: 100, images: [file], roots: [h.root] }),
      (error) => {
        assert.equal(error.code, 'MEDIA_TOO_LARGE');
        assert.equal(error.status, 413);
        assert.equal(error.images.length, 1);
        assert.equal(error.images[0].code, 'MEDIA_TOO_LARGE');
        return true;
      },
    );
    assert.equal(h.calls.photo.length + h.calls.group.length + h.calls.document.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('more than ten images is refused when preparing the request', async () => {
  const h = await make();
  try {
    const file = await h.write('one.png');
    await assert.rejects(
      () => h.sender.send({ chatId: 100, images: Array(11).fill(file), roots: [h.root] }),
      (error) => {
        assert.equal(error.code, 'MEDIA_TOO_MANY');
        assert.equal(error.status, 400);
        return true;
      },
    );
    assert.equal(h.calls.photo.length + h.calls.group.length + h.calls.document.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('a Telegram refusal keeps the error code and sends no text', async () => {
  const h = await make();
  try {
    const file = await h.write('mockup.png');
    h.sender = createMediaSender({
      store: h.store,
      logger: silentLogger,
      clock: () => 1_000,
      telegram: {
        async sendMessage() { throw new Error('must not send'); },
        async sendPhoto() {
          throw Object.assign(new Error('Bad Request: PHOTO_INVALID_DIMENSIONS'), {
            code: 400,
            status: 400,
            description: 'Bad Request: PHOTO_INVALID_DIMENSIONS',
            transient: false,
          });
        },
        async sendDocument() { throw new Error('must not send'); },
        async sendMediaGroup() { throw new Error('must not send'); },
      },
    });
    await assert.rejects(
      () => h.sender.send({ chatId: 100, images: [file], text: 'Approve?', roots: [h.root] }),
      (error) => {
        assert.equal(error.code, 'MEDIA_TELEGRAM_FAILED');
        assert.equal(error.status, 502);
        assert.match(error.message, /PHOTO_INVALID_DIMENSIONS/);
        assert.equal(error.telegram.code, 400);
        assert.equal(error.telegram.status, 400);
        return true;
      },
    );
  } finally {
    await h.cleanup();
  }
});

test('a text failure after the images reports a partial send', async () => {
  const h = await make();
  try {
    const file = await h.write('mockup.png');
    const sender = createMediaSender({
      store: h.store,
      logger: silentLogger,
      clock: () => 1_000,
      telegram: {
        async sendPhoto() { return { message_id: 200 }; },
        async sendDocument() { return { message_id: 201 }; },
        async sendMediaGroup(payload) { return payload.photos.map((_, index) => ({ message_id: 210 + index })); },
        async sendMessage() {
          throw Object.assign(new Error('network down'), { transient: true });
        },
      },
    });
    await assert.rejects(
      () => sender.send({
        chatId: 100,
        images: [file],
        text: 'Approve?',
        sessionId: 'ses_lead',
        roots: [h.root],
      }),
      (error) => {
        assert.equal(error.code, 'MEDIA_TEXT_FAILED');
        assert.equal(error.partial, true);
        assert.equal(error.sent.images.length, 1);
        assert.equal(error.sent.images[0].messageId, 200);
        return true;
      },
    );
    assert.equal(h.store.messageRoute(100, 200).sessionId, 'ses_lead');
  } finally {
    await h.cleanup();
  }
});

test('a text-only failure is not reported as a partial image send', async () => {
  const h = await make();
  try {
    const sender = createMediaSender({
      store: h.store,
      logger: silentLogger,
      clock: () => 1_000,
      telegram: {
        async sendPhoto() { throw new Error('must not send'); },
        async sendDocument() { throw new Error('must not send'); },
        async sendMediaGroup() { throw new Error('must not send'); },
        async sendMessage() {
          throw Object.assign(new Error('network down'), { transient: true });
        },
      },
    });
    await assert.rejects(
      () => sender.send({ chatId: 100, text: 'Approve?', roots: [h.root] }),
      (error) => {
        assert.equal(error.code, 'MEDIA_TEXT_FAILED');
        assert.equal(error.status, 502);
        assert.equal(error.partial, false);
        assert.equal(error.sent, null);
        assert.equal(error.images, null);
        assert.doesNotMatch(error.message, /images were sent/i);
        return true;
      },
    );
  } finally {
    await h.cleanup();
  }
});

test('a file changed after validation is rejected before it is sent', async () => {
  const h = await make();
  try {
    const file = await h.write('swap.png');
    const plan = await prepareRequest({ images: [file], roots: [h.root] });
    const changed = Buffer.from(PNG);
    changed[changed.length - 1] ^= 0xff;
    await fs.writeFile(file, changed);
    await assert.rejects(
      () => assertUnchanged(plan.images),
      (error) => {
        assert.equal(error.code, 'MEDIA_FILE_CHANGED');
        assert.equal(error.status, 409);
        return true;
      },
    );

    await fs.writeFile(file, PNG);
    const sized = await prepareRequest({ images: [file], roots: [h.root] });
    await fs.truncate(file, 1);
    await assert.rejects(
      () => assertUnchanged(sized.images),
      (error) => {
        assert.equal(error.code, 'MEDIA_FILE_CHANGED');
        return true;
      },
    );

    await fs.writeFile(file, PNG);
    const restoredPlan = await prepareRequest({ images: [file], roots: [h.root] });
    const before = await fs.stat(file);
    await fs.writeFile(file, changed);
    await fs.utimes(file, before.atime, before.mtime);
    await assert.rejects(
      () => assertUnchanged(restoredPlan.images),
      (error) => {
        assert.equal(error.code, 'MEDIA_FILE_CHANGED');
        return true;
      },
    );

    await fs.writeFile(file, PNG);
    const hashOnly = await prepareRequest({ images: [file], roots: [h.root] });
    await fs.writeFile(file, changed);
    // Simulate a metadata-restore case: the stat now matches the changed file,
    // so only the SHA-256 snapshot can reject it.
    hashOnly.images[0].stat = await fs.stat(file);
    await assert.rejects(
      () => assertUnchanged(hashOnly.images),
      (error) => {
        assert.equal(error.code, 'MEDIA_FILE_CHANGED');
        return true;
      },
    );
  } finally {
    await h.cleanup();
  }
});

test('a file changed during send cannot replace the validated snapshot', async () => {
  const h = await make();
  try {
    const file = await h.write('snapshot.png');
    let uploaded = null;
    const sender = createMediaSender({
      store: h.store,
      logger: silentLogger,
      clock: () => 1_000,
      telegram: {
        async sendPhoto(payload) {
          uploaded = payload.photo.buffer;
          await fs.writeFile(file, Buffer.concat([PNG, PNG]));
          return { message_id: 1 };
        },
        async sendDocument() { throw new Error('must not send'); },
        async sendMediaGroup() { throw new Error('must not send'); },
        async sendMessage() { throw new Error('must not send'); },
      },
    });
    const result = await sender.send({ chatId: 100, images: [file], roots: [h.root] });
    assert.equal(Buffer.isBuffer(uploaded), true);
    assert.equal(uploaded.equals(PNG), true, 'the validated snapshot is uploaded');
    assert.equal((await fs.readFile(file)).length, PNG.length * 2);
    assert.equal(result.images[0].bytes, PNG.length);
  } finally {
    await h.cleanup();
  }
});

test('a file that disappears after validation is a 409, not a Telegram 502', async () => {
  const h = await make();
  try {
    const file = await h.write('race.png');
    const sender = createMediaSender({
      store: h.store,
      logger: silentLogger,
      clock: () => 1_000,
      telegram: {
        async sendPhoto() {
          throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
        },
        async sendDocument() { throw new Error('must not send'); },
        async sendMediaGroup() { throw new Error('must not send'); },
        async sendMessage() { throw new Error('must not send'); },
      },
    });
    await assert.rejects(
      () => sender.send({ chatId: 100, images: [file], roots: [h.root] }),
      (error) => {
        assert.equal(error.code, 'MEDIA_FILE_CHANGED');
        assert.equal(error.status, 409);
        return true;
      },
    );
  } finally {
    await h.cleanup();
  }
});

test('the real mediaGroupForm puts the caption on the first album item', async () => {
  const h = await make();
  try {
    const first = await h.write('first.png');
    const second = await h.write('second.png');
    const calls = [];
    const telegram = createTelegramClient({
      token: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi',
      apiBase: 'https://telegram.test',
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith('/sendMediaGroup')) {
          return new Response(JSON.stringify({ ok: true, result: [{ message_id: 701 }, { message_id: 702 }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/sendMessage')) {
          return new Response(JSON.stringify({ ok: true, result: { message_id: 703 } }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`unexpected Telegram method: ${url}`);
      },
    });
    const sender = createMediaSender({
      telegram,
      store: h.store,
      logger: silentLogger,
      clock: () => 1_000,
    });
    const result = await sender.send({
      chatId: 100,
      images: [first, second],
      caption: 'Album caption',
      text: 'Please approve',
      roots: [h.root],
    });

    const groupCall = calls.find((call) => call.url.endsWith('/sendMediaGroup'));
    assert.ok(groupCall, 'sendMediaGroup was called');
    const form = groupCall.options.body;
    const media = JSON.parse(form.get('media'));
    assert.equal(media[0].type, 'photo');
    assert.equal(media[0].caption, 'Album caption');
    assert.equal(media[0].parse_mode, 'HTML');
    assert.equal(media[1].caption, undefined);
    assert.ok(form.get('photo_0') instanceof Blob);
    assert.ok(form.get('photo_1') instanceof Blob);

    const textCall = calls.find((call) => call.url.endsWith('/sendMessage'));
    assert.equal(JSON.parse(textCall.options.body).text, 'Please approve');
    assert.deepEqual(result.images.map((image) => image.messageId), [701, 702]);
  } finally {
    await h.cleanup();
  }
});

test('a missing token from the Telegram client is reported as NO_TOKEN', async () => {
  const h = await make();
  try {
    const file = await h.write('mockup.png');
    const sender = createMediaSender({
      store: h.store,
      logger: silentLogger,
      clock: () => 1_000,
      telegram: {
        async sendPhoto() {
          throw Object.assign(new Error('Bot token is not configured'), { code: 'NO_TOKEN' });
        },
        async sendDocument() { throw new Error('must not send'); },
        async sendMediaGroup() { throw new Error('must not send'); },
        async sendMessage() { throw new Error('must not send'); },
      },
    });
    await assert.rejects(
      () => sender.send({ chatId: 100, images: [file], roots: [h.root] }),
      (error) => {
        assert.equal(error.code, 'NO_TOKEN');
        assert.equal(error.status, 503);
        return true;
      },
    );
  } finally {
    await h.cleanup();
  }
});
