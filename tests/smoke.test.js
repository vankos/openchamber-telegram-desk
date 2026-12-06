'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { createDeskService } = require('../service/app');
const { createLogger } = require('../service/lib/log');
const { removeDir } = require('./helpers/remove-dir');

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
const SERVICE_TOKEN = 'service-token-for-tests';

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
const execFileAsync = promisify(execFile);

// Mirrors OpenChamber's host `serviceRequestBodySchema` in
// packages/web/server/lib/guests/service.js. Keep it in sync with the host.
const { z } = require('zod');
const serviceRequestBodySchema = z.object({
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  path: z.string().trim().min(1).refine((value) => value.startsWith('/')),
  query: z.record(z.string().min(1).max(128), z.string().max(2_000)).optional(),
  body: z.string().max(64_000).optional(),
  viewerId: z.string().min(1).max(128).optional(),
});

const questionEvent = () => ({
  v: 1,
  requestId: 'req_q1',
  event: {
    id: 'evt_q1',
    type: 'question-asked',
    at: 1_000,
    session: { id: 'ses_1', parentId: null },
    project: { directory: '/repo' },
    linked: [],
    question: { kind: 'form', id: 'frm_1' },
  },
  content: {
    type: 'question-asked',
    sessionTitle: 'Fix parser',
    ask: {
      kind: 'form',
      id: 'frm_1',
      title: 'Pick a branch',
      fields: [{
        key: 'branch',
        type: 'string',
        title: 'Branch',
        required: true,
        options: [{ value: 'main', label: 'main' }, { value: 'dev', label: 'dev' }],
      }],
    },
  },
});

const sessionDeletedEvent = () => ({
  v: 1,
  requestId: 'req_d1',
  event: {
    id: 'evt_d1',
    type: 'session-deleted',
    at: 3_000,
    session: { id: 'ses_1', parentId: null },
    project: { directory: '/repo' },
    linked: [],
  },
});

const permissionEvent = () => ({
  v: 1,
  requestId: 'req_p1',
  event: {
    id: 'evt_p1',
    type: 'permission-asked',
    at: 2_000,
    session: { id: 'ses_1', parentId: null },
    project: { directory: '/repo' },
    linked: [],
    permission: { requestId: 'perm_1' },
  },
  content: {
    type: 'permission-asked',
    sessionTitle: 'Fix parser',
    action: 'bash',
    resources: ['git push'],
    message: 'Push?',
  },
});

const createHarness = async (dataDir, {
  status = 'idle',
  botToken = TOKEN,
  allowlist = '100',
  mediaTokenSetting = null,
  mediaBeforeSend = null,
} = {}) => {
  let hostStatus = status;
  const logs = [];
  const stream = { write: (line) => logs.push(line) };
  const logger = createLogger({ stream, clock: () => 1_000 });
  const sent = [];
  const edits = [];
  const callbackAnswers = [];
  const hostCalls = [];
  const media = { photo: [], group: [], document: [] };
  let mediaId = 700;
  const telegram = {
    token: TOKEN,
    setToken() {},
    async getMe() { return { id: 1, username: 'desk_bot' }; },
    async setMyCommands() { return true; },
    async sendMessage(payload) {
      sent.push(payload);
      return { message_id: 500 + sent.length };
    },
    async sendPhoto(payload) {
      media.photo.push(payload);
      mediaId += 1;
      return { message_id: mediaId };
    },
    async sendDocument(payload) {
      media.document.push(payload);
      mediaId += 1;
      return { message_id: mediaId };
    },
    async sendMediaGroup(payload) {
      media.group.push(payload);
      return payload.photos.map(() => {
        mediaId += 1;
        return { message_id: mediaId };
      });
    },
    async editMessageText(payload) { edits.push(payload); return true; },
    async editMessageReplyMarkup() { return true; },
    async answerCallbackQuery(payload) { callbackAnswers.push(payload); return true; },
    async getUpdates() { return []; },
  };
  const host = {
    available: true,
    async readSettings() {
      return {
        'bot-token': botToken,
        allowlist,
        notify: 'active',
        ...(mediaTokenSetting === null ? {} : { 'media-token': mediaTokenSetting }),
      };
    },
    async needsConfiguration() { return { saved: true }; },
    sessions: {
      async start(...args) { hostCalls.push(['start', ...args]); return { sessionId: 'ses_new', directory: '/repo' }; },
      async send(...args) { hostCalls.push(['send', ...args]); return { sent: true }; },
      async stop(...args) { hostCalls.push(['stop', ...args]); return { stopped: true }; },
      async status(...args) { hostCalls.push(['status', ...args]); return { status: hostStatus }; },
      async answerForm(...args) { hostCalls.push(['answerForm', ...args]); return { answered: true }; },
      async answerPermission(...args) { hostCalls.push(['answerPermission', ...args]); return { answered: true }; },
    },
  };
  const opencode = {
    available: true,
    async listSessions() {
      return [{ id: 'ses_seed', title: 'Seed project', parentId: null, directory: '/repo', updatedAt: 900 }];
    },
    async listActiveSessionIds() { return new Set(); },
    async messages() { return [{ type: 'user', text: 'Real user request' }]; },
  };
  const cc = {
    async workers() { return { workers: [], summary: { workers: 0, idle: 0, busy: 0, paused: 0 } }; },
    async crewTasks() { return { tasks: [], summary: { workers: 0, idle: 0, busy: 0, paused: 0 } }; },
  };
  const service = createDeskService({
    env: {
      OPENCHAMBER_SERVICE_PORT: '0',
      OPENCHAMBER_SERVICE_TOKEN: SERVICE_TOKEN,
      OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
    },
    logger,
    clock: () => 1_000,
    startLoops: false,
    hostOverride: host,
    opencodeOverride: opencode,
    telegramOverride: telegram,
    ccOverride: cc,
    mediaBeforeSend,
  });
  const { port } = await service.start();
  await service.refreshSettings({ force: true });
  await settle(20);
  const mediaToken = (await fs.readFile(path.join(dataDir, 'media-token'), 'utf8')).trim();
  return {
    service, port, sent, edits, callbackAnswers, hostCalls, logs, telegram, host, media, mediaToken,
    setHostStatus: (value) => { hostStatus = value; },
    getHostStatus: () => hostStatus,
  };
};

const api = async (port, method, route, body = undefined, token = SERVICE_TOKEN) => {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = text;
  }
  return { status: response.status, body: data };
};

