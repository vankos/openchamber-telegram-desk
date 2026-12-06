'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createTelegramClient, TelegramError } = require('../service/lib/telegram');

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

const makeClient = (handler, options = {}) => {
  const calls = [];
  const delays = [];
  const client = createTelegramClient({
    token: TOKEN,
    apiBase: 'https://telegram.test',
    fetchImpl: async (url, fetchOptions) => {
      calls.push({ url, options: fetchOptions });
      return handler(url, fetchOptions, calls.length);
    },
    sleepImpl: async (ms) => {
      delays.push(ms);
    },
    ...options,
  });
  return { client, calls, delays };
};

test('getMe and sendMessage use the bot URL and JSON body', async () => {
  const { client, calls } = makeClient(async (url) => {
    if (url.includes('/getMe')) return jsonResponse({ ok: true, result: { id: 1, username: 'desk_bot' } });
    return jsonResponse({ ok: true, result: { message_id: 77, chat: { id: 5 } } });
  });
  assert.equal((await client.getMe()).username, 'desk_bot');
  const sent = await client.sendMessage({
    chatId: 5,
    text: '<b>Hello</b>',
    plain: 'Hello',
    keyboard: [[{ text: 'Yes', callback_data: 'td1:q:ab12cd34ef' }]],
    replyToMessageId: 10,
  });
  assert.equal(sent.message_id, 77);
  assert.match(calls[1].url, /\/bot123456:/);
  const body = JSON.parse(calls[1].options.body);
  assert.equal(body.chat_id, 5);
  assert.equal(body.parse_mode, 'HTML');
  assert.deepEqual(body.reply_parameters, { message_id: 10, allow_sending_without_reply: true });
  assert.equal(body.reply_markup.inline_keyboard[0][0].text, 'Yes');
});

test('sendRichMessage sends the rich payload with reply and silence flags', async () => {
  const { client, calls } = makeClient(async () => jsonResponse({ ok: true, result: { message_id: 88 } }));
  await client.sendRichMessage({
    chatId: 5,
    rich: { markdown: '**Hi**' },
    replyToMessageId: 10,
    disableNotification: true,
  });
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.chat_id, 5);
  assert.deepEqual(body.rich_message, { markdown: '**Hi**' });
  assert.deepEqual(body.reply_parameters, { message_id: 10, allow_sending_without_reply: true });
  assert.equal(body.disable_notification, true);
  assert.match(calls[0].url, /\/sendRichMessage$/);
});

test('falls back to plain text when Telegram rejects HTML entities', async () => {
  const { client, calls } = makeClient(async (url, options, count) => {
    if (count === 1) return jsonResponse({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, 400);
    return jsonResponse({ ok: true, result: { message_id: 2 } });
  });
  const sent = await client.sendMessage({ chatId: 1, text: '<b>broken', plain: 'broken' });
  assert.equal(sent.message_id, 2);
  const fallback = JSON.parse(calls[1].options.body);
  assert.equal(fallback.text, 'broken');
  assert.equal(fallback.parse_mode, undefined);
});

test('429 remains transient and exposes retry_after', async () => {
  const { client } = makeClient(async () => jsonResponse({
    ok: false,
    error_code: 429,
    description: 'Too Many Requests: retry after 7',
    parameters: { retry_after: 7 },
  }, 429));
  await assert.rejects(
    () => client.sendMessage({ chatId: 1, text: 'x' }),
    (error) => {
      assert.ok(error instanceof TelegramError);
      assert.equal(error.transient, true);
      assert.equal(error.retryAfter, 7);
      assert.ok(!error.message.includes(TOKEN));
      return true;
    },
  );
});

test('network errors are transient and never include the token', async () => {
  const { client } = makeClient(async () => {
    throw new Error(`connection to ${TOKEN} failed`);
  });
  await assert.rejects(
    () => client.getUpdates({ offset: 5 }),
    (error) => {
      assert.equal(error.transient, true);
      assert.ok(!error.message.includes(TOKEN));
      return true;
    },
  );
});

test('getUpdates sends offset, timeout and allowed updates', async () => {
  const { client, calls } = makeClient(async () => jsonResponse({ ok: true, result: [] }));
  const updates = await client.getUpdates({ offset: 12, timeout: 5 });
  assert.deepEqual(updates, []);
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.offset, 12);
  assert.equal(body.timeout, 5);
  assert.deepEqual(body.allowed_updates, ['message', 'callback_query', 'message_reaction']);
});

