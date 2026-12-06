'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { removeDir } = require('./helpers/remove-dir');
const {
  TypedNotifyError,
  createTypedNotifier,
  formatTypedText,
} = require('../service/lib/typed-notify');

const make = () => {
  const calls = [];
  const media = {
    async send(payload) {
      calls.push(payload);
      return { images: [], textMessageId: 10 + calls.length, bytes: 0 };
    },
  };
  const notifier = createTypedNotifier({ media, clock: () => 1_000 });
  return { calls, notifier };
};

test('started, result and question type their text', async () => {
  const h = make();
  await h.notifier.send({ chatId: 100, type: 'started', text: 'Picked up' });
  await h.notifier.send({ chatId: 100, type: 'result', text: 'Done' });
  await h.notifier.send({ chatId: 100, type: 'question', text: 'Which branch?' });
  assert.deepEqual(h.calls.map((call) => call.text), [
    '🚀 Started\n\nPicked up',
    '✅ Result\n\nDone',
    '❓ Question\n\nWhich branch?',
  ]);
});

test('an unknown type is a 400 and never reaches media', async () => {
  const h = make();
  await assert.rejects(
    () => h.notifier.send({ chatId: 100, type: 'noise', text: 'x' }),
    (error) => {
      assert.ok(error instanceof TypedNotifyError);
      assert.equal(error.status, 400);
      assert.equal(error.code, 'NOTIFY_BAD_TYPE');
      return true;
    },
  );
  assert.equal(h.calls.length, 0);
});

test('images are passed through with the typed text', async () => {
  const h = make();
  const result = await h.notifier.send({
    chatId: 100,
    type: 'result',
    text: 'Proof',
    images: ['C:\\proof.png'],
    roots: ['C:\\'],
  });
  assert.deepEqual(h.calls[0].images, ['C:\\proof.png']);
  assert.equal(h.calls[0].text, '✅ Result\n\nProof');
  assert.equal(result.type, 'result');
});

test('a requestId makes a retry idempotent after success', async () => {
  const h = make();
  const first = await h.notifier.send({ chatId: 100, type: 'result', text: 'Done', requestId: 'req-1' });
  const second = await h.notifier.send({ chatId: 100, type: 'result', text: 'Done', requestId: 'req-1' });
  assert.equal(first.duplicate, undefined);
  assert.equal(second.duplicate, true);
  assert.equal(h.calls.length, 1, 'the second request does not send again');
});

test('a failed request can be retried with the same requestId', async () => {
  let fail = true;
  const calls = [];
  const notifier = createTypedNotifier({
    media: {
      async send(payload) {
        calls.push(payload);
        if (fail) {
          fail = false;
          throw Object.assign(new Error('busy'), { code: 'MEDIA_TELEGRAM_FAILED', status: 502 });
        }
        return { images: [], textMessageId: 11, bytes: 0 };
      },
    },
  });
  await assert.rejects(() => notifier.send({ chatId: 100, type: 'result', text: 'Done', requestId: 'req-2' }), /busy/);
  const retry = await notifier.send({ chatId: 100, type: 'result', text: 'Done', requestId: 'req-2' });
  assert.equal(retry.textMessageId, 11);
  assert.equal(calls.length, 2);
});

test('requestId dedupe survives a store reload', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-notify-ledger-'));
  try {
    const firstStore = new Store({ dir, clock: () => 1_000 });
    await firstStore.load();
    const calls = [];
    const media = {
      async send(payload) {
        calls.push(payload);
        return { images: [], textMessageId: 21, bytes: 0 };
      },
    };
    const first = createTypedNotifier({ media, store: firstStore, clock: () => 1_000 });
    await first.send({ chatId: 100, type: 'result', text: 'Done', requestId: 'restart-1' });
    await firstStore.flush();

    const secondStore = new Store({ dir, clock: () => 2_000 });
    await secondStore.load();
    const second = createTypedNotifier({ media, store: secondStore, clock: () => 2_000 });
    const duplicate = await second.send({ chatId: 100, type: 'result', text: 'Done', requestId: 'restart-1' });
    assert.equal(duplicate.duplicate, true);
    assert.equal(calls.length, 1, 'the restarted service does not resend');
  } finally {
    await removeDir(dir);
  }
});

test('formatTypedText handles empty text', () => {
  assert.equal(formatTypedText('started', ''), '🚀 Started');
  assert.equal(formatTypedText('result', '  '), '✅ Result');
});