test('smoke: health auth, question card, button answer, mapping and restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const h = await createHarness(dir);
  try {
    const unauthorized = await api(h.port, 'GET', '/health', undefined, '');
    assert.equal(unauthorized.status, 401);
    const health = await api(h.port, 'GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);

    const status = await api(h.port, 'GET', '/status');
    assert.equal(status.status, 200);
    assert.equal(status.body.configured, true);
    assert.deepEqual(status.body.allowlist.effective, [100]);

    const invalid = await api(h.port, 'POST', '/session-events', { v: 2 });
    assert.equal(invalid.status, 400);

    const event = await api(h.port, 'POST', '/session-events', questionEvent());
    assert.equal(event.status, 200);
    assert.equal(event.body.ok, true);
    await settle();
    await h.service.outbox.drain();

    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /Pick a branch/);
    const callback = h.sent[0].keyboard[0][0].callback_data;
    assert.ok(callback);
    assert.equal(h.service.store.messageRoute(100, 501).sessionId, 'ses_1');

    await h.service.handleTelegramUpdate({
      update_id: 1,
      callback_query: {
        id: 'cb-1',
        from: { id: 100, is_bot: false },
        data: callback,
        message: { message_id: 501, chat: { id: 100, type: 'private' } },
      },
    });
    await settle();
    const answer = h.hostCalls.find((call) => call[0] === 'answerForm');
    assert.deepEqual(answer, ['answerForm', 'ses_1', 'frm_1', { branch: 'main' }, undefined]);
    assert.equal(h.service.store.state.forms['ses_1:frm_1'].closed, true);
    assert.ok(h.callbackAnswers.some((item) => item.callbackQueryId === 'cb-1'));
    assert.equal(h.service.store.state.offset, 2);
    await h.service.store.flush();
    const stateOnDisk = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
    assert.ok(!stateOnDisk.includes(TOKEN), 'state.json must never contain the bot token');

    // Idempotent callback: the same callback_query id, carried by a new update,
    // must not answer the form twice.
    const before = h.hostCalls.filter((call) => call[0] === 'answerForm').length;
    await h.service.handleTelegramUpdate({
      update_id: 3,
      callback_query: {
        id: 'cb-1',
        from: { id: 100, is_bot: false },
        data: callback,
        message: { message_id: 501, chat: { id: 100, type: 'private' } },
      },
    });
    assert.equal(h.hostCalls.filter((call) => call[0] === 'answerForm').length, before);
    assert.ok(h.callbackAnswers.some((item) => item.callbackQueryId === 'cb-1' && item.text === 'Already handled'));
    assert.equal(h.service.store.state.offset, 4);

    // A stale duplicate update must not move the offset backwards.
    await h.service.handleTelegramUpdate({
      update_id: 1,
      callback_query: {
        id: 'cb-1',
        from: { id: 100, is_bot: false },
        data: callback,
        message: { message_id: 501, chat: { id: 100, type: 'private' } },
      },
    });
    assert.equal(h.service.store.state.offset, 4);
    assert.ok(h.logs.join('').includes('Telegram Desk service listening'));
    assert.ok(!h.logs.join('').includes(TOKEN), 'logs must never contain the bot token');

    // Leave one question open across a restart to prove the ref/form state survives.
    const second = questionEvent();
    second.requestId = 'req_q2';
    second.event.id = 'evt_q2';
    second.event.session.id = 'ses_2';
    second.event.question.id = 'frm_2';
    second.content.sessionTitle = 'Second session';
    second.content.ask.id = 'frm_2';
    second.content.ask.title = 'Second question';
    second.content.ask.fields[0].key = 'branch2';
    const secondResponse = await api(h.port, 'POST', '/session-events', second);
    assert.equal(secondResponse.status, 200);
    await settle();
    await h.service.outbox.drain();
    assert.equal(h.sent.length, 2);
    const secondCallback = h.sent[1].keyboard[0][0].callback_data;

    await h.service.stop();

    // Restart against the same data directory. An open question means the
    // session is waiting, so startup reconciliation must keep its card.
    const again = await createHarness(dir, { status: 'waiting' });
    try {
      assert.equal(again.service.store.state.offset, 4);
      assert.equal(again.service.store.messageRoute(100, 501).sessionId, 'ses_1');
      const statusAfter = await api(again.port, 'GET', '/status');
      assert.equal(statusAfter.body.allowlist.primaryChatId, 100);

      // The form opened before the restart still answers through the persisted ref.
      await again.service.handleTelegramUpdate({
        update_id: 50,
        callback_query: {
          id: 'cb-restart',
          from: { id: 100, is_bot: false },
          data: secondCallback,
          message: { message_id: 502, chat: { id: 100, type: 'private' } },
        },
      });
      const restartedAnswer = again.hostCalls.find((call) => call[0] === 'answerForm');
      assert.deepEqual(restartedAnswer, ['answerForm', 'ses_2', 'frm_2', { branch2: 'main' }, undefined]);
      assert.equal(again.service.store.state.offset, 51);
    } finally {
      await again.service.stop();
    }
  } finally {
    await h.service.stop().catch(() => {});
  }
});

test('smoke: pairing and commands flow through real Telegram updates', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const h = await createHarness(dir);
  try {
    const pairing = await api(h.port, 'POST', '/pair/code');
    assert.equal(pairing.status, 200);
    await h.service.handleTelegramUpdate({
      update_id: 100,
      message: {
        message_id: 1,
        from: { id: 300, is_bot: false },
        chat: { id: 300, type: 'private' },
        text: `/start ${pairing.body.code}`,
      },
    });
    assert.ok(h.service.store.state.pairedIds.includes(300));
    assert.ok(h.sent.some((message) => /Paired/.test(message.text)));

    await h.service.handleTelegramUpdate({
      update_id: 101,
      message: {
        message_id: 2,
        from: { id: 300, is_bot: false },
        chat: { id: 300, type: 'private' },
        text: '/help',
      },
    });
    assert.ok(h.sent.some((message) => /Telegram Desk/.test(message.text) && /\/status/.test(message.text)));
    assert.equal(h.service.store.state.offset, 102);

    const unauthorized = await h.service.processUpdate({
      update_id: 102,
      message: {
        message_id: 3,
        from: { id: 999, is_bot: false },
        chat: { id: 999, type: 'private' },
        text: '/status',
        reply_to_message: {
          message_id: 501,
          from: { id: 1, is_bot: true, username: 'desk_bot' },
          text: 'foreign reply target',
        },
      },
    });
    assert.equal(unauthorized, undefined);
    assert.ok(!h.sent.some((message) => message.chatId === 999));
  } finally {
    await h.service.stop();
  }
});