test('answerCallbackQuery sends the query id and a short text', async () => {
  const { client, calls } = makeClient(async () => jsonResponse({ ok: true, result: true }));
  await client.answerCallbackQuery({ callbackQueryId: 'cb-1', text: 'Not allowed' });
  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.callback_query_id, 'cb-1');
  assert.equal(body.text, 'Not allowed');
});

test('getFile and downloadFile fetch a voice note with the bot token in the URL', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4]);
  const { client, calls } = makeClient(async (url) => {
    if (url.includes('/getFile')) {
      return jsonResponse({ ok: true, result: { file_id: 'voice_1', file_path: 'voice/file_1.oga' } });
    }
    return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
  });

  const file = await client.getFile('voice_1');
  assert.equal(file.file_path, 'voice/file_1.oga');
  assert.equal(JSON.parse(calls[0].options.body).file_id, 'voice_1');

  const buffer = await client.downloadFile(file.file_path);
  assert.deepEqual([...buffer], [1, 2, 3, 4]);
  assert.match(calls[1].url, /\/file\/bot123456:[^/]+\/voice\/file_1\.oga$/);
});

test('downloadFile retries a transient network error and succeeds', async () => {
  const bytes = new Uint8Array([7, 8]);
  const { client, calls, delays } = makeClient(async (url, options, count) => {
    if (count === 1) throw new Error(`connect ECONNRESET ${TOKEN}`);
    return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
  });

  const buffer = await client.downloadFile('voice/file_1.oga');
  assert.deepEqual([...buffer], [7, 8]);
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [1000]);
});

test('downloadFile honors Retry-After on a 429 and retries', async () => {
  const { client, calls, delays } = makeClient(async (url, options, count) => {
    if (count === 1) return new Response('', { status: 429, headers: { 'retry-after': '2' } });
    return new Response(new Uint8Array([1]), { status: 200, headers: { 'content-length': '1' } });
  });

  const buffer = await client.downloadFile('voice/file_1.oga');
  assert.deepEqual([...buffer], [1]);
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [2000]);
});

test('downloadFile stops after the retry limit and keeps the transient cause', async () => {
  const { client, calls, delays } = makeClient(async () => {
    throw new Error(`network down ${TOKEN}`);
  });

  await assert.rejects(
    () => client.downloadFile('voice/file_1.oga'),
    (error) => {
      assert.equal(error.transient, true);
      assert.ok(!error.message.includes(TOKEN));
      return true;
    },
  );
  assert.equal(calls.length, 3);
  assert.deepEqual(delays, [1000, 2000]);
});

test('downloadFile does not retry a 4xx', async () => {
  const { client, calls, delays } = makeClient(async () => new Response('', { status: 404 }));
  await assert.rejects(
    () => client.downloadFile('voice/file_1.oga'),
    (error) => {
      assert.equal(error.code, 404);
      assert.equal(error.transient, false);
      return true;
    },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(delays, []);
});

test('downloadFile and getFile never retry BAD_PATH or NO_TOKEN', async () => {
  const { client, calls } = makeClient(async () => {
    throw new Error('must not fetch');
  });
  await assert.rejects(
    () => client.downloadFile('../voice/file_1.oga'),
    (error) => {
      assert.equal(error.code, 'BAD_PATH');
      return true;
    },
  );
  assert.equal(calls.length, 0);

  const noToken = makeClient(async () => {
    throw new Error('must not fetch');
  }, { token: null });
  await assert.rejects(
    () => noToken.client.downloadFile('voice/file_1.oga'),
    (error) => {
      assert.equal(error.code, 'NO_TOKEN');
      return true;
    },
  );
  await assert.rejects(
    () => noToken.client.getFile('voice_1'),
    (error) => {
      assert.equal(error.code, 'NO_TOKEN');
      return true;
    },
  );
  assert.equal(noToken.calls.length, 0);
});

test('getFile retries a transient Telegram error and succeeds', async () => {
  const { client, calls, delays } = makeClient(async (url, options, count) => {
    if (count === 1) return jsonResponse({ ok: false, error_code: 500, description: 'Internal Server Error' }, 500);
    return jsonResponse({ ok: true, result: { file_id: 'voice_1', file_path: 'voice/file_1.oga' } });
  });

  const file = await client.getFile('voice_1');
  assert.equal(file.file_path, 'voice/file_1.oga');
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [1000]);
});

