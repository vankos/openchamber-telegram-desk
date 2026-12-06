'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { createOutbox } = require('../service/lib/outbox');
const { silentLogger } = require('../service/lib/log');
const { removeDir } = require('./helpers/remove-dir');

const photo = (name) => ({ kind: 'path', path: `C:\\temp\\opencode\\${name}`, name, mime: 'image/png' });

const make = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-outbox-media-'));
  let now = 1_000_000;
  const clock = () => now;
  const store = new Store({ dir, clock, logger: silentLogger });
  await store.load();
  const calls = { photo: [], group: [], message: [] };
  let nextId = 100;
  const telegram = {
    async sendPhoto(payload) {
      calls.photo.push(payload);
      nextId += 1;
      return { message_id: nextId };
    },
    async sendMediaGroup(payload) {
      calls.group.push(payload);
      const start = nextId + 1;
      nextId += payload.photos.length;
      return payload.photos.map((_, index) => ({ message_id: start + index }));
    },
    async sendMessage(payload) {
      calls.message.push(payload);
      nextId += 1;
      return { message_id: nextId };
    },
  };
  const outbox = createOutbox({ store, telegram, logger: silentLogger, clock, isChatAllowed: () => true });
  return {
    dir,
    store,
    outbox,
    calls,
    advance: (ms) => { now += ms; },
    cleanup: async () => removeDir(dir, { store }),
  };
};

test('one image with a short text becomes one captioned photo', async () => {
  const h = await make();
  try {
    h.outbox.enqueue({
      id: 'ob_single',
      chatId: 100,
      photos: [photo('one.png')],
      caption: '<b>✅ Fix finished.</b>\nProof',
      captionPlain: '✅ Fix finished.\nProof',
      text: '<b>✅ Fix finished.</b>\nProof',
      plain: '✅ Fix finished.\nProof',
      sessionId: 'ses_lead',
      sessionTitle: 'Lead',
      kind: 'finish',
    });
    await h.outbox.drain();
    assert.equal(h.calls.photo.length, 1);
    assert.equal(h.calls.group.length, 0);
    assert.equal(h.calls.message.length, 0, 'the caption replaces the separate text');
    assert.equal(h.calls.photo[0].chatId, 100);
    assert.match(h.calls.photo[0].caption, /Fix finished/);
    assert.equal(h.store.messageRoute(100, 101).sessionId, 'ses_lead');
    assert.equal(h.store.state.outbox.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('two images become one media group and every message keeps the session route', async () => {
  const h = await make();
  try {
    h.outbox.enqueue({
      id: 'ob_album',
      chatId: 100,
      photos: [photo('one.png'), photo('two.png')],
      caption: 'Album caption',
      captionPlain: 'Album caption',
      sessionId: 'ses_lead',
      kind: 'finish',
    });
    await h.outbox.drain();
    assert.equal(h.calls.group.length, 1);
    assert.equal(h.calls.photo.length, 0);
    assert.equal(h.calls.group[0].photos.length, 2);
    assert.equal(h.calls.group[0].caption, 'Album caption');
    assert.equal(h.store.messageRoute(100, 101).sessionId, 'ses_lead');
    assert.equal(h.store.messageRoute(100, 102).sessionId, 'ses_lead');
  } finally {
    await h.cleanup();
  }
});

test('more than ten images split into albums and only the first carries the caption', async () => {
  const h = await make();
  try {
    const photos = Array.from({ length: 12 }, (_, index) => photo(`p${index}.png`));
    h.outbox.enqueue({
      id: 'ob_many',
      chatId: 100,
      photos,
      caption: 'Many',
      captionPlain: 'Many',
      kind: 'finish',
    });
    await h.outbox.drain();
    assert.deepEqual(h.calls.group.map((call) => call.photos.length), [10, 2]);
    assert.equal(h.calls.group[0].caption, 'Many');
    assert.equal(h.calls.group[1].caption, null);
    assert.equal(h.calls.photo.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('photos with no caption or text complete after the media without an empty message', async () => {
  const h = await make();
  try {
    h.outbox.enqueue({
      id: 'ob_image_only',
      chatId: 100,
      photos: [photo('one.png')],
      text: '',
      plain: null,
      kind: 'finish',
    });
    await h.outbox.drain();
    assert.equal(h.calls.photo.length, 1);
    assert.equal(h.calls.photo[0].caption, null);
    assert.equal(h.calls.message.length, 0, 'no empty text call follows the photo');
    assert.equal(h.store.state.outbox.length, 0);
  } finally {
    await h.cleanup();
  }
});

test('a text too long for a caption is sent after the photos', async () => {
  const h = await make();
  try {
    h.outbox.enqueue({
      id: 'ob_split',
      chatId: 100,
      photos: [photo('one.png')],
      parts: [
        { text: 'A very long report', plain: 'A very long report' },
        { text: 'second part', plain: 'second part' },
      ],
      kind: 'finish',
    });
    await h.outbox.drain();
    assert.equal(h.calls.photo.length, 1);
    assert.equal(h.calls.photo[0].caption, null);
    assert.equal(h.calls.message.length, 2);
    assert.match(h.calls.message[0].text, /very long report/);
  } finally {
    await h.cleanup();
  }
});

test('a transient text failure does not re-upload the album', async () => {
  const h = await make();
  try {
    let failOnce = true;
    const telegram = {
      async sendPhoto(payload) { h.calls.photo.push(payload); return { message_id: 1 }; },
      async sendMediaGroup(payload) { h.calls.group.push(payload); return payload.photos.map((_, index) => ({ message_id: 10 + index })); },
      async sendMessage(payload) {
        h.calls.message.push(payload);
        if (failOnce) {
          failOnce = false;
          throw Object.assign(new Error('flood'), { transient: true, retryAfter: 1 });
        }
        return { message_id: 50 };
      },
    };
    const outbox = createOutbox({ store: h.store, telegram, logger: silentLogger, clock: () => 1_000_000, isChatAllowed: () => true });
    outbox.enqueue({
      id: 'ob_retry',
      chatId: 100,
      photos: [photo('one.png'), photo('two.png')],
      parts: [{ text: 'text after album', plain: 'text after album' }],
      kind: 'finish',
    });
    await outbox.drain();
    assert.equal(h.calls.group.length, 1);
    assert.equal(h.calls.message.length, 1);
    assert.equal(h.store.state.outbox[0].sentMedia, true);

    h.store.state.outbox[0].nextAt = 0;
    await outbox.drain();
    assert.equal(h.calls.group.length, 1, 'the album is not uploaded twice');
    assert.equal(h.calls.message.length, 2);
    assert.equal(h.store.state.outbox.length, 0);
  } finally {
    await h.cleanup();
  }
});