test('smoke: permission card answers through the host and unauthorized chats are ignored', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const h = await createHarness(dir);
  try {
    const event = await api(h.port, 'POST', '/session-events', permissionEvent());
    assert.equal(event.status, 200);
    await settle();
    await h.service.outbox.drain();
    assert.equal(h.sent.length, 1);
    const allow = h.sent[0].keyboard[0][0];
    assert.match(allow.text, /Allow once/);

    await h.service.handleTelegramUpdate({
      update_id: 10,
      callback_query: {
        id: 'cb-allow',
        from: { id: 100, is_bot: false },
        data: allow.callback_data,
        message: { message_id: 501, chat: { id: 100, type: 'private' } },
      },
    });
    await settle();
    const answer = h.hostCalls.find((call) => call[0] === 'answerPermission');
    assert.deepEqual(answer, ['answerPermission', 'ses_1', 'perm_1', { decision: 'allow' }]);
    assert.equal(h.service.store.state.permissions.perm_1.closed, true);

    const before = h.hostCalls.length;
    await h.service.handleTelegramUpdate({
      update_id: 11,
      callback_query: {
        id: 'cb-outsider',
        from: { id: 999, is_bot: false },
        data: allow.callback_data,
        message: { message_id: 501, chat: { id: 999, type: 'private' } },
      },
    });
    await settle();
    assert.equal(h.hostCalls.length, before);
    assert.ok(h.callbackAnswers.some((item) => item.callbackQueryId === 'cb-outsider' && item.text === 'Not allowed'));

    const testResult = await api(h.port, 'POST', '/test');
    assert.equal(testResult.status, 200);
    assert.equal(testResult.body.ok, true);

    const pairing = await api(h.port, 'POST', '/pair/code');
    assert.equal(pairing.status, 200);
    assert.match(pairing.body.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);

    const notify = await api(h.port, 'POST', '/notify-mode', { mode: 'off' });
    assert.equal(notify.body.mode, 'off');
    const status = await api(h.port, 'GET', '/status');
    assert.equal(status.body.preferences.notifyMode, 'off');
  } finally {
    await h.service.stop();
  }
});

test('smoke: /new starts a session and routes its confirmation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const h = await createHarness(dir);
  try {
    await h.service.handleTelegramUpdate({
      update_id: 200,
      message: {
        message_id: 10,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: 'private' },
        text: '/new fix the failing tests',
      },
    });
    const start = h.hostCalls.find((call) => call[0] === 'start');
    assert.deepEqual(start, ['start', { prompt: 'fix the failing tests', directory: '/repo' }]);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /New session started/);
    assert.match(h.sent[0].text, /ses_new/);
    assert.equal(h.service.store.messageRoute(100, 501).sessionId, 'ses_new');
    assert.equal(h.service.store.isWatched('ses_new'), true);

    await h.service.handleTelegramUpdate({
      update_id: 201,
      message: {
        message_id: 11,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: 'private' },
        text: 'one more thing',
        reply_to_message: {
          message_id: 501,
          from: { id: 1, is_bot: true, username: 'desk_bot' },
          text: 'The task was sent.',
        },
      },
    });
    const sent = h.hostCalls.find((call) => call[0] === 'send');
    assert.deepEqual(sent, ['send', 'ses_new', '↪ В ответ на: The task was sent.\n\none more thing']);
    assert.equal(h.service.store.state.offset, 202);

    await h.service.handleTelegramUpdate({
      update_id: 202,
      message: {
        message_id: 12,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: 'private' },
        text: 'what is this photo?',
        reply_to_message: {
          message_id: 501,
          from: { id: 1, is_bot: true, username: 'desk_bot' },
          photo: [{ file_id: 'photo-1', width: 10, height: 10 }],
        },
      },
    });
    const mediaReply = h.hostCalls.filter((call) => call[0] === 'send').at(-1);
    assert.deepEqual(mediaReply, [
      'send',
      'ses_new',
      '↪ В ответ на сообщение #501\n\nwhat is this photo?',
    ]);
    assert.equal(h.service.store.state.offset, 203);

    await h.service.handleTelegramUpdate({
      update_id: 203,
      message: {
        message_id: 13,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: 'private' },
        text: 'and this?',
        reply_to_message: {
          message_id: 501,
          from: { id: 1, is_bot: true, username: 'desk_bot' },
          photo: [{ file_id: 'photo-2', width: 10, height: 10 }],
          caption: 'Screenshot of the build',
        },
      },
    });
    const captionReply = h.hostCalls.filter((call) => call[0] === 'send').at(-1);
    assert.deepEqual(captionReply, [
      'send',
      'ses_new',
      '↪ В ответ на: Screenshot of the build\n\nand this?',
    ]);
    assert.equal(h.service.store.state.offset, 204);
  } finally {
    await h.service.stop();
  }
});