test('getFile uses retry_after on a 429 and does not retry a 400', async () => {
  const { client, calls, delays } = makeClient(async (url, options, count) => {
    if (count === 1) {
      return jsonResponse({
        ok: false,
        error_code: 429,
        description: 'Too Many Requests: retry after 3',
        parameters: { retry_after: 3 },
      }, 429);
    }
    return jsonResponse({ ok: true, result: { file_id: 'voice_1', file_path: 'voice/file_1.oga' } });
  });

  await client.getFile('voice_1');
  assert.equal(calls.length, 2);
  assert.deepEqual(delays, [3000]);

  const bad = makeClient(async () => jsonResponse({
    ok: false,
    error_code: 400,
    description: 'Bad Request: invalid file_id',
  }, 400));
  await assert.rejects(
    () => bad.client.getFile('voice_1'),
    (error) => {
      assert.equal(error.code, 400);
      assert.equal(error.transient, false);
      return true;
    },
  );
  assert.equal(bad.calls.length, 1);
  assert.deepEqual(bad.delays, []);
});

test('downloadFile refuses an oversized voice note and never leaks the token', async () => {
  const { client, calls } = makeClient(async () => new Response(new Uint8Array(16), {
    status: 200,
    headers: { 'content-length': '16' },
  }));
  await assert.rejects(
    () => client.downloadFile('voice/big.oga', { maxBytes: 8 }),
    (error) => {
      assert.equal(error.code, 'TOO_LARGE');
      assert.ok(!error.message.includes(TOKEN));
      return true;
    },
  );
  assert.equal(calls.length, 1, 'TOO_LARGE must not be retried');

  const { client: failing } = makeClient(async () => {
    throw new Error('network down');
  });
  await assert.rejects(
    () => failing.downloadFile('voice/file_1.oga'),
    (error) => {
      assert.equal(error.transient, true);
      assert.ok(!error.message.includes(TOKEN));
      return true;
    },
  );
});

