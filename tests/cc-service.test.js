'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createDeskService } = require('../service/app');
const { createLogger } = require('../service/lib/log');
const { parseCallback } = require('../service/lib/callback-data');

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
const SERVICE_TOKEN = 'service-token-for-tests';
const CC_SECRET = 'cc-runtime-token-never-shown';

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

const makeCc = () => {
  const calls = [];
  const items = [{
    id: 'inbox_1',
    status: 'open',
    kind: 'permission',
    title: 'bash',
    action: 'bash',
    resources: ['npm test'],
    message: 'Run?',
    sessionId: 'ses_1',
    sessionTitle: 'Fix parser',
  }];
  return {
    token: CC_SECRET,
    appBases: [],
    calls,
    async status() {
      return {
        ok: true,
        version: '0.1.0',
        inbox: { open: 1, questions: 0 },
        queue: { paused: false, active: 0, queued: 0, waitingApproval: 0 },
        crew: { workers: 0 },
        pulse: { open: 0 },
        policy: 0,
        away: { away: false },
      };
    },
    async inbox({ all = false } = {}) {
      return { items: all ? items : items.filter((item) => item.status === 'open') };
    },
    async answerInbox(id, answer) {
      calls.push(['answerInbox', id, answer]);
      return { ok: true };
    },
    async snoozeInbox(id) {
      calls.push(['snoozeInbox', id]);
      return { ok: true };
    },
    async tasks() {
      return { tasks: [], queue: { paused: false, maxActive: 2, active: 0, queued: 0, waitingApproval: 0, done: 0, failed: 0 } };
    },
    async workers() {
      return { workers: [], summary: { workers: 0, idle: 0, busy: 0, paused: 0 } };
    },
    async pulse() {
      return { alerts: [] };
    },
    async ledger() {
      return { items: [] };
    },
    async away() {
      return { away: { away: false, open: 1, questions: 0, permissions: 1, alerts: 0 } };
    },
    async policy() {
      return { rules: [] };
    },
    async search(q = '', limit = 10) {
      calls.push(['search', q, limit]);
      return { sessions: [] };
    },
    async crewTasks() {
      return { tasks: [] };
    },
  };
};

const createHarness = async (dataDir, { photoOverride = null, voiceOverride = null } = {}) => {
  const logs = [];
  const stream = { write: (line) => logs.push(line) };
  const logger = createLogger({ stream, clock: () => 1_000 });
  const sent = [];
  const edits = [];
  const callbackAnswers = [];
  const commands = [];
  const cc = makeCc();
  const settingsState = { allowlist: '100' };
  const telegram = {
    token: TOKEN,
    setToken() {},
    async getMe() { return { id: 1, username: 'desk_bot' }; },
    async setMyCommands(values) { commands.push(values); return true; },
    async sendMessage(payload) { sent.push(payload); return { message_id: 500 + sent.length }; },
    async editMessageText(payload) { edits.push(payload); return true; },
    async editMessageReplyMarkup() { return true; },
    async answerCallbackQuery(payload) { callbackAnswers.push(payload); return true; },
    async getUpdates() { return []; },
  };
  const host = {
    available: true,
    async readSettings() {
      return { 'bot-token': TOKEN, allowlist: settingsState.allowlist, notify: 'active' };
    },
    async needsConfiguration() { return { saved: true }; },
    sessions: {
      async start(...args) { return { sessionId: 'ses_new', directory: '/repo' }; },
      async send(...args) { return { sent: true }; },
      async stop(...args) { return { stopped: true }; },
      async status(...args) { return { status: 'idle' }; },
      async answerForm(...args) { return { answered: true }; },
      async answerPermission(...args) { return { answered: true }; },
    },
  };
  const opencode = {
    available: true,
    async listSessions() {
      return [{ id: 'ses_lead', title: 'Lead project', parentId: null, directory: '/repo', updatedAt: 900 }];
    },
    async listActiveSessionIds() { return new Set(); },
    async findArchivedSession() { return null; },
    async messages() { return [{ type: 'user', text: 'Real user request' }]; },
  };
  const service = createDeskService({
    env: {
      OPENCHAMBER_SERVICE_PORT: '0',
      OPENCHAMBER_SERVICE_TOKEN: SERVICE_TOKEN,
      OPENCHAMBER_SERVICE_DATA_DIR: dataDir,
      TELEGRAM_DESK_APP_URL: '',
      OPENCHAMBER_APP_URL: '',
      OPENCHAMBER_AGENT_TOOL_URL: '',
    },
    logger,
    clock: () => 1_000,
    startLoops: false,
    hostOverride: host,
    opencodeOverride: opencode,
    telegramOverride: telegram,
    ccOverride: cc,
    photoOverride,
    voiceOverride,
  });
  const { port } = await service.start();
  await service.refreshSettings({ force: true });
  await settle();
  service.store.setLeadSession({ sessionId: 'ses_lead', title: 'Lead project' });
  return { service, port, sent, edits, callbackAnswers, commands, cc, logs, telegram, host, settingsState };
};