test('smoke: a single lead gates delivery and commands, survives restart and leaks no token', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const h = await createHarness(dir);
  const turnEvent = (sessionId, eventId, title, reply) => ({
    v: 1,
    requestId: `req_${eventId}`,
    event: {
      id: eventId,
      type: 'turn-finished',
      at: 4_000,
      session: { id: sessionId, parentId: null },
      project: { directory: '/repo' },
      linked: [],
    },
    content: { type: 'turn-finished', sessionTitle: title, reply, replyTruncated: false },
  });
  try {
    // Cards opened before any lead exists: binding a lead must close them as stale.
    assert.equal((await api(h.port, 'POST', '/session-events', questionEvent())).body.ok, true);
    assert.equal((await api(h.port, 'POST', '/session-events', permissionEvent())).body.ok, true);
    await settle();
    await h.service.outbox.drain();
    assert.equal(h.sent.length, 2);
    const oldCallback = h.sent[0].keyboard[0][0].callback_data;
    const oldPermissionCallback = h.sent[1].keyboard[0][0].callback_data;

    const bind = await api(h.port, 'POST', '/lead', { sessionId: 'ses_seed' });
    assert.equal(bind.status, 200);
    assert.equal(bind.body.lead.sessionId, 'ses_seed');
    assert.equal(bind.body.lead.title, 'Seed project');
    assert.equal(bind.body.lead.setAt, 1_000);
    assert.equal(bind.body.lead.paused, false);
    assert.equal(h.service.store.state.forms['ses_1:frm_1'].closed, true);
    assert.equal(h.service.store.state.permissions.perm_1.closed, true);
    assert.ok(h.edits.some((edit) => edit.messageId === 501 && /not the Telegram lead/.test(edit.text)));
    assert.ok(h.edits.some((edit) => edit.messageId === 502 && /not the Telegram lead/.test(edit.text)));

    const answersBefore = h.hostCalls.filter((call) => String(call[0]).startsWith('answer')).length;
    for (const [callbackId, data, messageId] of [
      ['cb-old-form', oldCallback, 501],
      ['cb-old-permission', oldPermissionCallback, 502],
    ]) {
      await h.service.handleTelegramUpdate({
        update_id: callbackId === 'cb-old-form' ? 400 : 401,
        callback_query: {
          id: callbackId,
          from: { id: 100, is_bot: false },
          data,
          message: { message_id: messageId, chat: { id: 100, type: 'private' } },
        },
      });
    }
    await settle();
    assert.equal(h.hostCalls.filter((call) => String(call[0]).startsWith('answer')).length, answersBefore);
    for (const callbackId of ['cb-old-form', 'cb-old-permission']) {
      assert.ok(h.callbackAnswers.some((item) => item.callbackQueryId === callbackId
        && /not the Telegram lead/.test(item.text)));
    }

    // Non-lead events do not send and do not create registry entries.
    const other = turnEvent('ses_other', 'evt_other_turn', 'Other session', 'other reply');
    assert.equal((await api(h.port, 'POST', '/session-events', other)).body.ok, true);
    await settle();
    await h.service.outbox.drain();
    assert.equal(h.sent.length, 2);
    assert.equal(h.service.store.state.sessionRegistry.ses_other, undefined);
    assert.equal(h.service.store.state.stats.ignored, 1);
    assert.equal((await api(h.port, 'POST', '/notify-mode', { mode: 'all' })).body.ok, true);

    const leadTurn = turnEvent('ses_seed', 'evt_lead_turn', 'Seed project', 'lead reply');
    assert.equal((await api(h.port, 'POST', '/session-events', leadTurn)).body.ok, true);
    await settle();
    await h.service.outbox.drain();
    assert.equal(h.sent.length, 3);
    assert.match(h.sent[2].text, /Seed project/);

    const status = await h.service.commands.handleMessage({
      chatId: 100, userId: 100, text: '/status', isPrivate: true, chatType: 'private',
    });
    assert.match(status.text, /Seed project/);
    assert.match(status.text, /Fix parser/);
    assert.doesNotMatch(status.text, /ses_other/);
    const sessions = await h.service.commands.handleMessage({
      chatId: 100, userId: 100, text: '/sessions', isPrivate: true, chatType: 'private',
    });
    assert.match(sessions.text, /ses_seed/);
    assert.match(sessions.text, /Fix parser/);
    assert.deepEqual(h.service.store.lastSessionList(100), ['ses_seed', 'ses_1']);

    const blocked = await h.service.commands.handleMessage({
      chatId: 100, userId: 100, text: '/new do something else', isPrivate: true, chatType: 'private',
    });
    assert.match(blocked.text, /Telegram lead/);
    assert.equal(h.hostCalls.filter((call) => call[0] === 'start').length, 0);

    const sentByDefault = await h.service.commands.handleMessage({
      chatId: 100, userId: 100, text: 'continue here', isPrivate: true, chatType: 'private',
    });
    assert.match(sentByDefault.text, /Sent to/);
    assert.deepEqual(h.hostCalls.find((call) => call[0] === 'send'), ['send', 'ses_seed', 'continue here']);

    const stopped = await h.service.commands.handleMessage({
      chatId: 100, userId: 100, text: '/stop', isPrivate: true, chatType: 'private',
    });
    assert.match(stopped.text, /was removed/);
    assert.equal(h.hostCalls.filter((call) => call[0] === 'stop').length, 0);

    h.service.store.recordMessage(100, 900, {
      sessionId: 'ses_1', sessionTitle: 'Fix parser', kind: 'finish',
    });
    const reply = await h.service.commands.handleMessage({
      chatId: 100, userId: 100, text: 'reply to the lead', isPrivate: true, chatType: 'private', replyToMessageId: 900,
    });
    assert.match(reply.text, /Sent to/);
    assert.deepEqual(h.hostCalls.filter((call) => call[0] === 'send').at(-1), ['send', 'ses_seed', 'reply to the lead']);

    // Panel status exposes the lead and only its pending counts.
    h.service.store.state.forms['ses_seed:frm_pending'] = { sessionId: 'ses_seed', closed: false, updatedAt: 1 };
    h.service.store.state.forms['ses_1:frm_other_pending'] = { sessionId: 'ses_1', closed: false, updatedAt: 1 };
    h.service.store.touch();
    // Neither status, sessions nor sent messages carry the token.
    const statusResponse = await api(h.port, 'GET', '/status');
    assert.equal(statusResponse.body.lead.sessionId, 'ses_seed');
    assert.equal(statusResponse.body.lead.paused, false);
    assert.deepEqual(Object.keys(statusResponse.body.pending.bySession), ['ses_seed']);
    const sessionsResponse = await api(h.port, 'GET', '/sessions');
    assert.ok(sessionsResponse.body.sessions.some((session) => session.id === 'ses_seed'));
    assert.ok(!JSON.stringify(statusResponse.body).includes(TOKEN), 'status must never contain the bot token');
    assert.ok(!JSON.stringify(sessionsResponse.body).includes(TOKEN), 'sessions must never contain the bot token');
    assert.ok(!JSON.stringify(h.sent).includes(TOKEN), 'Telegram payloads must never contain the bot token');
    await h.service.store.flush();
    assert.ok(!(await fs.readFile(path.join(dir, 'state.json'), 'utf8')).includes(TOKEN));

    // A session the host does not know is refused and the current lead stays bound.
    h.host.sessions.status = async () => {
      const error = new Error('Session not found');
      error.status = 404;
      error.code = 'NOT_FOUND';
      throw error;
    };
    const missing = await api(h.port, 'POST', '/lead', { sessionId: 'ses_missing' });
    assert.equal(missing.status, 404);
    const afterMissing = await api(h.port, 'GET', '/status');
    assert.equal(afterMissing.body.lead.sessionId, 'ses_seed');

    await h.service.stop();

    const again = await createHarness(dir);
    try {
      const restored = await api(again.port, 'GET', '/status');
      assert.equal(restored.body.lead.sessionId, 'ses_seed');
      assert.equal(restored.body.lead.title, 'Seed project');
      assert.equal(restored.body.lead.paused, false);

      const ignoredAfterRestart = turnEvent('ses_restart_other', 'evt_restart_other', 'Other', 'nope');
      assert.equal((await api(again.port, 'POST', '/session-events', ignoredAfterRestart)).body.ok, true);
      await settle();
      await again.service.outbox.drain();
      assert.equal(again.sent.length, 0);
      assert.equal(again.service.store.state.stats.ignored, 2);

      const deletedLead = {
        v: 1,
        requestId: 'req_dlead',
        event: {
          id: 'evt_dlead',
          type: 'session-deleted',
          at: 6_000,
          session: { id: 'ses_seed', parentId: null },
          project: { directory: '/repo' },
          linked: [],
        },
      };
      assert.equal((await api(again.port, 'POST', '/session-events', deletedLead)).body.ok, true);
      await settle();
      await again.service.outbox.drain();
      const pausedStatus = await api(again.port, 'GET', '/status');
      assert.equal(pausedStatus.body.lead.sessionId, null);
      assert.equal(pausedStatus.body.lead.paused, true);
      assert.ok(again.sent.some((message) => /Telegram lead removed/.test(message.text)
        && /Choose a new lead/.test(message.text)));
    } finally {
      await again.service.stop();
    }

    // The pause survives a restart, and binding a new lead lifts it.
    const third = await createHarness(dir);
    try {
      const paused = await api(third.port, 'GET', '/status');
      assert.equal(paused.body.lead.paused, true);
      const rebound = await api(third.port, 'POST', '/lead', { sessionId: 'ses_fresh' });
      assert.equal(rebound.status, 200);
      assert.equal(rebound.body.lead.paused, false);
      const afterRebind = turnEvent('ses_fresh', 'evt_rebound_turn', 'Fresh session', 'new lead reply');
      assert.equal((await api(third.port, 'POST', '/session-events', afterRebind)).body.ok, true);
      await settle();
      await third.service.outbox.drain();
      assert.equal(third.sent.length, 1);
      assert.match(third.sent[0].text, /Fresh session/);
    } finally {
      await third.service.stop();
    }
  } finally {
    await h.service.stop().catch(() => {});
  }
});