test('editMessageText treats not-modified as a no-op', async () => {
  let count = 0;
  const { client } = makeClient(async () => {
    count += 1;
    if (count === 1) {
      return jsonResponse({ ok: false, error_code: 400, description: 'Bad Request: message is not modified' }, 400);
    }
    return jsonResponse({ ok: true, result: true });
  });
  const result = await client.editMessageText({ chatId: 1, messageId: 2, text: 'x' });
  assert.equal(result, null);
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

test('sendPhoto uploads a local file as multipart with the caption and reply', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-photo-'));
  const file = path.join(dir, 'proof.png');
  fs.writeFileSync(file, PNG);
  try {
    const { client, calls } = makeClient(async () => jsonResponse({ ok: true, result: { message_id: 9 } }));
    const sent = await client.sendPhoto({
      chatId: 5,
      photo: { kind: 'path', path: file, name: 'proof.png', mime: 'image/png' },
      caption: '<b>Proof</b>',
      captionPlain: 'Proof',
      replyToMessageId: 10,
      disableNotification: true,
    });
    assert.equal(sent.message_id, 9);
    const form = calls[0].options.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get('chat_id'), '5');
    assert.equal(form.get('caption'), '<b>Proof</b>');
    assert.equal(form.get('parse_mode'), 'HTML');
    assert.equal(form.get('disable_notification'), 'true');
    assert.deepEqual(JSON.parse(form.get('reply_parameters')), { message_id: 10, allow_sending_without_reply: true });
    const uploaded = form.get('photo');
    assert.ok(uploaded instanceof Blob);
    assert.equal(uploaded.size, PNG.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sendPhoto accepts an https URL and falls back to a plain caption', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-photo-url-'));
  const file = path.join(dir, 'proof.png');
  fs.writeFileSync(file, PNG);
  try {
    let count = 0;
    const { client, calls } = makeClient(async () => {
      count += 1;
      if (count === 1) return jsonResponse({ ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, 400);
      return jsonResponse({ ok: true, result: { message_id: 3 } });
    });
    await client.sendPhoto({
      chatId: 5,
      photo: { kind: 'url', url: 'https://example.com/proof.png' },
      caption: '<b>broken',
      captionPlain: 'Proof',
    });
    assert.equal(calls[0].options.body.get('photo'), 'https://example.com/proof.png');
    const fallback = calls[1].options.body;
    assert.equal(fallback.get('caption'), 'Proof');
    assert.equal(fallback.get('parse_mode'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sendMediaGroup attaches local photos and puts the caption on the first item', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-album-'));
  const first = path.join(dir, 'one.png');
  const second = path.join(dir, 'two.png');
  fs.writeFileSync(first, PNG);
  fs.writeFileSync(second, PNG);
  try {
    const { client, calls } = makeClient(async () => jsonResponse({
      ok: true,
      result: [{ message_id: 11 }, { message_id: 12 }],
    }));
    const sent = await client.sendMediaGroup({
      chatId: 5,
      photos: [
        { kind: 'path', path: first, name: 'one.png', mime: 'image/png' },
        { kind: 'path', path: second, name: 'two.png', mime: 'image/png' },
      ],
      caption: 'Both proofs',
      captionPlain: 'Both proofs',
    });
    assert.deepEqual(sent.map((message) => message.message_id), [11, 12]);
    const form = calls[0].options.body;
    const media = JSON.parse(form.get('media'));
    assert.deepEqual(media[0], { type: 'photo', media: 'attach://photo_0', caption: 'Both proofs', parse_mode: 'HTML' });
    assert.deepEqual(media[1], { type: 'photo', media: 'attach://photo_1' });
    assert.ok(form.get('photo_0') instanceof Blob);
    assert.ok(form.get('photo_1') instanceof Blob);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sendDocument uploads a local file as multipart with the caption', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-document-'));
  const file = path.join(dir, 'mockup.pdf');
  fs.writeFileSync(file, Buffer.from('%PDF-1.4 test'));
  try {
    const { client, calls } = makeClient(async () => jsonResponse({ ok: true, result: { message_id: 19 } }));
    const sent = await client.sendDocument({
      chatId: 5,
      document: { kind: 'path', path: file, name: 'mockup.pdf', mime: 'application/pdf' },
      caption: '<b>Mockup</b>',
      captionPlain: 'Mockup',
    });
    assert.equal(sent.message_id, 19);
    const form = calls[0].options.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get('document') instanceof Blob, true);
    assert.equal(form.get('caption'), '<b>Mockup</b>');
    assert.equal(form.get('parse_mode'), 'HTML');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('sendMediaGroup marks a document item when asDocument is set', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-album-document-'));
  const first = path.join(dir, 'one.png');
  const second = path.join(dir, 'two.pdf');
  fs.writeFileSync(first, PNG);
  fs.writeFileSync(second, Buffer.from('%PDF-1.4 test'));
  try {
    const { client, calls } = makeClient(async () => jsonResponse({
      ok: true,
      result: [{ message_id: 21 }, { message_id: 22 }],
    }));
    await client.sendMediaGroup({
      chatId: 5,
      photos: [
        { kind: 'path', path: first, name: 'one.png', mime: 'image/png' },
        { kind: 'path', path: second, name: 'two.pdf', mime: 'application/pdf', asDocument: true },
      ],
    });
    const media = JSON.parse(calls[0].options.body.get('media'));
    assert.equal(media[0].type, 'photo');
    assert.equal(media[1].type, 'document');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a 429 on a photo upload stays transient with retry_after', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telegram-photo-429-'));
  const file = path.join(dir, 'proof.png');
  fs.writeFileSync(file, PNG);
  try {
    const { client } = makeClient(async () => jsonResponse({
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry later',
      parameters: { retry_after: 7 },
    }, 429));
    await assert.rejects(
      () => client.sendPhoto({ chatId: 5, photo: { kind: 'path', path: file, name: 'proof.png', mime: 'image/png' } }),
      (error) => {
        assert.equal(error.transient, true);
        assert.equal(error.retryAfter, 7);
        assert.equal(error.code, 429);
        return true;
      },
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
