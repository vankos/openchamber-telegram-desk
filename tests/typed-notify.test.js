'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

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

test('formatTypedText handles empty text', () => {
  assert.equal(formatTypedText('started', ''), '🚀 Started');
  assert.equal(formatTypedText('result', '  '), '✅ Result');
});
