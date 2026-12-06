'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { extractOpenUiBlocks, hasOpenUiBlocks } = require('../service/lib/openui-lang');
const { createOpenUiTelegram } = require('../service/lib/openui-telegram');

const block = (name = 'x') => `\`\`\`openui-lang\nroot = Text("${name}");\n\`\`\``;
const image = (name = 'x') => ({ buffer: Buffer.from(`png-${name}`), name: `${name}.png`, mime: 'image/png', bytes: 4 });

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

const fakeOutbound = ({ images = 1, error = false } = {}) => ({
  hasBlocks: hasOpenUiBlocks,
  strip: (text) => extractOpenUiBlocks(text).text,
  async prepare(text) {
    const extracted = extractOpenUiBlocks(text);
    if (error || !hasOpenUiBlocks(text)) return { text: extracted.text, images: [] };
    return { text: extracted.text, images: Array.from({ length: images }, (_, index) => image(`b${index}`)) };
  },
});

const make = (outbound = fakeOutbound()) => {
  const raw = fakeRaw();
  return { raw, telegram: createOpenUiTelegram({ telegram: raw, outbound }) };
};

test('a text message with a block becomes a captioned screenshot plus clean text', async () => {
  const { raw, telegram } = make();
  const text = `Hello\n${block()}\nWorld`;
  const sent = await telegram.sendMessage({ chatId: 7, text, plain: text });
  assert.equal(raw.calls.message.length, 0);
  assert.equal(raw.calls.photo.length, 1);
  assert.equal(raw.calls.photo[0].caption, 'Hello\n\nWorld');
  assert.equal(raw.calls.photo[0].captionPlain, 'Hello\n\nWorld');
  assert.equal(sent.message_id, 2);
});

test('a keyboard forces the screenshot(s) and the text into separate messages', async () => {
  const { raw, telegram } = make();
  await telegram.sendMessage({
    chatId: 7,
    text: `Hello\n${block()}`,
    plain: `Hello\n${block()}`,
    keyboard: [[{ text: 'OK', callback_data: 'ok' }]],
  });
  assert.equal(raw.calls.photo.length, 1);
  assert.equal(raw.calls.photo[0].caption, null);
  assert.equal(raw.calls.message.length, 1);
  assert.equal(raw.calls.message[0].plain, 'Hello');
  assert.deepEqual(raw.calls.message[0].keyboard, [[{ text: 'OK', callback_data: 'ok' }]]);
});

test('a render failure sends the clean text without a block image', async () => {
  const { raw, telegram } = make(fakeOutbound({ error: true }));
  await telegram.sendMessage({ chatId: 7, text: `Hello\n${block()}`, plain: `Hello\n${block()}` });
  assert.equal(raw.calls.photo.length, 0);
  assert.equal(raw.calls.message.length, 1);
  assert.equal(raw.calls.message[0].plain, 'Hello');
});

test('long text sends the screenshot album first and the text after', async () => {
  const { raw, telegram } = make(fakeOutbound({ images: 2 }));
  const long = 'x'.repeat(1_100);
  await telegram.sendMessage({ chatId: 7, text: `${long}\n${block()}`, plain: `${long}\n${block()}` });
  assert.equal(raw.calls.group.length, 1);
  assert.equal(raw.calls.group[0].photos.length, 2);
  assert.equal(raw.calls.group[0].caption, null);
  assert.equal(raw.calls.message.length, 1);
  assert.equal(raw.calls.message[0].plain.length, 1_100);
});

test('a photo caption with a block becomes an album with clean caption', async () => {
  const { raw, telegram } = make(fakeOutbound({ images: 1 }));
  const original = { kind: 'path', path: 'original.jpg', name: 'original.jpg', mime: 'image/jpeg' };
  const sent = await telegram.sendPhoto({
    chatId: 7,
    photo: original,
    caption: `Photo\n${block()}`,
    captionPlain: `Photo\n${block()}`,
  });
  assert.equal(raw.calls.group.length, 1);
  assert.equal(raw.calls.group[0].photos.length, 2);
  assert.equal(raw.calls.group[0].photos[0], original);
  assert.equal(raw.calls.group[0].caption, 'Photo');
  assert.equal(sent.message_id, 10);
});

