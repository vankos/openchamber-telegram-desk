'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { createDeskService } = require('../service/app');
const { silentLogger } = require('../service/lib/log');
const {
  addedReactions,
  reactionChoice,
  decisionForEmoji,
  decisionForLabel,
  normalizeEmoji,
} = require('../service/lib/reactions');
const { applyChoice, createFormState } = require('../service/lib/forms');

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
const SERVICE_TOKEN = 'service-token-for-reaction-tests';
const CHAT = 100;
const USER = 42;
const LEAD = 'ses_lead';

const reaction = (emoji) => (emoji ? [{ type: 'emoji', emoji }] : []);

const reactionDefaults = () => ({
  chat: { id: CHAT, type: 'private' },
  message_id: 10,
  user: { id: USER, is_bot: false },
  date: 1_000,
  old_reaction: [],
  new_reaction: reaction('👍'),
});

const reactionUpdate = (overrides = {}) => {
  const { message_reaction: nested, update_id = 1, ...flat } = overrides;
  return {
    update_id,
    message_reaction: { ...reactionDefaults(), ...flat, ...(nested ?? {}) },
  };
};

const makeHarness = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-reactions-'));
  const sent = [];
  const edits = [];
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
    async answerCallbackQuery() { return true; },
    async getUpdates() { return []; },
  };
  const host = {
    available: true,
    async readSettings() {
      return { 'bot-token': TOKEN, allowlist: `${CHAT},${USER}`, notify: 'active' };
    },
    async needsConfiguration() { return { saved: true }; },
    sessions: {
      async start() { return { sessionId: 'ses_new', directory: '/repo' }; },
      async send(...args) { hostCalls.push(['send', ...args]); return { sent: true }; },
      async stop() { return { stopped: true }; },
      async status() { return { status: 'idle' }; },
      async answerForm(...args) { hostCalls.push(['answerForm', ...args]); return { answered: true }; },
      async answerPermission(...args) { hostCalls.push(['answerPermission', ...args]); return { answered: true }; },
    },
  };
  const opencode = {
    available: true,
    async listSessions() { return []; },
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
      OPENCHAMBER_SERVICE_DATA_DIR: dir,
    },
    logger: silentLogger,
    clock: () => 1_000,
    startLoops: false,
    hostOverride: host,
    opencodeOverride: opencode,
    telegramOverride: telegram,
    ccOverride: cc,
  });
  await service.start();
  await service.refreshSettings({ force: true });
  service.store.setLeadSession({ sessionId: LEAD, title: 'Lead' });
  return {
    service, dir, sent, edits, hostCalls,
    async close() {
      await service.stop();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
};

const seedPermission = (h, requestId = 'perm_1', messageId = 10, extra = {}) => {
  h.service.store.state.permissions[requestId] = {
    ref: `ref_${requestId}`,
    sessionId: LEAD,
    requestId,
    action: 'bash',
    chatId: CHAT,
    messageId,
    closed: false,
    at: 1_000,
    ...extra,
  };
  return h.service.store.state.permissions[requestId];
};

const seedForm = (h, {
  formId = 'frm_1',
  messageId = 20,
  title = 'Approve the release?',
  field = {
    key: 'ok',
    type: 'string',
    title: 'Approve?',
    required: true,
    options: [{ value: 'yes', label: 'Yes' }, { value: 'no', label: 'No' }],
  },
  extra = {},
} = {}) => {
  const form = {
    sessionId: LEAD,
    formId,
    title,
    sessionTitle: 'Lead',
    chatId: CHAT,
    messageId,
    fields: [field],
    answers: {},
    salt: 'salt',
    closed: false,
    createdAt: 1_000,
    updatedAt: 1_000,
    ...extra,
  };
  h.service.store.state.forms[`${form.sessionId}:${form.formId}`] = form;
  return form;
};

test('emoji and label decisions are exact and normalised', () => {
  assert.equal(normalizeEmoji('❤️'), '❤');
  assert.equal(normalizeEmoji('👍🏻'), '👍');
  assert.equal(decisionForEmoji('👍'), 'yes');
  assert.equal(decisionForEmoji('✅'), 'yes');
  assert.equal(decisionForEmoji('❤️'), 'yes');
  assert.equal(decisionForEmoji('👌'), 'yes');
  assert.equal(decisionForEmoji('👎'), 'no');
  assert.equal(decisionForEmoji('❌'), 'no');
  assert.equal(decisionForEmoji('🔥'), null);
  assert.equal(decisionForLabel('Да'), 'yes');
  assert.equal(decisionForLabel('YES'), 'yes');
  assert.equal(decisionForLabel('ок'), 'yes');
  assert.equal(decisionForLabel('разрешить'), 'yes');
  assert.equal(decisionForLabel('Нет'), 'no');
  assert.equal(decisionForLabel('Cancel'), 'no');
  assert.equal(decisionForLabel('Later'), null);

  assert.deepEqual(addedReactions([], reaction('👍')), ['👍']);
  assert.deepEqual(addedReactions(reaction('👍'), reaction('👍')), []);
  assert.deepEqual(addedReactions(reaction('👍'), []), []);
  assert.deepEqual(addedReactions(reaction('👍'), reaction('✅')), ['✅']);
});

test('a boolean choice can be applied like its Yes/No buttons', () => {
  const form = createFormState(
    { sessionId: LEAD, sessionTitle: 'Lead', chatId: CHAT },
    { id: 'frm_bool', title: 'Ship?', fields: [{ key: 'ok', type: 'boolean', title: 'Ship?', required: true }] },
  );
  assert.equal(reactionChoice(form).yes.value, 'true');
  const chosen = applyChoice(form, 'ok', 'true');
  assert.equal(chosen.ok, true);
  assert.equal(chosen.option.label, 'Yes');
  assert.equal(form.answers.ok, true);
});

test('a 👍 allows a permission and a 👎 denies another', async () => {
  const h = await makeHarness();
  try {
    const allow = seedPermission(h, 'perm_allow', 10);
    await h.service.processUpdate(reactionUpdate());
    assert.deepEqual(h.hostCalls.find((call) => call[0] === 'answerPermission'), [
      'answerPermission', LEAD, 'perm_allow', { decision: 'allow' },
    ]);
    assert.equal(allow.closed, true);
    assert.match(h.edits.at(-1)?.text ?? '', /Allowed once/);

    const deny = seedPermission(h, 'perm_deny', 11);
    await h.service.processUpdate(reactionUpdate({
      message_reaction: {
        ...reactionUpdate().message_reaction,
        message_id: 11,
        new_reaction: reaction('👎'),
      },
    }));
    assert.deepEqual(h.hostCalls.filter((call) => call[0] === 'answerPermission').at(-1), [
      'answerPermission', LEAD, 'perm_deny', { decision: 'deny' },
    ]);
    assert.equal(deny.closed, true);
  } finally {
    await h.close();
  }
});

test('a 👍 answers a question with exactly two yes/no options and edits its card', async () => {
  const h = await makeHarness();
  try {
    const form = seedForm(h);
    await h.service.processUpdate(reactionUpdate({
      message_reaction: { ...reactionUpdate().message_reaction, message_id: 20 },
    }));
    const answer = h.hostCalls.find((call) => call[0] === 'answerForm');
    assert.deepEqual(answer.slice(0, 4), ['answerForm', LEAD, 'frm_1', { ok: 'yes' }]);
    assert.equal(form.closed, true);
    assert.match(h.edits.at(-1)?.text ?? '', /Answer sent to OpenChamber/);
    assert.equal(h.sent.length, 0, 'an answered card does not also go to the lead');
  } finally {
    await h.close();
  }
});

test('a boolean form answers from a reaction too', async () => {
  const h = await makeHarness();
  try {
    const form = seedForm(h, {
      formId: 'frm_bool',
      messageId: 21,
      field: { key: 'ok', type: 'boolean', title: 'Ship it?', required: true },
    });
    await h.service.processUpdate(reactionUpdate({
      message_reaction: { ...reactionUpdate().message_reaction, message_id: 21, new_reaction: reaction('❌') },
    }));
    assert.deepEqual(h.hostCalls.find((call) => call[0] === 'answerForm').slice(0, 4), ['answerForm', LEAD, 'frm_bool', { ok: false }]);
    assert.equal(form.closed, true);
  } finally {
    await h.close();
  }
});

test('an ambiguous question is forwarded to the lead, not answered', async () => {
  const h = await makeHarness();
  try {
    seedForm(h, {
      messageId: 22,
      title: 'Pick a branch',
      field: {
        key: 'branch',
        type: 'string',
        title: 'Branch',
        required: true,
        options: [{ value: 'main', label: 'main' }, { value: 'dev', label: 'dev' }],
      },
    });
    await h.service.processUpdate(reactionUpdate({
      message_reaction: { ...reactionUpdate().message_reaction, message_id: 22 },
    }));
    assert.equal(h.hostCalls.some((call) => call[0] === 'answerForm'), false);
    const send = h.hostCalls.find((call) => call[0] === 'send');
    assert.equal(send[1], LEAD);
    assert.match(send[2], /^Пользователь отреагировал 👍 на вопрос «Pick a branch»\.$/);
  } finally {
    await h.close();
  }
});

test('a closed form, unknown emoji, menu and plain message are forwarded to the lead', async () => {
  const h = await makeHarness();
  try {
    seedForm(h, { formId: 'frm_closed', messageId: 23, extra: { closed: true, title: 'Already closed' } });
    await h.service.processUpdate(reactionUpdate({
      message_reaction: { ...reactionUpdate().message_reaction, message_id: 23 },
    }));
    assert.equal(h.hostCalls.some((call) => call[0] === 'answerForm'), false);
    assert.match(h.hostCalls.find((call) => call[0] === 'send')[2], /на вопрос «Already closed»/);

    h.service.store.state.menuRefs.menu_1 = {
      kind: 'menu', chatId: CHAT, messageId: 24, label: 'queue', expiresAt: 99_999, at: 1_000,
    };
    await h.service.processUpdate(reactionUpdate({
      message_reaction: {
        ...reactionUpdate().message_reaction,
        message_id: 24,
        new_reaction: reaction('🔥'),
      },
    }));
    assert.match(h.hostCalls.filter((call) => call[0] === 'send').at(-1)[2], /отреагировал 🔥 на меню «queue»/);

    h.service.store.recordMessage(CHAT, 25, { sessionId: LEAD, sessionTitle: 'Release session', kind: 'event' });
    await h.service.processUpdate(reactionUpdate({
      message_reaction: {
        ...reactionUpdate().message_reaction,
        message_id: 25,
        new_reaction: reaction('✅'),
      },
    }));
    assert.match(h.hostCalls.filter((call) => call[0] === 'send').at(-1)[2], /на сообщение «Release session»/);
  } finally {
    await h.close();
  }
});

test('removed and repeated reactions are ignored', async () => {
  const h = await makeHarness();
  try {
    const permission = seedPermission(h, 'perm_once', 30);
    // Removal: old has 👍, new is empty.
    await h.service.processUpdate(reactionUpdate({
      message_reaction: {
        ...reactionUpdate().message_reaction,
        message_id: 30,
        old_reaction: reaction('👍'),
        new_reaction: [],
      },
    }));
    assert.equal(h.hostCalls.length, 0);
    assert.equal(permission.closed, false);

    // First addition answers; the same reaction again is a duplicate.
    await h.service.processUpdate(reactionUpdate({
      message_reaction: { ...reactionUpdate().message_reaction, message_id: 30 },
    }));
    const answers = h.hostCalls.filter((call) => call[0] === 'answerPermission');
    assert.equal(answers.length, 1);

    const again = seedPermission(h, 'perm_again', 31);
    await h.service.processUpdate(reactionUpdate({
      message_reaction: { ...reactionUpdate().message_reaction, message_id: 31 },
    }));
    await h.service.processUpdate(reactionUpdate({
      message_reaction: { ...reactionUpdate().message_reaction, message_id: 31 },
    }));
    assert.equal(h.hostCalls.filter((call) => call[0] === 'answerPermission').length, 2);
    assert.equal(again.closed, true);
  } finally {
    await h.close();
  }
});

test('reactions from another chat, a bot or a non-allowed user are ignored', async () => {
  const h = await makeHarness();
  try {
    const permission = seedPermission(h, 'perm_guard', 40);
    const base = reactionUpdate().message_reaction;
    for (const patch of [
      { chat: { id: 999, type: 'private' } },
      { user: { id: USER, is_bot: true } },
      { user: { id: 999, is_bot: false } },
    ]) {
      await h.service.processUpdate({ update_id: 2, message_reaction: { ...base, message_id: 40, ...patch } });
    }
    assert.equal(h.hostCalls.length, 0);
    assert.equal(permission.closed, false);
    assert.equal(h.sent.length, 0);
    assert.equal(h.service.store.state.reactions && Object.keys(h.service.store.state.reactions).length, 0);

    // Primary chat changed: an otherwise allowed user in another chat is ignored.
    h.service.store.setPrimaryChat(200);
    await h.service.processUpdate({ update_id: 3, message_reaction: { ...base, message_id: 40 } });
    assert.equal(h.hostCalls.length, 0);
  } finally {
    await h.close();
  }
});

test('the service polls message_reaction and exposes it in status', async () => {
  const h = await makeHarness();
  try {
    const status = h.service.getStatus();
    assert.deepEqual(status.service.allowedUpdates, ['message', 'callback_query', 'message_reaction']);
  } finally {
    await h.close();
  }
});
