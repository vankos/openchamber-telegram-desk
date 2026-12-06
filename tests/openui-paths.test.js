'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { createOutbox } = require('../service/lib/outbox');
const { createMediaSender } = require('../service/lib/media-out');
const { createTypedNotifier } = require('../service/lib/typed-notify');
const { formatTurnFinished } = require('../service/lib/format');
const { createOpenUiOutbound } = require('../service/lib/openui-outbound');
const { createOpenUiTelegram } = require('../service/lib/openui-telegram');
const { silentLogger } = require('../service/lib/log');

const BLOCK = '```openui-lang\nroot = Card("Live", [Text("ok")])\n```';
const ANSWER = `Release\n${BLOCK}`;

const image = () => ({ buffer: Buffer.from('fake-png'), width: 720, height: 100 });

const fakeRaw = () => {
  const calls = { message: [], photo: [], group: [], document: [], rich: [], edit: [] };
  return {
    calls,
    async sendMessage(payload) { calls.message.push(payload); return { message_id: 1 }; },
    async sendPhoto(payload) { calls.photo.push(payload); return { message_id: 2 }; },
    async sendMediaGroup(payload) { calls.group.push(payload); return payload.photos.map((_, index) => ({ message_id: 10 + index })); },
    async sendDocument(payload) { calls.document.push(payload); return { message_id: 3 }; },
    async sendRichMessage(payload) { calls.rich.push(payload); return { message_id: 4 }; },
    async editMessageText(payload) { calls.edit.push(payload); return true; },
  };
};

const makeStack = async ({ renderer = async () => image() } = {}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-openui-'));
  const store = new Store({ dir, clock: () => 1_000_000, logger: silentLogger });
  await store.load();
  const raw = fakeRaw();
  const outbound = createOpenUiOutbound({ renderer, logger: silentLogger });
  const telegram = createOpenUiTelegram({ telegram: raw, outbound });
  const outbox = createOutbox({ store, telegram, logger: silentLogger, clock: () => 1_000_000 });
  const media = createMediaSender({ telegram, store, logger: silentLogger, clock: () => 1_000_000 });
  const typedNotify = createTypedNotifier({ media, store, logger: silentLogger, clock: () => 1_000_000 });
  return { dir, store, raw, outbox, media, typedNotify };
};

const assertNoProgram = (calls) => {
  assert.doesNotMatch(JSON.stringify(calls), /openui-lang/);
};

test('the result/outbox rich path drops rich and sends the block as a screenshot', async () => {
  const h = await makeStack();
  h.outbox.enqueue({
    chatId: 100,
    kind: 'finish',
    sessionId: 'ses_1',
    sessionTitle: 'Fix',
    text: `<b>Release</b>\n${BLOCK}`,
    plain: ANSWER,
    parts: [{ text: `<b>Release</b>\n${BLOCK}`, plain: ANSWER }],
    rich: { markdown: `**Release**\n${BLOCK}` },
  });
  await h.outbox.drain();
  assert.equal(h.raw.calls.rich.length, 0);
  assert.equal(h.raw.calls.photo.length, 1);
  assert.equal(h.raw.calls.photo[0].captionPlain, 'Release');
  assert.equal(h.raw.calls.message.length, 0);
  assertNoProgram(h.raw.calls);
  assert.equal(h.store.state.outbox.length, 0);
});

test('a started/result/question typed notify renders every block', async () => {
  const h = await makeStack();
  for (const type of ['started', 'result', 'question']) {
    await h.typedNotify.send({
      chatId: 100,
      type,
      text: `Step ${type}\n${BLOCK}`,
      roots: [os.tmpdir()],
    });
  }
  assert.equal(h.raw.calls.photo.length, 3);
  for (const call of h.raw.calls.photo) {
    assert.match(call.captionPlain, /Step (started|result|question)/);
  }
  assertNoProgram(h.raw.calls);
});