const messageUpdate = (id, text, chatId = 100, userId = 100) => ({
  update_id: id,
  message: {
    message_id: 900 + id,
    chat: { id: chatId, type: 'private' },
    from: { id: userId, is_bot: false },
    text,
  },
});

const callbackUpdate = (id, data, chatId = 100, messageId = 501) => ({
  update_id: id,
  callback_query: {
    id: `cb-${id}`,
    from: { id: chatId, is_bot: false },
    data,
    message: { message_id: messageId, chat: { id: chatId, type: 'private' } },
  },
});

const replyUpdate = (id, text, { chatId = 100, userId = 100, messageId = 501 } = {}) => ({
  update_id: id,
  message: {
    message_id: 1_000 + id,
    chat: { id: chatId, type: 'private' },
    from: { id: userId, is_bot: false },
    text,
    reply_to_message: {
      message_id: messageId,
      from: { id: 1, is_bot: true, username: 'desk_bot' },
    },
  },
});

const openFindPrompt = async (h) => {
  const opened = await h.service.menu.open({ chatId: 100, screen: { name: 'find' } });
  assert.equal(opened.ok, true);
  assert.equal(h.sent.length, 1);
  const messageId = opened.messageId;
  const search = h.sent[0].keyboard.flat().find((button) => button.text.includes('Search'));
  await h.service.handleTelegramUpdate(callbackUpdate(2, search.callback_data, 100, messageId));
  assert.match(h.edits.at(-1).text, /Reply to this message/);
  return messageId;
};

