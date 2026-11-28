'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

const { createPhotoSender, PhotoError } = require('../service/lib/photos');
const { silentLogger } = require('../service/lib/log');

const APP = 'http://app.test';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

const json = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

const makeTelegram = () => {
  const calls = [];
  return {
    calls,
    async getFile(fileId) {
      calls.push(['getFile', fileId]);
      return { file_path: 'photos/file.jpg' };
    },
    async downloadFile(filePath, options) {
      calls.push(['downloadFile', filePath, options]);
      return PNG;
    },
  };
};

const makeFetch = ({ promptStatus = 200, firstPromptStatus = null } = {}) => {
  const calls = [];
  let promptCalls = 0;
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/api/session/ses_lead')) {
      return json({ data: { location: { directory: 'C:\\repo' } } });
    }
    if (url.includes('/prompt')) {
      promptCalls += 1;
      const status = firstPromptStatus !== null && promptCalls === 1 ? firstPromptStatus : promptStatus;
      return json(status === 200 ? { data: { id: 'msg_1' } } : { error: 'refused' }, status);
    }
    return json({ error: 'not found' }, 404);
  };
  return { fetchImpl, calls };
};

const makeSender = async (options = {}) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-photo-'));
  const telegram = makeTelegram();
  const fetcher = makeFetch(options);
  const sender = createPhotoSender({
    telegram,
    dataDir,
    appBase: APP,
    fetchImpl: fetcher.fetchImpl,
    logger: silentLogger,
    clock: () => 1_000,
    ...options.sender,
  });
  return { dataDir, telegram, fetcher, sender };
};

test('a photo is stored under the data dir and sent through the app prompt files', async () => {
  const h = await makeSender();
  const result = await h.sender.sendPhoto({
    sessionId: 'ses_lead',
    media: { kind: 'photo', fileId: 'photo_1', mime: 'image/jpeg', name: 'photo.jpg', size: PNG.length },
    caption: 'Look at this',
  });
  assert.equal(result.text, 'Look at this');
  assert.deepEqual(h.telegram.calls[0], ['getFile', 'photo_1']);
  assert.deepEqual(h.telegram.calls[1], ['downloadFile', 'photos/file.jpg', { maxBytes: 10 * 1024 * 1024 }]);

  const promptCall = h.fetcher.calls.find((call) => call.url.includes('/prompt'));
  assert.ok(promptCall);
  const url = new URL(promptCall.url);
  assert.equal(url.pathname, '/api/session/ses_lead/prompt');
  assert.equal(url.searchParams.get('directory'), 'C:\\repo');
  assert.equal(promptCall.options.headers['x-opencode-directory'], 'C:\\repo');
  const body = JSON.parse(promptCall.options.body);
  assert.equal(body.text, 'Look at this');
  assert.equal(body.files.length, 1);
  assert.equal(body.files[0].name, 'photo.jpg');
  assert.ok(body.files[0].uri.startsWith('file:'));
  const stored = fileURLToPath(body.files[0].uri);
  assert.ok(stored.startsWith(path.join(h.dataDir, 'media')));
  assert.deepEqual([...await fs.readFile(stored)], [...PNG]);
  await fs.rm(h.dataDir, { recursive: true, force: true });
});

test('an album item without a caption gets the album default and a document keeps its name', async () => {
  const h = await makeSender();
  const album = await h.sender.sendPhoto({
    sessionId: 'ses_lead',
    media: { kind: 'photo', fileId: 'photo_2', mime: 'image/jpeg', name: 'photo.jpg' },
    album: true,
  });
  assert.equal(album.text, 'Photo from a Telegram album.');
  const prompt = h.fetcher.calls.find((call) => call.url.includes('/prompt'));
  assert.equal(JSON.parse(prompt.options.body).text, 'Photo from a Telegram album.');

  const document = await h.sender.sendPhoto({
    sessionId: 'ses_lead',
    media: { kind: 'document', fileId: 'doc_1', mime: 'image/png', name: 'scan.png' },
    caption: 'The scan',
  });
  assert.equal(document.name, 'scan.png');
  const documentPrompt = h.fetcher.calls.filter((call) => call.url.includes('/prompt')).at(-1);
  const body = JSON.parse(documentPrompt.options.body);
  assert.equal(body.files[0].name, 'scan.png');
  await fs.rm(h.dataDir, { recursive: true, force: true });
});

test('a file URL refused by the app is retried once as a data URL', async () => {
  const h = await makeSender({ firstPromptStatus: 400 });
  await h.sender.sendPhoto({
    sessionId: 'ses_lead',
    media: { kind: 'photo', fileId: 'photo_3', mime: 'image/jpeg', name: 'photo.jpg' },
    caption: 'Retry me',
  });
  const prompts = h.fetcher.calls.filter((call) => call.url.includes('/prompt'));
  assert.equal(prompts.length, 2);
  const first = JSON.parse(prompts[0].options.body);
  const second = JSON.parse(prompts[1].options.body);
  assert.ok(first.files[0].uri.startsWith('file:'));
  assert.ok(second.files[0].uri.startsWith('data:image/jpeg;base64,'));
  await fs.rm(h.dataDir, { recursive: true, force: true });
});

test('an oversized image is refused before Telegram or the app are called', async () => {
  const h = await makeSender();
  await assert.rejects(
    () => h.sender.sendPhoto({
      sessionId: 'ses_lead',
      media: { kind: 'photo', fileId: 'photo_4', mime: 'image/jpeg', name: 'photo.jpg', size: 11 * 1024 * 1024 },
    }),
    (error) => error instanceof PhotoError && error.code === 'PHOTO_TOO_LARGE',
  );
  assert.deepEqual(h.telegram.calls, []);
  assert.equal(h.fetcher.calls.some((call) => call.url.includes('/prompt')), false);
  await fs.rm(h.dataDir, { recursive: true, force: true });
});

test('an app refusal is a PhotoError and never falls back to text', async () => {
  const h = await makeSender({ promptStatus: 500 });
  await assert.rejects(
    () => h.sender.sendPhoto({
      sessionId: 'ses_lead',
      media: { kind: 'photo', fileId: 'photo_5', mime: 'image/jpeg', name: 'photo.jpg' },
      caption: 'No',
    }),
    (error) => error instanceof PhotoError && error.code === 'PHOTO_APP_REJECTED',
  );
  const prompts = h.fetcher.calls.filter((call) => call.url.includes('/prompt'));
  assert.equal(prompts.length, 1);
  await fs.rm(h.dataDir, { recursive: true, force: true });
});