test('a question or permission card keeps its keyboard on the clean text', async () => {
  const h = await makeStack();
  const keyboard = [[{ text: 'Allow', callback_data: 'allow' }]];
  h.outbox.enqueue({
    chatId: 100,
    kind: 'permission',
    sessionId: 'ses_1',
    parts: [{ text: `Approve?\n${BLOCK}`, plain: `Approve?\n${BLOCK}` }],
    keyboard,
  });
  await h.outbox.drain();
  assert.equal(h.raw.calls.photo.length, 1);
  assert.equal(h.raw.calls.photo[0].caption, null);
  assert.equal(h.raw.calls.message.length, 1);
  assert.equal(h.raw.calls.message[0].plain, 'Approve?');
  assert.deepEqual(h.raw.calls.message[0].keyboard, keyboard);
  assertNoProgram(h.raw.calls);
});

test('a finished reply with photos and a block becomes an album with the clean caption', async () => {
  const h = await makeStack();
  h.outbox.enqueue({
    chatId: 100,
    kind: 'finish',
    sessionId: 'ses_1',
    photos: [{ kind: 'path', path: 'photo.jpg', name: 'photo.jpg', mime: 'image/jpeg' }],
    caption: `Album\n${BLOCK}`,
    captionPlain: `Album\n${BLOCK}`,
    text: `Album\n${BLOCK}`,
    plain: `Album\n${BLOCK}`,
  });
  await h.outbox.drain();
  assert.equal(h.raw.calls.group.length, 1);
  assert.equal(h.raw.calls.group[0].photos.length, 2);
  assert.equal(h.raw.calls.group[0].captionPlain, 'Album');
  assert.equal(h.raw.calls.message.length, 0);
  assertNoProgram(h.raw.calls);
});

test('a block larger than a Telegram part survives the outbox split without leaking', async () => {
  const h = await makeStack();
  const program = `root = Text("${'x'.repeat(4200)}")`;
  const reply = `Before\n\`\`\`openui-lang\n${program}\n\`\`\`\nAfter`;
  const card = formatTurnFinished({ sessionTitle: 'Split proof', reply, replyTruncated: false });
  h.outbox.enqueue({
    chatId: 100,
    kind: 'finish',
    sessionId: 'ses_1',
    sessionTitle: 'Split proof',
    text: card.parts[0].text,
    plain: card.parts[0].plain,
    parts: card.parts,
    rich: card.rich,
  });
  await h.outbox.drain();
  assert.equal(h.raw.calls.photo.length, 1, 'the oversized block becomes one screenshot');
  assertNoProgram(h.raw.calls);
  assert.doesNotMatch(JSON.stringify(h.raw.calls), /root = Text/);
  const delivered = [
    ...h.raw.calls.message.map((message) => message.plain),
    ...h.raw.calls.photo.map((photo) => photo.captionPlain),
  ].filter(Boolean).join('\n');
  assert.match(delivered, /Before/);
  assert.match(delivered, /After/);
  assert.equal(h.store.state.outbox.length, 0);
});

test('an unterminated fence is stripped through the outbox split', async () => {
  const h = await makeStack();
  const program = `root = Text("${'y'.repeat(500)}")`;
  const reply = `Before\n\`\`\`openui-lang\n${program}`;
  const card = formatTurnFinished({ sessionTitle: 'Unclosed', reply, replyTruncated: false });
  h.outbox.enqueue({
    chatId: 100,
    kind: 'event',
    sessionId: 'ses_1',
    parts: card.parts,
    text: card.parts[0].text,
    plain: card.parts[0].plain,
  });
  await h.outbox.drain();
  assert.equal(h.raw.calls.photo.length, 1);
  assertNoProgram(h.raw.calls);
  assert.doesNotMatch(JSON.stringify(h.raw.calls), /root = Text/);
  assert.match(JSON.stringify(h.raw.calls), /Before/);
});

test('a renderer failure still delivers the clean text and never the program', async () => {
  const h = await makeStack({
    renderer: async () => { throw new Error('Chrome is unavailable'); },
  });
  h.outbox.enqueue({
    chatId: 100,
    kind: 'event',
    sessionId: 'ses_1',
    parts: [{ text: `Heads up\n${BLOCK}`, plain: `Heads up\n${BLOCK}` }],
  });
  await h.outbox.drain();
  assert.equal(h.raw.calls.photo.length, 0);
  assert.equal(h.raw.calls.message.length, 1);
  assert.equal(h.raw.calls.message[0].plain, 'Heads up');
  assertNoProgram(h.raw.calls);
  assert.equal(h.store.state.outbox.length, 0);
});