test('/cc opens the menu for an allowlisted chat while a lead is set and sends no session events', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-cc-service-'));
  const h = await createHarness(dir);
  try {
    const beforeEvents = h.service.store.state.stats.events;
    await h.service.handleTelegramUpdate(messageUpdate(1, '/cc'));
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /Chamber Control/);
    assert.ok(h.sent[0].keyboard.length > 0);
    assert.equal(h.service.store.leadSession().sessionId, 'ses_lead');
    assert.equal(h.service.outbox.size, 0);
    assert.equal(h.service.store.state.stats.events, beforeEvents);
    assert.equal(h.service.store.state.recentEvents.length, 0);

    const now = h.sent[0].keyboard.flat().find((button) => button.text.includes('Now'));
    const parsed = parseCallback(now.callback_data);
    assert.equal(parsed.kind, 'm');
    await h.service.handleTelegramUpdate(callbackUpdate(2, now.callback_data, 100, h.sent[0].message_id ?? 501));
    assert.equal(h.edits.length, 1);
    assert.match(h.edits[0].text, /Now/);
    assert.equal(h.service.store.leadSession().sessionId, 'ses_lead');
    assert.equal(h.service.outbox.size, 0);
    assert.equal(h.service.store.state.stats.events, beforeEvents);
    assert.equal(h.service.store.state.recentEvents.length, 0);
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('/cc is ignored for a chat outside the allowlist and its callbacks are refused', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-cc-deny-'));
  const h = await createHarness(dir);
  try {
    await h.service.handleTelegramUpdate(messageUpdate(1, '/cc', 999, 999));
    assert.equal(h.sent.length, 0);
    const before = h.edits.length;
    const forged = 'td1:m:abcdefghij';
    await h.service.handleTelegramUpdate(callbackUpdate(2, forged, 999, 501));
    assert.equal(h.edits.length, before);
    assert.match(h.callbackAnswers.at(-1).text, /Not allowed/);
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a Telegram photo uses the largest size, routes to the lead and is acknowledged', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-photo-route-'));
  const photos = [];
  const h = await createHarness(dir, {
    photoOverride: { sendPhoto: async (args) => { photos.push(args); } },
  });
  try {
    await h.service.handleTelegramUpdate({
      update_id: 20,
      message: {
        message_id: 20,
        chat: { id: 100, type: 'private' },
        from: { id: 100, is_bot: false },
        photo: [
          { file_id: 'small', width: 10, height: 10, file_size: 100 },
          { file_id: 'large', width: 80, height: 80, file_size: 900 },
        ],
        caption: '  Look at this  ',
      },
    });
    assert.equal(photos.length, 1);
    assert.equal(photos[0].sessionId, 'ses_lead');
    assert.equal(photos[0].media.fileId, 'large');
    assert.equal(photos[0].media.kind, 'photo');
    assert.equal(photos[0].caption, 'Look at this');
    assert.match(h.sent.at(-1).text, /Photo sent/);

    await h.service.handleTelegramUpdate({
      update_id: 21,
      message: {
        message_id: 21,
        chat: { id: 100, type: 'private' },
        from: { id: 100, is_bot: false },
        media_group_id: 'album_1',
        document: { file_id: 'doc_1', mime_type: 'image/png', file_name: 'scan.png', file_size: 200 },
      },
    });
    assert.equal(photos.length, 2);
    assert.equal(photos[1].media.kind, 'document');
    assert.equal(photos[1].media.name, 'scan.png');
    assert.equal(photos[1].album, true);
    assert.match(h.sent.at(-1).text, /Image from an album/);

    h.service.store.clearLeadSession();
    const before = photos.length;
    await h.service.handleTelegramUpdate({
      update_id: 22,
      message: {
        message_id: 22,
        chat: { id: 100, type: 'private' },
        from: { id: 100, is_bot: false },
        photo: [{ file_id: 'no_lead', width: 10, height: 10, file_size: 100 }],
      },
    });
    assert.equal(photos.length, before);
    assert.match(h.sent.at(-1).text, /No Telegram lead/);
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('/cc and /questions are in the bot command list and the help text', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-cc-help-'));
  const h = await createHarness(dir);
  try {
    const list = h.commands.at(-1) ?? [];
    assert.ok(list.some((item) => item.command === 'cc'
      && item.description === 'Chamber Control menu: now, questions, crew, pulse'));
    assert.ok(list.some((item) => item.command === 'questions'
      && item.description === 'Pending questions from the lead'));
    assert.ok(!list.some((item) => item.command === 'send' || item.command === 'stop'));
    await h.service.handleTelegramUpdate(messageUpdate(1, '/help'));
    assert.match(h.sent.at(-1).text, /\/cc — Chamber Control menu: now, questions, crew, pulse/);
    assert.match(h.sent.at(-1).text, /\/questions — pending questions from the lead/);
    assert.doesNotMatch(h.sent.at(-1).text, /\/send/);
    assert.doesNotMatch(h.sent.at(-1).text, /\/stop/);
    assert.match(h.sent.at(-1).text, /plain message/);

    await h.service.handleTelegramUpdate(messageUpdate(2, '/questions'));
    assert.match(h.sent.at(-1).text, /❓ <b>Questions<\/b>/);
    assert.match(h.sent.at(-1).text, /No pending questions/);
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('the CC runtime token never reaches state, messages or logs', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-cc-secret-'));
  const h = await createHarness(dir);
  try {
    await h.service.handleTelegramUpdate(messageUpdate(1, '/cc'));
    const now = h.sent[0].keyboard.flat().find((button) => button.text.includes('Now'));
    await h.service.handleTelegramUpdate(callbackUpdate(2, now.callback_data, 100, h.sent[0].message_id ?? 501));
    await h.service.store.flush();
    const state = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
    assert.ok(!state.includes(CC_SECRET));
    assert.ok(!JSON.stringify(h.sent).includes(CC_SECRET));
    assert.ok(!JSON.stringify(h.edits).includes(CC_SECRET));
    assert.ok(!JSON.stringify(h.logs).includes(CC_SECRET));
    assert.ok(!state.includes(SERVICE_TOKEN));
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a non-allowlisted or unpaired chat cannot use a menu prompt reply to call CC', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-cc-prompt-deny-'));
  const h = await createHarness(dir);
  try {
    const promptId = await openFindPrompt(h);
    h.settingsState.allowlist = '';
    h.service.store.removePairedId(100);
    await h.service.refreshSettings({ force: true });
    const sentBefore = h.sent.length;
    const editsBefore = h.edits.length;
    const callsBefore = h.cc.calls.length;
    await h.service.handleTelegramUpdate(replyUpdate(4, 'private query', { messageId: promptId }));
    assert.equal(h.sent.length, sentBefore);
    assert.equal(h.edits.length, editsBefore);
    assert.equal(h.cc.calls.length, callsBefore);
    assert.equal(h.service.store.leadSession().sessionId, 'ses_lead');
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('an allowlisted prompt reply still works while a lead is set', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-cc-prompt-allow-'));
  const h = await createHarness(dir);
  try {
    const promptId = await openFindPrompt(h);
    const sentBefore = h.sent.length;
    await h.service.handleTelegramUpdate(replyUpdate(4, 'fix', { messageId: promptId }));
    assert.equal(h.sent.length, sentBefore);
    assert.match(h.edits.at(-1).text, /🧭 Sessions/);
    assert.match(h.edits.at(-1).text, /📥 Inbox/);
    assert.match(h.edits.at(-1).text, /🧵 Tasks/);
    assert.match(h.edits.at(-1).text, /📜 Ledger/);
    assert.ok(h.cc.calls.some((call) => call[0] === 'search' && call[1] === 'fix'));
    assert.equal(h.service.store.leadSession().sessionId, 'ses_lead');
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a non-lead session event stays gated after menu use', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-cc-gate-'));
  const h = await createHarness(dir);
  try {
    await h.service.handleTelegramUpdate(messageUpdate(1, '/cc'));
    assert.equal(h.sent.length, 1);
    const before = h.sent.length;
    const question = {
      v: 1,
      requestId: 'req_other',
      event: {
        id: 'evt_other',
        type: 'question-asked',
        at: 2_000,
        session: { id: 'ses_other', parentId: null },
        project: { directory: '/repo' },
        linked: [],
        question: { kind: 'form', id: 'frm_other' },
      },
      content: {
        type: 'question-asked',
        sessionTitle: 'Other session',
        ask: { kind: 'form', id: 'frm_other', title: 'Pick', fields: [] },
      },
    };
    const result = await h.service.sessionEvents.handle(question);
    await settle();
    await h.service.outbox.drain();
    assert.equal(result.ok, true);
    assert.equal(result.ignored, true);
    assert.equal(h.sent.length, before);
    assert.equal(h.service.outbox.size, 0);
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('/voice-status is bearer-protected and returns the voice card', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-voice-status-'));
  const voiceOverride = {
    async statusInfo() {
      return {
        sidecar: {
          configured: true,
          url: 'http://127.0.0.1:8077',
          healthUrl: 'http://127.0.0.1:8077/health',
          up: true,
          model: 'gigaam-v3-e2e-rnnt',
          uptimeSeconds: 12,
          latencyMs: 3,
        },
        target: 'sidecar',
        targetLabel: 'GigaAM sidecar',
        model: 'gigaam-v3-e2e-rnnt',
        fallback: false,
        status: { available: true, activeModel: 'gigaam-v3-e2e-rnnt' },
        lastTranscript: {
          text: 'hello from voice',
          chars: 15,
          truncated: false,
          at: 1_000,
          model: 'gigaam-v3-e2e-rnnt',
          target: 'sidecar',
          durationMs: 250,
        },
      };
    },
  };
  const h = await createHarness(dir, { voiceOverride });
  try {
    const base = `http://127.0.0.1:${h.port}/voice-status`;
    const unauthorized = await fetch(base);
    assert.equal(unauthorized.status, 401);

    const response = await fetch(base, { headers: { Authorization: `Bearer ${SERVICE_TOKEN}` } });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.voice.target, 'sidecar');
    assert.equal(body.voice.sidecar.up, true);
    assert.equal(body.voice.model, 'gigaam-v3-e2e-rnnt');
    assert.equal(body.voice.lastTranscript.text, 'hello from voice');
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('/voice-config is bearer-protected, saves the sidecar URL and applies it without a restart', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-voice-config-'));
  const stored = { url: null };
  const statusFor = () => ({
    sidecar: {
      configured: Boolean(stored.url),
      source: stored.url ? 'setting' : 'default',
      url: stored.url || 'http://127.0.0.1:8077',
      healthUrl: `${stored.url || 'http://127.0.0.1:8077'}/health`,
      up: true,
      model: 'gigaam-v3-e2e-rnnt',
      uptimeSeconds: 12,
      latencyMs: 1,
    },
    target: stored.url ? 'sidecar' : 'openchamber',
    targetLabel: stored.url ? 'GigaAM sidecar' : 'OpenChamber local',
    model: stored.url ? 'gigaam-v3-e2e-rnnt' : 'whisper-large-v3-turbo-int8',
    fallback: false,
    status: { available: true, activeModel: stored.url ? 'gigaam-v3-e2e-rnnt' : 'whisper-large-v3-turbo-int8' },
    lastTranscript: null,
  });
  const voiceOverride = {
    async statusInfo() { return statusFor(); },
    configInfo() {
      return {
        url: stored.url || 'http://127.0.0.1:8077',
        source: stored.url ? 'setting' : 'default',
        configured: Boolean(stored.url),
        stored: stored.url || null,
        envSet: false,
        defaultUrl: 'http://127.0.0.1:8077',
        fallbackToApp: true,
      };
    },
    setSidecarUrl(url) { stored.url = url; },
  };
  const h = await createHarness(dir, { voiceOverride });
  try {
    const base = `http://127.0.0.1:${h.port}/voice-config`;
    const headers = { Authorization: `Bearer ${SERVICE_TOKEN}`, 'Content-Type': 'application/json' };
    assert.equal((await fetch(base)).status, 401);

    let response = await fetch(base, { headers });
    assert.equal(response.status, 200);
    let body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.voice.source, 'default');
    assert.equal(body.voice.configured, false);

    response = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'http://127.0.0.1:8077/' }),
    });
    assert.equal(response.status, 200);
    body = await response.json();
    assert.equal(body.ok, true);
    assert.equal(body.config.source, 'setting');
    assert.equal(body.config.url, 'http://127.0.0.1:8077');
    assert.equal(body.voice.target, 'sidecar');
    assert.equal(body.voice.model, 'gigaam-v3-e2e-rnnt');
    assert.equal(h.service.store.state.voiceSttUrl, 'http://127.0.0.1:8077');
    assert.equal(stored.url, 'http://127.0.0.1:8077');
    const saved = await fs.readFile(path.join(dir, 'state.json'), 'utf8');
    assert.match(saved, /"voiceSttUrl":"http:\/\/127\.0\.0\.1:8077"/);

    const status = await fetch(`http://127.0.0.1:${h.port}/voice-status`, { headers });
    const statusBody = await status.json();
    assert.equal(statusBody.voice.sidecar.configured, true);
    assert.equal(statusBody.voice.sidecar.source, 'setting');
    assert.equal(statusBody.voice.target, 'sidecar');

    response = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: 'not-a-url' }),
    });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /full http/);
    assert.equal(h.service.store.state.voiceSttUrl, 'http://127.0.0.1:8077');

    response = await fetch(base, {
      method: 'POST',
      headers,
      body: JSON.stringify({ url: null }),
    });
    assert.equal(response.status, 200);
    body = await response.json();
    assert.equal(body.config.source, 'default');
    assert.equal(body.config.configured, false);
    assert.equal(h.service.store.state.voiceSttUrl, null);
    assert.equal(stored.url, null);
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a saved voice sidecar URL is applied when the service starts', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-voice-config-start-'));
  await fs.writeFile(path.join(dir, 'state.json'), JSON.stringify({
    voiceSttUrl: 'http://127.0.0.1:8078',
    voiceSttUrlSetAt: 500,
  }), { mode: 0o600 });
  const applied = [];
  const voiceOverride = {
    setSidecarUrl(url) { applied.push(url); },
    async statusInfo() { return null; },
    configInfo() { return null; },
  };
  const h = await createHarness(dir, { voiceOverride });
  try {
    assert.deepEqual(applied, ['http://127.0.0.1:8078']);
    assert.equal(h.service.store.voiceSidecarUrl(), 'http://127.0.0.1:8078');
    assert.equal(h.service.store.state.voiceSttUrlSetAt, 500);
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('crew notifications are on by default and the panel toggle is bearer-protected', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-crew-notify-'));
  const h = await createHarness(dir);
  try {
    const base = `http://127.0.0.1:${h.port}`;
    const headers = { Authorization: `Bearer ${SERVICE_TOKEN}`, 'Content-Type': 'application/json' };

    let status = await (await fetch(`${base}/status`, { headers })).json();
    assert.equal(status.crewNotices.enabled, true, 'default is on');
    assert.equal(status.crewNotices.initialized, false);

    let response = await fetch(`${base}/crew-notify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(response.status, 200);
    status = await (await fetch(`${base}/status`, { headers })).json();
    assert.equal(status.crewNotices.enabled, false);

    response = await fetch(`${base}/crew-notify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: 'yes' }),
    });
    assert.equal(response.status, 400);
    response = await fetch(`${base}/crew-notify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(response.status, 401, 'the toggle route is bearer-protected');

    const enabled = await (await fetch(`${base}/crew-notify`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ enabled: true }),
    })).json();
    assert.equal(enabled.ok, true);
    assert.equal(enabled.crewNotices.enabled, true);
    await settle(80);
    status = await (await fetch(`${base}/status`, { headers })).json();
    assert.equal(status.crewNotices.initialized, true, 'enabling seeds from the CC task list');
    assert.equal(h.sent.length, 0, 'seeding does not send a notice');
  } finally {
    await h.service.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