test('smoke: session-deleted leaves /sessions, closes cards and keeps replies clear', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const h = await createHarness(dir);
  try {
    assert.equal((await api(h.port, 'POST', '/session-events', questionEvent())).body.ok, true);
    assert.equal((await api(h.port, 'POST', '/session-events', permissionEvent())).body.ok, true);
    await settle();
    await h.service.outbox.drain();
    assert.equal(h.sent.length, 2);
    const formCallback = h.sent[0].keyboard[0][0].callback_data;
    const formRoute = h.service.store.messageRoute(100, 501);
    assert.equal(formRoute.sessionId, 'ses_1');
    assert.equal(h.service.store.state.forms['ses_1:frm_1'].messageId, 501);
    assert.equal(h.service.store.state.permissions.perm_1.messageId, 502);

    const before = await api(h.port, 'GET', '/sessions');
    assert.equal(before.status, 200);
    assert.ok(before.body.sessions.some((session) => session.id === 'ses_1'));

    const deleted = await api(h.port, 'POST', '/session-events', sessionDeletedEvent());
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.ok, true);

    const after = await api(h.port, 'GET', '/sessions');
    assert.equal(after.status, 200);
    assert.ok(!after.body.sessions.some((session) => session.id === 'ses_1'));
    assert.ok(after.body.sessions.some((session) => session.id === 'ses_seed'));
    assert.equal(h.service.store.state.sessionRegistry.ses_1, undefined);
    assert.equal(h.service.store.state.forms['ses_1:frm_1'].closed, true);
    assert.equal(h.service.store.state.permissions.perm_1.closed, true);
    assert.equal(h.service.store.messageRoute(100, 501).sessionId, 'ses_1');
    assert.equal(h.service.store.messageRoute(100, 502).sessionId, 'ses_1');
    assert.ok(h.edits.some((edit) => edit.messageId === 501 && /deleted in OpenChamber/.test(edit.text)));
    assert.ok(h.edits.some((edit) => edit.messageId === 502 && /deleted in OpenChamber/.test(edit.text)));

    const commandSessions = await h.service.commands.handleMessage({
      chatId: 100, userId: 100, text: '/sessions', isPrivate: true, chatType: 'private',
    });
    assert.doesNotMatch(commandSessions.text, /ses_1/);
    assert.match(commandSessions.text, /No busy or waiting sessions/);
    assert.match(commandSessions.text, /Lead: <i>none/);

    // A stale button press closes quietly and never reaches the host.
    const answersBefore = h.hostCalls.filter((call) => String(call[0]).startsWith('answer')).length;
    await h.service.handleTelegramUpdate({
      update_id: 300,
      callback_query: {
        id: 'cb-deleted-form',
        from: { id: 100, is_bot: false },
        data: formCallback,
        message: { message_id: 501, chat: { id: 100, type: 'private' } },
      },
    });
    assert.equal(h.hostCalls.filter((call) => String(call[0]).startsWith('answer')).length, answersBefore);
    assert.ok(h.callbackAnswers.some((item) => item.callbackQueryId === 'cb-deleted-form'));

    // Replying to an old card still resolves to the deleted session and reports the host's
    // answer instead of sending the text to another session.
    h.host.sessions.send = async () => {
      const error = new Error('Session not found');
      error.status = 404;
      error.code = 'NOT_FOUND';
      throw error;
    };
    await h.service.handleTelegramUpdate({
      update_id: 301,
      message: {
        message_id: 20,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: 'private' },
        text: 'continue please',
        reply_to_message: {
          message_id: 501,
          from: { id: 1, is_bot: true, username: 'desk_bot' },
        },
      },
    });
    assert.ok(h.sent.some((message) => /Session not found/.test(message.text)));
    assert.equal(h.hostCalls.filter((call) => call[0] === 'send').length, 0);
  } finally {
    await h.service.stop();
  }
});

