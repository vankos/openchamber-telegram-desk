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
  voiceOverride = null,
} = {}) => {
  let hostStatus = status;
  const logs = [];
  const stream = { write: (line) => logs.push(line) };
  const logger = createLogger({ stream, clock: () => 1_000 });
  const sent = [];
  const edits = [];
  const callbackAnswers = [];
  const hostCalls = [];
  const telegram = {
    token: TOKEN,
    setToken() {},
    async getMe() { return { id: 1, username: 'desk_bot' }; },
    async setMyCommands() { return true; },
    async sendMessage(payload) {
      sent.push(payload);
      return { message_id: 500 + sent.length };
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
      return [{ id: 'ses_seed', title: 'Seed project', parentId: null, projectId: 'prj_seed', directory: '/repo', updatedAt: 900 }];
    },
    async listProjects() {
      return [{ id: 'prj_seed', name: 'Seed project', directory: '/repo', updatedAt: 900 }];
    },
    async listActiveSessionIds() { return new Set(); },
    async messages() { return [{ type: 'user', text: 'Real user request' }]; },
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
    voiceOverride,
  });
  const { port } = await service.start();
  await service.refreshSettings({ force: true });
  await settle(20);
  if (!service.store.selection()) {
    service.store.setSelection({
      sessionId: 'ses_1',
      title: 'Fix parser',
      projectId: null,
      projectName: null,
      directory: '/repo',
      chatId: 100,
    });
  }
  return {
    service,
    port,
    sent,
    edits,
    callbackAnswers,
    hostCalls,
    logs,
    telegram,
    host,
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
    h.service.store.setSelection({
      sessionId: 'ses_2',
      title: 'Second session',
      projectId: null,
      projectName: null,
      directory: '/repo',
      chatId: 100,
    });
    await h.service.sessionEvents.enforceSelection({ closeCards: true });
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

    const badMode = await api(h.port, 'POST', '/notify-mode', { mode: 'sometimes' });
    assert.equal(badMode.status, 400);

    const reset = await api(h.port, 'POST', '/notify-mode', { mode: null });
    assert.equal(reset.status, 200);
    const afterReset = await api(h.port, 'GET', '/status');
    assert.equal(afterReset.body.preferences.override, null);
    assert.equal(afterReset.body.preferences.notifyMode, afterReset.body.preferences.setting);
  } finally {
    await h.service.stop();
  }
});

test('smoke: voice sidecar config stores, validates and clears the URL', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const applied = [];
  const h = await createHarness(dir, {
    voiceOverride: {
      setSidecarUrl(url) { applied.push(url); },
      async statusInfo() { return { ok: true, target: null }; },
      configInfo() { return { source: 'stored', configured: true }; },
    },
  });
  try {
    const saved = await api(h.port, 'POST', '/voice-config', { url: '  http://127.0.0.1:8077/  ' });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.ok, true);
    assert.equal(h.service.store.state.voiceSttUrl, 'http://127.0.0.1:8077');
    assert.deepEqual(applied, ['http://127.0.0.1:8077']);

    const invalid = await api(h.port, 'POST', '/voice-config', { url: 'ftp://127.0.0.1:8077' });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.ok, false);
    assert.equal(h.service.store.state.voiceSttUrl, 'http://127.0.0.1:8077');

    const missing = await api(h.port, 'POST', '/voice-config', {});
    assert.equal(missing.status, 400);

    const cleared = await api(h.port, 'POST', '/voice-config', { url: null });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.ok, true);
    assert.equal(h.service.store.state.voiceSttUrl, null);
    assert.deepEqual(applied, ['http://127.0.0.1:8077', null]);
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
    assert.deepEqual(start, ['start', { prompt: 'fix the failing tests', directory: '/repo', title: 'fix the failing tests' }]);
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