test('a media group stays within ten items and keeps the caption on the first chunk', async () => {
  const { raw, telegram } = make(fakeOutbound({ images: 2 }));
  const photos = Array.from({ length: 9 }, (_, index) => ({ kind: 'path', path: `p${index}.jpg` }));
  await telegram.sendMediaGroup({
    chatId: 7,
    photos,
    caption: `Album\n${block()}`,
    captionPlain: `Album\n${block()}`,
  });
  assert.equal(raw.calls.group.length, 1);
  assert.equal(raw.calls.group[0].photos.length, 10);
  assert.equal(raw.calls.photo.length, 1, 'the one-image remainder uses sendPhoto');
  assert.equal(raw.calls.group[0].caption, 'Album');
  assert.equal(raw.calls.photo[0].caption, null);
});

test('a document caption with a block sends the screenshot first and the document clean', async () => {
  const { raw, telegram } = make();
  const document = { path: 'report.pdf', name: 'report.pdf', mime: 'application/pdf' };
  await telegram.sendDocument({
    chatId: 7,
    document,
    caption: `Report\n${block()}`,
    captionPlain: `Report\n${block()}`,
  });
  assert.equal(raw.calls.photo.length, 1);
  assert.equal(raw.calls.photo[0].caption, 'Report');
  assert.equal(raw.calls.document.length, 1);
  assert.equal(raw.calls.document[0].caption, null);
});

test('rich and edit paths never send the openui program as text or edit it', async () => {
  const { raw, telegram } = make();
  await telegram.sendRichMessage({ chatId: 7, rich: { markdown: `Rich\n${block()}` } });
  assert.equal(raw.calls.rich.length, 0);
  assert.equal(raw.calls.photo.length, 1);
  assert.equal(raw.calls.message.length, 1);
  assert.equal(raw.calls.message[0].plain, 'Rich');

  await telegram.editMessageText({ chatId: 7, messageId: 9, text: `Edit\n${block()}`, plain: `Edit\n${block()}` });
  assert.equal(raw.calls.edit.length, 0);
  assert.equal(raw.calls.photo.length, 2, 'the edit becomes a screenshot');
  assert.equal(raw.calls.photo[1].caption, 'Edit');
  assert.equal(raw.calls.message.length, 1);
});

test('a rich reply longer than one message is split after the screenshot', async () => {
  const { raw, telegram } = make();
  const long = 'word '.repeat(1_000);
  await telegram.sendRichMessage({
    chatId: 7,
    rich: { markdown: `${long}\n${block()}` },
    keyboard: [[{ text: 'OK', callback_data: 'ok' }]],
  });
  assert.equal(raw.calls.photo.length, 1);
  assert.equal(raw.calls.message.length, 2);
  assert.ok(raw.calls.message[0].plain.length <= 4096);
  assert.ok(raw.calls.message[1].plain.length <= 4096);
  assert.equal(raw.calls.message[0].keyboard, null);
  assert.deepEqual(raw.calls.message[1].keyboard, [[{ text: 'OK', callback_data: 'ok' }]]);
});

test('a block in plain-only input still renders and keeps the clean text', async () => {
  const { raw, telegram } = make();
  await telegram.sendMessage({ chatId: 7, plain: `Hello\n${block()}` });
  assert.equal(raw.calls.photo.length, 1);
  assert.equal(raw.calls.photo[0].caption, 'Hello');
  assert.equal(raw.calls.message.length, 0);
});

test('a block-only reply keeps its keyboard in a small follow-up message', async () => {
  const { raw, telegram } = make(fakeOutbound({ images: 1 }));
  const keyboard = [[{ text: 'Allow', callback_data: 'allow' }]];
  const text = block('keyboard-only');
  await telegram.sendMessage({ chatId: 7, text, plain: text, keyboard });
  assert.equal(raw.calls.photo.length, 1);
  assert.equal(raw.calls.photo[0].caption, null);
  assert.equal(raw.calls.message.length, 1);
  assert.equal(raw.calls.message[0].plain, 'Choose an option below.');
  assert.deepEqual(raw.calls.message[0].keyboard, keyboard);
});

test('an ordinary edit still receives its timeoutMs', async () => {
  const { raw, telegram } = make();
  await telegram.editMessageText({
    chatId: 7,
    messageId: 9,
    text: 'plain',
    plain: 'plain',
    timeoutMs: 1_234,
  });
  assert.equal(raw.calls.edit.length, 1);
  assert.equal(raw.calls.edit[0].timeoutMs, 1_234);
});

test('messages without a block pass through untouched', async () => {
  const { raw, telegram } = make();
  const payload = { chatId: 7, text: 'plain', plain: 'plain' };
  await telegram.sendMessage(payload);
  assert.deepEqual(raw.calls.message, [payload]);
});