test('smoke: /media sends mockup images to the primary chat and reports a missing token', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-media-'));
  const root = path.join(os.tmpdir(), 'opencode');
  await fs.mkdir(root, { recursive: true });
  const shots = await fs.mkdtemp(path.join(root, 'td-media-'));
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const first = path.join(shots, 'one.png');
  const second = path.join(shots, 'two.png');
  await fs.writeFile(first, png);
  await fs.writeFile(second, png);
  const rawDir = await fs.mkdtemp(path.join(os.tmpdir(), 'td-media-raw-'));
  const raw = path.join(rawDir, 'raw.png');
  await fs.writeFile(raw, png);
  const h = await createHarness(dir);
  try {
    assert.equal((await api(h.port, 'POST', '/lead', { sessionId: 'ses_seed' })).body.ok, true);
    assert.equal(h.service.store.state.sessionRegistry.ses_seed.directory, '/repo');

    const unauthorized = await api(h.port, 'POST', '/media', { images: [first] }, '');
    assert.equal(unauthorized.status, 401);

    // A worker can reach the guest proxy but does not have the lead's media token.
    const worker = await api(h.port, 'POST', '/media', { images: [first] });
    assert.equal(worker.status, 403);
    assert.equal(worker.body.code, 'MEDIA_LEAD_ONLY');
    assert.equal(h.media.photo.length + h.media.group.length, 0);

    const wrong = await api(h.port, 'POST', `/media?mediaToken=${encodeURIComponent('wrong-token')}`, { images: [first] });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.code, 'MEDIA_LEAD_ONLY');

    const wrongLong = 'x'.repeat(32);
    const wrongLongQuery = await api(h.port, 'POST', `/media?mediaToken=${encodeURIComponent(wrongLong)}`, { images: [first] });
    assert.equal(wrongLongQuery.status, 403);
    const wrongLongHeader = await fetch(`http://127.0.0.1:${h.port}/media`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SERVICE_TOKEN}`,
        'Content-Type': 'application/json',
        'X-Telegram-Desk-Media-Token': wrongLong,
      },
      body: JSON.stringify({ images: [first] }),
    });
    assert.equal(wrongLongHeader.status, 403);
    assert.equal(h.media.photo.length + h.media.group.length + h.media.document.length, 0);

    const malformed = await fetch(`http://127.0.0.1:${h.port}/media`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SERVICE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: '{not json',
    });
    assert.equal(malformed.status, 403, 'auth is checked before the body is parsed');

    const mediaRoute = `/media?mediaToken=${encodeURIComponent(h.mediaToken)}`;
    const sent = await api(h.port, 'POST', mediaRoute, {
      images: [first, second],
      caption: 'Mockup for approval',
    });
    assert.equal(sent.status, 200);
    assert.equal(sent.body.ok, true);
    assert.equal(h.media.group.length, 1);
    assert.equal(h.media.group[0].photos.length, 2);
    assert.equal(h.media.group[0].caption, 'Mockup for approval');
    assert.equal(sent.body.images.length, 2);
    assert.ok(!JSON.stringify(sent.body).includes(h.mediaToken), 'the media token is not in a response');
    assert.equal(h.service.store.messageRoute(100, sent.body.images[0].messageId).sessionId, 'ses_seed');
    assert.equal(h.service.store.messageRoute(100, sent.body.images[1].messageId).sessionId, 'ses_seed');

    const rawSent = await api(h.port, 'POST', mediaRoute, { images: [raw], caption: 'Raw temp' });
    assert.equal(rawSent.status, 200);
    assert.equal(h.media.photo.length, 1);
    assert.equal(h.media.photo[0].photo.path, await fs.realpath(raw));

    const dotFile = path.join(shots, '..proof.png');
    await fs.writeFile(dotFile, png);
    const dotSent = await api(h.port, 'POST', mediaRoute, { images: [dotFile], caption: 'Dot child' });
    assert.equal(dotSent.status, 200);
    assert.equal(h.media.photo.length, 2);

    // A reply to an album item goes back to the lead as a normal session message.
    const replyTo = sent.body.images[0].messageId;
    await h.service.handleTelegramUpdate({
      update_id: 900,
      message: {
        message_id: 901,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: 'private' },
        text: 'Looks good, approve it',
        reply_to_message: {
          message_id: replyTo,
          from: { id: 1, is_bot: true, username: 'desk_bot' },
        },
      },
    });
    assert.ok(h.hostCalls.some((call) => call[0] === 'send'
      && call[1] === 'ses_seed'
      && /Looks good, approve it/.test(call[2])));

    const status = await api(h.port, 'GET', '/status');
    assert.deepEqual(status.body.media, {
      tokenSource: 'file',
      tokenSetting: { present: false, valid: null },
    });
    assert.ok(!JSON.stringify(status.body).includes(h.mediaToken), 'the media token is not in /status');
    assert.ok(!h.logs.join('\n').includes(TOKEN), 'the bot token never reaches the media logs');
    assert.ok(!h.logs.join('\n').includes(h.mediaToken), 'the media token never reaches the logs');

    const missing = await api(h.port, 'POST', mediaRoute, { images: [path.join(shots, 'gone.png')] });
    assert.equal(missing.status, 400);
    assert.equal(missing.body.code, 'MEDIA_NOT_FOUND');
    assert.equal(h.media.group.length, 1, 'a bad path sends nothing');

    const huge = path.join(shots, 'huge.png');
    await fs.writeFile(huge, '');
    await fs.truncate(huge, 50 * 1024 * 1024 + 1);
    const tooLarge = await api(h.port, 'POST', mediaRoute, { images: [huge] });
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.code, 'MEDIA_TOO_LARGE');
    assert.equal(h.media.group.length, 1, 'an oversized file sends nothing');

    const originalSendMessage = h.telegram.sendMessage;
    h.telegram.sendMessage = async () => {
      throw Object.assign(new Error('network down'), { transient: true });
    };
    const textFail = await api(h.port, 'POST', mediaRoute, { text: 'TEXT_ONLY_FAIL' });
    h.telegram.sendMessage = originalSendMessage;
    assert.equal(textFail.status, 502);
    assert.equal(textFail.body.code, 'MEDIA_TEXT_FAILED');
    assert.equal(textFail.body.partial, false);
    assert.equal(textFail.body.sent, undefined);
  } finally {
    await h.service.stop();
  }

  const noTokenDir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-media-no-token-'));
  const noToken = await createHarness(noTokenDir, { botToken: '' });
  try {
    const response = await api(noToken.port, 'POST', `/media?mediaToken=${encodeURIComponent(noToken.mediaToken)}`, { images: [first] });
    assert.equal(response.status, 503);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.code, 'NO_TOKEN');
  } finally {
    await noToken.service.stop();
    await removeDir(noTokenDir, { recursive: true, force: true });
  }

  const noChatDir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-media-no-chat-'));
  const noChat = await createHarness(noChatDir, { allowlist: '' });
  try {
    const response = await api(noChat.port, 'POST', `/media?mediaToken=${encodeURIComponent(noChat.mediaToken)}`, { images: [first] });
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'MEDIA_NO_CHAT');
  } finally {
    await noChat.service.stop();
    await removeDir(noChatDir, { recursive: true, force: true });
    await removeDir(rawDir, { recursive: true, force: true });
    await removeDir(shots, { recursive: true, force: true });
    await removeDir(dir, { recursive: true, force: true });
  }
});

test('smoke: /media returns 409 when a file changes after validation', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-media-race-'));
  const root = path.join(os.tmpdir(), 'opencode');
  await fs.mkdir(root, { recursive: true });
  const shots = await fs.mkdtemp(path.join(root, 'td-media-race-'));
  const file = path.join(shots, 'race.png');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await fs.writeFile(file, png);
  let changed = false;
  const h = await createHarness(dir, {
    mediaBeforeSend: async () => {
      changed = true;
      await fs.writeFile(file, Buffer.concat([png, png]));
    },
  });
  try {
    assert.equal((await api(h.port, 'POST', '/lead', { sessionId: 'ses_seed' })).body.ok, true);
    const response = await api(h.port, 'POST', `/media?mediaToken=${encodeURIComponent(h.mediaToken)}`, {
      images: [file],
    });
    assert.equal(changed, true);
    assert.equal(response.status, 409);
    assert.equal(response.body.code, 'MEDIA_FILE_CHANGED');
    assert.equal(h.media.photo.length, 0);
    assert.equal(h.media.group.length, 0);
    assert.equal(h.media.document.length, 0);
  } finally {
    await h.service.stop();
    await removeDir(shots, { recursive: true, force: true });
    await removeDir(dir, { recursive: true, force: true });
  }
});