test('smoke: selecting a session gates delivery, survives restart and never leaks the token', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const h = await createHarness(dir);
  const turnEvent = (sessionId, eventId, title, reply) => ({
    v: 1,
    requestId: `req_${eventId}`,
    event: {
      id: eventId,
      type: 'turn-finished',
      at: 1_500,
      session: { id: sessionId, parentId: null },
      project: { directory: '/repo' },
      linked: [],
    },
    content: { type: 'turn-finished', sessionTitle: title, reply, replyTruncated: false },
  });
  try {
    const status = await api(h.port, 'GET', '/status');
    assert.equal(status.body.selection.sessionId, 'ses_1');
    assert.equal(status.body.selection.chatId, 100);
    assert.equal('lead' in status.body, false);

    const other = await api(h.port, 'POST', '/session-events', turnEvent('ses_2', 'evt_other', 'Other', 'not for Telegram'));
    assert.equal(other.status, 200);
    await settle();
    await h.service.outbox.drain();
    assert.equal(h.sent.length, 0);
    assert.match(h.service.store.state.recentEvents.at(-1).detail, /not the selected session/);

    const selected = await api(h.port, 'POST', '/session-events', turnEvent('ses_1', 'evt_selected', 'Fix parser', 'selected reply'));
    assert.equal(selected.status, 200);
    await settle();
    await h.service.outbox.drain();
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /selected reply/);

    const removedLead = await api(h.port, 'POST', '/lead', { sessionId: 'ses_1' });
    assert.equal(removedLead.status, 404);
    assert.equal((await api(h.port, 'POST', '/media', {})).status, 404);
    assert.equal((await api(h.port, 'POST', '/notify', {})).status, 404);

    const stateOnDisk = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
    assert.ok(!stateOnDisk.includes(TOKEN), 'state.json must never contain the bot token');
    assert.ok(!h.logs.join('').includes(TOKEN), 'logs must never contain the bot token');

    await h.service.stop();
    const again = await createHarness(dir);
    try {
      assert.equal(again.service.store.selection().sessionId, 'ses_1');
      assert.equal(again.service.store.state.offset, 0);
    } finally {
      await again.service.stop();
    }
  } finally {
    await h.service.stop().catch(() => {});
  }
});

test('smoke: /menu lists projects and selecting a session binds it through Telegram', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const h = await createHarness(dir);
  try {
    await h.service.handleTelegramUpdate({
      update_id: 300,
      message: {
        message_id: 20,
        from: { id: 100, is_bot: false },
        chat: { id: 100, type: 'private' },
        text: '/menu',
      },
    });
    await settle();
    const menuMessage = h.sent.find((message) => /Seed project/.test(message.text) && Array.isArray(message.keyboard));
    assert.ok(menuMessage, 'the project menu is sent');
    const projectButton = menuMessage.keyboard.flat().find((button) => button.callback_data);
    assert.ok(projectButton);

    await h.service.handleTelegramUpdate({
      update_id: 301,
      callback_query: {
        id: 'cb-project',
        from: { id: 100, is_bot: false },
        data: projectButton.callback_data,
        message: { message_id: 501, chat: { id: 100, type: 'private' } },
      },
    });
    await settle();
    const projectEdit = h.edits.find((edit) => /Seed project/.test(edit.text) && /Sessions/.test(edit.text));
    assert.ok(projectEdit, 'the project screen is edited into the same message');
    const sessionButton = projectEdit.keyboard.flat().find((button) => button.callback_data);
    assert.ok(sessionButton);

    await h.service.handleTelegramUpdate({
      update_id: 302,
      callback_query: {
        id: 'cb-session',
        from: { id: 100, is_bot: false },
        data: sessionButton.callback_data,
        message: { message_id: 501, chat: { id: 100, type: 'private' } },
      },
    });
    await settle();
    const status = await api(h.port, 'GET', '/status');
    assert.ok(['ses_seed', 'ses_1'].includes(status.body.selection.sessionId));
    assert.ok(h.edits.some((edit) => /Selected/.test(edit.text)));
  } finally {
    await h.service.stop();
  }
});

test('smoke: deleting the selected session clears the selection and asks for another one', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-smoke-'));
  const h = await createHarness(dir);
  try {
    const deleted = sessionDeletedEvent();
    deleted.event.session.id = 'ses_1';
    const response = await api(h.port, 'POST', '/session-events', deleted);
    assert.equal(response.status, 200);
    await settle();
    await h.service.outbox.drain();
    const status = await api(h.port, 'GET', '/status');
    assert.equal(status.body.selection, null);
    assert.ok(h.sent.some((message) => /Selected session removed/.test(message.text) && /\/menu/.test(message.text)));
  } finally {
    await h.service.stop();
  }
});