test('smoke: /media accepts a Windows junction lead directory', {
  skip: process.platform !== 'win32',
}, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-media-junction-'));
  // Outside raw temp and Documents: only the resolved lead directory can allow
  // this file, so the test fails if the junction is ignored.
  const target = await fs.mkdtemp(path.join(os.homedir(), 'td-media-junction-target-'));
  const parent = await fs.mkdtemp(path.join(os.tmpdir(), 'td-media-junction-parent-'));
  const link = path.join(parent, 'lead-link');
  const file = path.join(target, 'junction.png');
  await fs.writeFile(file, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ));
  await fs.symlink(target, link, 'junction');
  const h = await createHarness(dir);
  try {
    assert.equal((await api(h.port, 'POST', '/lead', { sessionId: 'ses_seed' })).body.ok, true);
    h.service.store.touchSession('ses_seed', { directory: link });
    const response = await api(h.port, 'POST', `/media?mediaToken=${encodeURIComponent(h.mediaToken)}`, { images: [file] });
    assert.equal(response.status, 200);
    assert.equal(h.media.photo.length, 1);
  } finally {
    await h.service.stop();
    await fs.rmdir(link);
    await removeDir(target, { recursive: true, force: true });
    await removeDir(parent, { recursive: true, force: true });
    await removeDir(dir, { recursive: true, force: true });
  }
});

test('smoke: scripts/send-mockup.mjs sends through a host-proxy query envelope', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-send-mockup-'));
  const root = path.join(os.tmpdir(), 'opencode');
  await fs.mkdir(root, { recursive: true });
  const shots = await fs.mkdtemp(path.join(root, 'td-send-mockup-'));
  const first = path.join(shots, 'one.png');
  const second = path.join(shots, 'two.png');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await fs.writeFile(first, png);
  await fs.writeFile(second, png);
  const h = await createHarness(dir);
  let proxy;
  try {
    assert.equal((await api(h.port, 'POST', '/lead', { sessionId: 'ses_seed' })).body.ok, true);
    proxy = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', async () => {
        try {
          const parsed = serviceRequestBodySchema.safeParse(JSON.parse(raw));
          if (!parsed.success) throw new Error('invalid service request envelope');
          const envelope = parsed.data;
          if (envelope.method !== 'POST' || !['/media', '/notify'].includes(envelope.path)
            || typeof envelope.body !== 'string' || !envelope.query?.mediaToken) {
            throw new Error('unexpected service request');
          }
          const target = new URL(envelope.path, `http://127.0.0.1:${h.port}`);
          for (const [key, value] of Object.entries(envelope.query ?? {})) {
            target.searchParams.set(key, value);
          }
          const response = await fetch(target, {
            method: envelope.method,
            headers: {
              authorization: `Bearer ${SERVICE_TOKEN}`,
              'content-type': 'application/json',
            },
            body: envelope.body,
          });
          const text = await response.text();
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: response.status, body: text }));
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: error?.message ?? 'proxy failed' }));
        }
      });
    });
    await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = proxy.address().port;
    const tokenPath = path.join(dir, 'media-token');
    const script = path.join(__dirname, '..', 'scripts', 'send-mockup.mjs');
    const { stdout, stderr } = await execFileAsync(process.execPath, [
      script,
      '--token-file',
      tokenPath,
      '--caption',
      'Proxy mockup',
      '--text',
      'Please approve',
      first,
      second,
    ], {
      env: {
        ...process.env,
        OPENCHAMBER_AGENT_TOOL_URL: `http://127.0.0.1:${proxyPort}/api/openchamber/agent-tool`,
      },
      timeout: 20_000,
    });
    assert.match(stdout, /Sent 2 image\(s\)/);
    assert.doesNotMatch(stdout + stderr, new RegExp(h.mediaToken));
    assert.equal(h.media.photo.length, 0);
    assert.equal(h.media.group.length, 1);
    assert.equal(h.media.group[0].photos.length, 2);
    assert.equal(h.media.group[0].caption, 'Proxy mockup');
    assert.ok(h.sent.some((message) => message.text === 'Please approve'));
    assert.equal(h.service.store.messageRoute(100, 701).sessionId, 'ses_seed');
    assert.equal(h.service.store.messageRoute(100, 702).sessionId, 'ses_seed');

    const notifyScript = path.join(__dirname, '..', 'scripts', 'notify.mjs');
    const notifyRun = await execFileAsync(process.execPath, [
      notifyScript,
      '--type',
      'started',
      '--text',
      'CLI started',
      '--session',
      'ses_seed',
      '--token-file',
      tokenPath,
    ], {
      env: {
        ...process.env,
        OPENCHAMBER_AGENT_TOOL_URL: `http://127.0.0.1:${proxyPort}/api/openchamber/agent-tool`,
      },
      timeout: 20_000,
    });
    assert.match(notifyRun.stdout, /Sent started/);
    assert.ok(h.sent.some((message) => /🚀 Started/.test(message.text) && /CLI started/.test(message.text)));
  } finally {
    if (proxy) await new Promise((resolve) => proxy.close(resolve));
    await h.service.stop();
    await removeDir(shots, { recursive: true, force: true });
    await removeDir(dir, { recursive: true, force: true });
  }
});

test('smoke: an invalid media-token setting warns and falls back to the generated file', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-media-bad-token-'));
  const root = path.join(os.tmpdir(), 'opencode');
  await fs.mkdir(root, { recursive: true });
  const shots = await fs.mkdtemp(path.join(root, 'td-media-bad-token-'));
  const file = path.join(shots, 'one.png');
  await fs.writeFile(file, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ));
  const h = await createHarness(dir, { mediaTokenSetting: '   ' });
  try {
    const status = await api(h.port, 'GET', '/status');
    assert.equal(status.body.media.tokenSource, 'file');
    assert.deepEqual(status.body.media.tokenSetting, { present: true, valid: false });
    assert.match(h.logs.join('\n'), /too short, too long or contains whitespace/);
    const sent = await api(h.port, 'POST', `/media?mediaToken=${encodeURIComponent(h.mediaToken)}`, { images: [file] });
    assert.equal(sent.status, 200);
    assert.equal(h.media.photo.length, 1);
  } finally {
    await h.service.stop();
    await removeDir(shots, { recursive: true, force: true });
    await removeDir(dir, { recursive: true, force: true });
  }
});

test('smoke: /notify sends started, result and question types and dedupes', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-notify-'));
  const root = path.join(os.tmpdir(), 'opencode');
  await fs.mkdir(root, { recursive: true });
  const shots = await fs.mkdtemp(path.join(root, 'td-notify-'));
  const first = path.join(shots, 'one.png');
  const second = path.join(shots, 'two.png');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await fs.writeFile(first, png);
  await fs.writeFile(second, png);
  const h = await createHarness(dir);
  const route = `/notify?mediaToken=${encodeURIComponent(h.mediaToken)}`;
  try {
    const noLead = await api(h.port, 'POST', route, { type: 'started', text: 'x', sessionId: 'ses_seed' });
    assert.equal(noLead.status, 409);
    assert.equal(noLead.body.code, 'NOTIFY_NO_LEAD');

    assert.equal((await api(h.port, 'POST', '/lead', { sessionId: 'ses_seed' })).body.ok, true);

    const denied = await api(h.port, 'POST', '/notify', { type: 'started', text: 'x' });
    assert.equal(denied.status, 403);

    const missingSession = await api(h.port, 'POST', route, { type: 'started', text: 'x' });
    assert.equal(missingSession.status, 403);
    assert.equal(missingSession.body.code, 'NOTIFY_LEAD_ONLY');
    const outsider = await api(h.port, 'POST', route, { type: 'started', text: 'x', sessionId: 'ses_worker' });
    assert.equal(outsider.status, 403);
    assert.equal(outsider.body.code, 'NOTIFY_LEAD_ONLY');

    const started = await api(h.port, 'POST', route, { type: 'started', text: 'Picked up', sessionId: 'ses_seed' });
    assert.equal(started.status, 200);
    assert.equal(started.body.type, 'started');
    assert.ok(h.sent.some((message) => /🚀 Started/.test(message.text) && /Picked up/.test(message.text)));

    const result = await api(h.port, 'POST', route, {
      type: 'result',
      text: 'Proof attached',
      images: [first, second],
      requestId: 'notify-result-1',
      sessionId: 'ses_seed',
    });
    assert.equal(result.status, 200);
    assert.equal(h.media.group.length, 1);
    assert.equal(h.media.group[0].photos.length, 2);
    assert.ok(h.sent.some((message) => /✅ Result/.test(message.text) && /Proof attached/.test(message.text)));
    const sentCount = h.sent.length;
    const mediaCount = h.media.group.length;
    const duplicate = await api(h.port, 'POST', route, {
      type: 'result',
      text: 'Proof attached',
      images: [first, second],
      requestId: 'notify-result-1',
      sessionId: 'ses_seed',
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(h.sent.length, sentCount);
    assert.equal(h.media.group.length, mediaCount);

    const originalSendMessage = h.telegram.sendMessage;
    h.telegram.sendMessage = async () => {
      throw Object.assign(new Error('busy'), { transient: true });
    };
    const failed = await api(h.port, 'POST', route, {
      type: 'started',
      text: 'Retry me',
      requestId: 'notify-retry-1',
      sessionId: 'ses_seed',
    });
    h.telegram.sendMessage = originalSendMessage;
    assert.equal(failed.status, 502);
    assert.equal(failed.body.code, 'MEDIA_TEXT_FAILED');
    const retried = await api(h.port, 'POST', route, {
      type: 'started',
      text: 'Retry me',
      requestId: 'notify-retry-1',
      sessionId: 'ses_seed',
    });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.duplicate, undefined);

    const question = await api(h.port, 'POST', route, { type: 'question', text: 'Which branch?', sessionId: 'ses_seed' });
    assert.equal(question.status, 200);
    assert.ok(h.sent.some((message) => /❓ Question/.test(message.text) && /Which branch\?/.test(message.text)));

    const invalid = await api(h.port, 'POST', route, { type: 'noise', text: 'x', sessionId: 'ses_seed' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.code, 'NOTIFY_BAD_TYPE');
  } finally {
    await h.service.stop();
    await removeDir(shots);
    await removeDir(dir);
  }
});

test('smoke: /notify requestId dedupe survives a service restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-notify-restart-'));
  const first = await createHarness(dir);
  try {
    assert.equal((await api(first.port, 'POST', '/lead', { sessionId: 'ses_seed' })).body.ok, true);
    const sent = await api(first.port, 'POST', `/notify?mediaToken=${encodeURIComponent(first.mediaToken)}`, {
      type: 'result',
      text: 'Restart-safe',
      requestId: 'notify-restart-1',
      sessionId: 'ses_seed',
    });
    assert.equal(sent.status, 200);
  } finally {
    await first.service.stop();
  }

  const second = await createHarness(dir);
  try {
    const duplicate = await api(second.port, 'POST', `/notify?mediaToken=${encodeURIComponent(second.mediaToken)}`, {
      type: 'result',
      text: 'Restart-safe',
      requestId: 'notify-restart-1',
      sessionId: 'ses_seed',
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.body.duplicate, true);
    assert.equal(second.sent.length, 0, 'the restarted service does not resend');
  } finally {
    await second.service.stop();
    await removeDir(dir);
  }
});

test('smoke: a valid media-token setting is reported and replaces the file token', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-media-good-token-'));
  const root = path.join(os.tmpdir(), 'opencode');
  await fs.mkdir(root, { recursive: true });
  const shots = await fs.mkdtemp(path.join(root, 'td-media-good-token-'));
  const file = path.join(shots, 'one.png');
  const fixed = 'a'.repeat(32);
  await fs.writeFile(file, Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  ));
  const h = await createHarness(dir, { mediaTokenSetting: fixed });
  try {
    const status = await api(h.port, 'GET', '/status');
    assert.equal(status.body.media.tokenSource, 'setting');
    assert.deepEqual(status.body.media.tokenSetting, { present: true, valid: true });
    assert.ok(!JSON.stringify(status.body).includes(fixed));

    const fileToken = await api(h.port, 'POST', `/media?mediaToken=${encodeURIComponent(h.mediaToken)}`, { images: [file] });
    assert.equal(fileToken.status, 403);
    assert.equal(h.media.photo.length, 0);

    const fixedToken = await api(h.port, 'POST', `/media?mediaToken=${encodeURIComponent(fixed)}`, { images: [file] });
    assert.equal(fixedToken.status, 200);
    assert.equal(h.media.photo.length, 1);
  } finally {
    await h.service.stop();
    await removeDir(shots, { recursive: true, force: true });
    await removeDir(dir, { recursive: true, force: true });
  }
});
