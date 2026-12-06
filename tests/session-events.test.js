'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { createOutbox } = require('../service/lib/outbox');
const { createSessionEvents, validateSessionEvent } = require('../service/lib/session-events');
const { createAnswerEngine } = require('../service/lib/answers');
const { silentLogger } = require('../service/lib/log');
const { removeDir } = require('./helpers/remove-dir');

const settle = () => new Promise((resolve) => setTimeout(resolve, 15));

const baseEvent = (type, extra = {}) => ({
  v: 1,
  requestId: `req_${type}`,
  event: {
    id: `evt_${type}_${Math.random().toString(36).slice(2)}`,
    type,
    at: 1_000,
    session: { id: 'ses_1', parentId: null },
    project: { directory: '/repo' },
    linked: [],
    ...extra,
  },
});

const turnFinished = (reply) => {
  const request = baseEvent('turn-finished');
  request.content = { type: 'turn-finished', sessionTitle: 'Lead', reply, replyTruncated: false };
  return request;
};

const makeHarness = async ({
  notifySetting = 'active',
  rich = false,
  opencode = { messages: async () => [{ type: 'user', text: 'Real user request' }] },
} = {}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-events-'));
  let now = 1_000_000;
  const store = new Store({ dir, clock: () => now, logger: silentLogger });
  await store.load();
  store.setPrimaryChat(100);
  store.addPairedId(100);
  const sent = [];
  const richSent = [];
  const edits = [];
  const photos = [];
  const telegram = {
    async sendMessage(payload) {
      sent.push(payload);
      return { message_id: 500 + sent.length };
    },
    async sendPhoto(payload) {
      photos.push({ type: 'photo', ...payload });
      return { message_id: 900 + photos.length };
    },
    async sendMediaGroup(payload) {
      photos.push({ type: 'group', ...payload });
      return payload.photos.map((_, index) => ({ message_id: 950 + index }));
    },
    async editMessageText(payload) {
      edits.push(payload);
      return true;
    },
  };
  if (rich) {
    telegram.sendRichMessage = async (payload) => {
      richSent.push(payload);
      return { message_id: 800 + richSent.length };
    };
  }
  const hostCalls = [];
  let hostStatus = 'idle';
  let hostStatusError = null;
  const host = {
    available: true,
    sessions: {
      async status() {
        if (hostStatusError) throw Object.assign(new Error(hostStatusError), { code: 'HOST_UNAVAILABLE' });
        return { status: hostStatus };
      },
      async answerForm(...args) { hostCalls.push(['answerForm', ...args]); return { answered: true }; },
      async answerPermission(...args) { hostCalls.push(['answerPermission', ...args]); return { answered: true }; },
    },
  };
  const outbox = createOutbox({ store, telegram, logger: silentLogger, clock: () => now });
  const events = createSessionEvents({
    store,
    host,
    telegram,
    outbox,
    opencode,
    logger: silentLogger,
    getSettings: () => ({ notifySetting }),
    clock: () => now,
  });
  const answers = createAnswerEngine({ store, host, telegram, logger: silentLogger, clock: () => now });
  return {
    dir,
    store,
    sent,
    richSent,
    edits,
    photos,
    hostCalls,
    outbox,
    events,
    answers,
    telegram,
    setHostStatus: (value) => { hostStatus = value; hostStatusError = null; },
    failHostStatus: (message = 'host unavailable') => { hostStatusError = message; },
    advance: (ms) => { now += ms; },
    now: () => now,
  };
};

test('validates the session event wire shape', () => {
  const request = baseEvent('turn-finished');
  request.content = { type: 'turn-finished', sessionTitle: 'Fix', reply: 'done', replyTruncated: false };
  assert.ok(validateSessionEvent(request));
  assert.equal(validateSessionEvent({ v: 2 }), null);
  assert.equal(validateSessionEvent({ ...request, event: { ...request.event, type: 'unknown' } }), null);
  assert.equal(validateSessionEvent({ ...request, content: { type: 'turn-failed' } }), null);
  assert.equal(validateSessionEvent(JSON.stringify(request)).event.id, request.event.id);
});

test('question-asked creates a card, refs and a persisted form', async () => {
  const h = await makeHarness();
  const request = baseEvent('question-asked', { question: { kind: 'form', id: 'frm_1' } });
  request.content = {
    type: 'question-asked',
    sessionTitle: 'Fix parser',
    ask: {
      kind: 'form',
      id: 'frm_1',
      title: 'Pick a branch',
      fields: [{
        key: 'choice',
        type: 'string',
        title: 'Branch',
        required: true,
        options: [{ value: 'main', label: 'main' }, { value: 'dev', label: 'dev' }],
      }],
    },
  };
  const result = await h.events.handle(request);
  assert.equal(result.ok, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /Pick a branch/);
  assert.equal(h.sent[0].keyboard.length, 2);
  const form = h.store.state.forms['ses_1:frm_1'];
  assert.ok(form);
  assert.equal(form.messageId, 501);
  assert.equal(form.chatId, 100);
  assert.ok(Object.values(h.store.state.refs).some((ref) => ref.value === 'main'));
  assert.equal(h.store.messageRoute(100, 501).sessionId, 'ses_1');
});

test('permission-asked creates Allow/Deny buttons and stores the request', async () => {
  const h = await makeHarness();
  const request = baseEvent('permission-asked', { permission: { requestId: 'perm_1' } });
  request.content = {
    type: 'permission-asked',
    sessionTitle: 'Fix parser',
    action: 'bash',
    resources: ['git push'],
    message: 'Push the branch?',
  };
  await h.events.handle(request);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  const buttons = h.sent[0].keyboard.flat();
  assert.equal(buttons.length, 2);
  assert.match(buttons[0].text, /Allow once/);
  assert.match(buttons[1].text, /Deny/);
  const permission = h.store.state.permissions.perm_1;
  assert.ok(permission);
  assert.equal(permission.messageId, 501);
  assert.equal(permission.closed, false);
});

test('only a turn started by a real user message reaches Telegram', async () => {
  let messages = [
    { type: 'assistant', text: 'Done' },
    { type: 'user', text: 'Please fix the parser' },
  ];
  const h = await makeHarness({
    notifySetting: 'all',
    opencode: { messages: async () => messages },
  });

  const userTurn = turnFinished('Done');
  assert.equal((await h.events.handle(userTurn)).ok, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /Done/);

  messages = [
    { type: 'assistant', text: 'Done' },
    { type: 'user', text: '# Crew chat #Galera project reports\nThread: #Galera project reports' },
  ];
  const crewTurn = turnFinished('Done');
  assert.equal((await h.events.handle(crewTurn)).ok, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1, 'Crew chat turn is suppressed');
  assert.equal(h.store.state.recentEvents.find((event) => event.id === crewTurn.event.id).delivery, 'suppressed');

  messages = [
    { type: 'assistant', text: 'Done' },
    { type: 'user', text: 'Run this task', metadata: { openchamber: { promptedBy: { sessionID: 'ses_lead' } } } },
  ];
  const workerTurn = turnFinished('Done');
  assert.equal((await h.events.handle(workerTurn)).ok, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1, 'worker prompt is suppressed');

  messages = [
    { type: 'assistant', text: 'NO REPLY' },
    { type: 'user', text: 'Please fix the parser' },
  ];
  const noReplyTurn = turnFinished('NO REPLY');
  assert.equal((await h.events.handle(noReplyTurn)).ok, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1, 'NO REPLY is suppressed');
  assert.equal(h.store.state.recentEvents.find((event) => event.id === noReplyTurn.event.id).delivery, 'suppressed');

  messages = [
    { type: 'user', text: '# Crew chat #Galera project reports\nFrom: QA (worker)' },
  ];
  const failed = baseEvent('turn-failed');
  failed.content = { type: 'turn-failed', sessionTitle: 'Lead', error: { type: 'error', message: 'tool failed' } };
  assert.equal((await h.events.handle(failed)).ok, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1, 'a Crew chat failure is suppressed');
});

test('an unreadable turn origin fails closed', async () => {
  const h = await makeHarness({
    notifySetting: 'all',
    opencode: { messages: async () => { throw Object.assign(new Error('history unavailable'), { code: 'OPENCODE_UNAVAILABLE' }); } },
  });
  const request = turnFinished('Done');
  assert.equal((await h.events.handle(request)).ok, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 0);
  assert.equal(h.store.state.recentEvents.find((event) => event.id === request.event.id).delivery, 'suppressed');

  const none = await makeHarness({ notifySetting: 'all', opencode: null });
  const noClassifier = turnFinished('Done');
  assert.equal((await none.events.handle(noClassifier)).ok, true);
  await settle();
  await none.outbox.drain();
  assert.equal(none.sent.length, 0);
});

test('a duplicate turn-finished event is not forwarded twice', async () => {
  const messages = [
    { type: 'assistant', text: 'Done' },
    { type: 'user', text: 'Please fix the parser' },
  ];
  const h = await makeHarness({
    notifySetting: 'all',
    opencode: { messages: async () => messages },
  });
  const request = turnFinished('Done');
  assert.equal((await h.events.handle(request)).ok, true);
  assert.equal((await h.events.handle(request)).duplicate, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
});

test('turn-finished notifies only watched sessions in active mode', async () => {
  const h = await makeHarness();
  const request = baseEvent('turn-finished');
  request.content = { type: 'turn-finished', sessionTitle: 'Background', reply: 'done', replyTruncated: false };
  await h.events.handle(request);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 0);
  assert.equal(h.store.state.recentEvents.at(-1).delivery, 'suppressed');

  const watched = baseEvent('turn-finished');
  watched.event.session.id = 'ses_2';
  watched.content = { type: 'turn-finished', sessionTitle: 'Watched', reply: 'done', replyTruncated: false };
  h.store.watchSession('ses_2');
  await h.events.handle(watched);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /Watched/);
});

test('the bound lead delivers two quick turn-finished notices', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  h.store.setLeadSession({ sessionId: 'ses_lead', title: 'Lead session' });
  h.store.touchSession('ses_lead', { title: 'Lead session', status: 'busy' });

  const first = baseEvent('turn-finished', { session: { id: 'ses_lead', parentId: null } });
  first.event.at = h.now() - 18_000;
  first.content = { type: 'turn-finished', sessionTitle: 'Lead session', reply: 'first', replyTruncated: false };
  await h.events.handle(first);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.equal(h.store.state.recentEvents.find((entry) => entry.id === first.event.id).delivery, 'sent');

  const second = baseEvent('turn-finished', { session: { id: 'ses_lead', parentId: null } });
  second.event.at = h.now();
  second.content = { type: 'turn-finished', sessionTitle: 'Lead session', reply: 'second', replyTruncated: false };
  await h.events.handle(second);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 2, 'the 20-second per-session cooldown must not suppress the lead');
  assert.match(h.sent[0].text, /first/);
  assert.match(h.sent[1].text, /second/);
  assert.equal(h.store.state.recentEvents.find((entry) => entry.id === second.event.id).delivery, 'sent');
});

test('without a lead the per-session cooldown still suppresses a quick repeat', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  const first = baseEvent('turn-finished');
  first.event.at = h.now() - 18_000;
  first.content = { type: 'turn-finished', sessionTitle: 'Background', reply: 'first', replyTruncated: false };
  await h.events.handle(first);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);

  const second = baseEvent('turn-finished');
  second.event.at = h.now();
  second.content = { type: 'turn-finished', sessionTitle: 'Background', reply: 'second', replyTruncated: false };
  await h.events.handle(second);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  const recent = h.store.state.recentEvents.find((entry) => entry.id === second.event.id);
  assert.equal(recent.delivery, 'suppressed');
  assert.equal(recent.detail, 'per-session cooldown');
});

test('the bound lead bypasses the global rate limit too', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  h.store.setLeadSession({ sessionId: 'ses_lead', title: 'Lead session' });
  h.store.state.recentEvents = Array.from({ length: 10 }, (_, index) => ({
    id: `evt_old_${index}`,
    type: 'turn-finished',
    sessionId: 'ses_other',
    at: h.now() - 1_000,
    delivery: 'sent',
  }));
  const request = baseEvent('turn-finished', { session: { id: 'ses_lead', parentId: null } });
  request.event.at = h.now();
  request.content = { type: 'turn-finished', sessionTitle: 'Lead session', reply: 'after the limit', replyTruncated: false };
  await h.events.handle(request);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /after the limit/);
});

test('turn-finished sends a rich message when Telegram supports it', async () => {
  const h = await makeHarness({ notifySetting: 'all', rich: true });
  const request = baseEvent('turn-finished');
  request.content = {
    type: 'turn-finished',
    sessionTitle: 'Fix *parser*',
    reply: '**Done.**\n\n```js\nconst x = 1;\n```',
    replyTruncated: false,
  };
  await h.events.handle(request);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 0);
  assert.equal(h.richSent.length, 1);
  assert.match(h.richSent[0].rich.markdown, /\*\*Done\.\*\*/);
  assert.match(h.richSent[0].rich.markdown, /Fix \\\*parser\\\*/);
  assert.equal(h.store.messageRoute(100, 801).sessionId, 'ses_1');
  assert.equal(h.store.state.outbox.length, 0);
});

test('turn-finished splits a reply too large for one rich message', async () => {
  const h = await makeHarness({ notifySetting: 'all', rich: true });
  const request = baseEvent('turn-finished');
  request.content = {
    type: 'turn-finished',
    sessionTitle: 'Huge',
    reply: 'z'.repeat(40000),
    replyTruncated: true,
  };
  await h.events.handle(request);
  await settle();
  await h.outbox.drain();
  assert.equal(h.richSent.length, 0);
  assert.ok(h.sent.length > 1);
  assert.ok(h.sent.every((message) => message.text.length <= 4096));
  assert.match(h.sent[0].text, /finished/);
  assert.match(h.sent.at(-1).text, /truncated by OpenChamber/);
  for (let index = 0; index < h.sent.length; index += 1) {
    assert.equal(h.store.messageRoute(100, 501 + index).sessionId, 'ses_1');
  }
  assert.equal(h.store.state.stats.sent, 1);
});

test('turn-finished is suppressed in off mode and for subagents', async () => {
  const off = await makeHarness({ notifySetting: 'off' });
  off.store.watchSession('ses_1');
  const request = baseEvent('turn-finished');
  request.content = { type: 'turn-finished', sessionTitle: 'No', reply: 'done', replyTruncated: false };
  await off.events.handle(request);
  await settle();
  assert.equal(off.sent.length, 0);

  const sub = await makeHarness({ notifySetting: 'all' });
  const child = baseEvent('turn-finished', { session: { id: 'ses_child', parentId: 'ses_parent' } });
  child.content = { type: 'turn-finished', sessionTitle: 'Child', reply: 'done', replyTruncated: false };
  await sub.events.handle(child);
  await settle();
  assert.equal(sub.sent.length, 0);
});

test('duplicate event ids are ignored', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  const request = baseEvent('turn-finished');
  request.content = { type: 'turn-finished', sessionTitle: 'Once', reply: 'done', replyTruncated: false };
  await h.events.handle(request);
  await h.events.handle(request);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
});

test('page questions are notices with a session route', async () => {
  const h = await makeHarness();
  const request = baseEvent('question-asked', { question: { kind: 'page', id: 'page_1' } });
  request.content = {
    type: 'question-asked',
    sessionTitle: 'Fix parser',
    ask: { kind: 'page', id: 'page_1', title: 'Choose a layout' },
  };
  await h.events.handle(request);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /cannot be answered from a service/);
  assert.equal(h.store.messageRoute(100, 501).sessionId, 'ses_1');
});

test('session-deleted drops the session and closes its cards without touching routes', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  const question = baseEvent('question-asked', { question: { kind: 'form', id: 'frm_1' } });
  question.content = {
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
        options: [{ value: 'main', label: 'main' }],
      }],
    },
  };
  await h.events.handle(question);
  const permission = baseEvent('permission-asked', { permission: { requestId: 'perm_1' } });
  permission.content = {
    type: 'permission-asked',
    sessionTitle: 'Fix parser',
    action: 'bash',
    resources: ['git push'],
    message: 'Push?',
  };
  await h.events.handle(permission);
  const other = baseEvent('question-asked', {
    session: { id: 'ses_2', parentId: null },
    question: { kind: 'form', id: 'frm_2' },
  });
  other.content = {
    type: 'question-asked',
    sessionTitle: 'Other session',
    ask: {
      kind: 'form',
      id: 'frm_2',
      title: 'Keep me',
      fields: [{ key: 'note', type: 'string', title: 'Note', required: true }],
    },
  };
  await h.events.handle(other);
  h.store.setLastSessionList(100, ['ses_1', 'ses_2']);
  await settle();
  await h.outbox.drain();

  const form = h.store.state.forms['ses_1:frm_1'];
  const permissionEntry = h.store.state.permissions.perm_1;
  assert.ok(form);
  assert.ok(permissionEntry);
  assert.equal(h.store.messageRoute(100, form.messageId).sessionId, 'ses_1');
  assert.equal(h.store.messageRoute(100, permissionEntry.messageId).sessionId, 'ses_1');
  assert.ok(h.store.state.sessionRegistry.ses_1);
  assert.equal(h.store.isWatched('ses_1'), true);

  const result = await h.events.handle(baseEvent('session-deleted'));
  assert.equal(result.ok, true);

  assert.equal(h.store.state.sessionRegistry.ses_1, undefined);
  assert.equal(h.store.isWatched('ses_1'), false);
  assert.ok(h.store.state.sessionRegistry.ses_2);
  assert.equal(h.store.state.forms['ses_1:frm_1'].closed, true);
  assert.equal(h.store.state.forms['ses_2:frm_2'].closed, false);
  assert.equal(h.store.state.permissions.perm_1.closed, true);
  assert.equal(h.store.messageRoute(100, form.messageId).sessionId, 'ses_1');
  assert.equal(h.store.messageRoute(100, permissionEntry.messageId).sessionId, 'ses_1');
  assert.deepEqual(h.store.lastSessionList(100), [null, 'ses_2']);
  assert.equal(h.store.state.outbox.filter((item) => item.sessionId === 'ses_1').length, 0);
  assert.ok(h.edits.some((edit) => edit.messageId === form.messageId && /deleted in OpenChamber/.test(edit.text)));
  assert.ok(h.edits.some((edit) => edit.messageId === permissionEntry.messageId && /deleted in OpenChamber/.test(edit.text)));

  // Old buttons stay recognisable but close as stale; no answer reaches the host.
  const formRef = Object.entries(h.store.state.refs)
    .find(([, payload]) => payload.kind === 'question' && payload.sessionId === 'ses_1');
  assert.ok(formRef);
  const press = await h.answers.chooseOption(formRef[1]);
  assert.equal(press.ok, false);
  assert.equal(press.stale, true);
  const permissionPress = await h.answers.answerPermission(permissionEntry, 'allow');
  assert.equal(permissionPress.ok, false);
  assert.equal(permissionPress.stale, true);
  assert.equal(h.hostCalls.filter((call) => String(call[0]).startsWith('answer')).length, 0);

  const counts = h.events.pendingCounts();
  assert.equal(counts.bySession.get('ses_1'), undefined);
  assert.equal(counts.bySession.get('ses_2'), 1);
});

test('session-deleted for an unknown session is harmless', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  h.store.touchSession('ses_keep', { title: 'Keep' });
  const result = await h.events.handle(baseEvent('session-deleted'));
  assert.equal(result.ok, true);
  assert.equal(h.store.state.sessionRegistry.ses_1, undefined);
  assert.equal(h.store.state.sessionRegistry.ses_keep.title, 'Keep');
});

test('pending counts group questions and permissions by session', async () => {
  const h = await makeHarness();
  h.store.state.forms['ses_1:frm_1'] = { sessionId: 'ses_1', closed: false, updatedAt: 1 };
  h.store.state.forms['ses_1:frm_2'] = { sessionId: 'ses_1', closed: true, updatedAt: 1 };
  h.store.state.permissions.perm_1 = { sessionId: 'ses_2', closed: false };
  const counts = h.events.pendingCounts();
  assert.equal(counts.questions, 1);
  assert.equal(counts.permissions, 1);
  assert.equal(counts.bySession.get('ses_1'), 1);
  assert.equal(counts.bySession.get('ses_2'), 1);
  const onlyLead = h.events.pendingCounts('ses_1');
  assert.equal(onlyLead.questions, 1);
  assert.equal(onlyLead.permissions, 0);
  assert.deepEqual([...onlyLead.bySession.keys()], ['ses_1']);
});

test('with a lead, events from every other session are ignored and create nothing', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  h.store.setLeadSession({ sessionId: 'ses_lead', title: 'Lead session' });

  const turn = baseEvent('turn-finished', { session: { id: 'ses_other', parentId: null } });
  turn.content = { type: 'turn-finished', sessionTitle: 'Other', reply: 'done', replyTruncated: false };
  await h.events.handle(turn);

  const question = baseEvent('question-asked', {
    session: { id: 'ses_other', parentId: null },
    question: { kind: 'form', id: 'frm_other' },
  });
  question.content = {
    type: 'question-asked',
    sessionTitle: 'Other',
    ask: {
      kind: 'form',
      id: 'frm_other',
      title: 'Other question',
      fields: [{ key: 'x', type: 'string', title: 'X', required: true }],
    },
  };
  await h.events.handle(question);

  const permission = baseEvent('permission-asked', {
    session: { id: 'ses_other', parentId: null },
    permission: { requestId: 'perm_other' },
  });
  permission.content = {
    type: 'permission-asked',
    sessionTitle: 'Other',
    action: 'bash',
    resources: ['rm -rf /tmp/x'],
  };
  await h.events.handle(permission);

  const started = baseEvent('turn-started', { session: { id: 'ses_other', parentId: null } });
  await h.events.handle(started);

  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 0);
  assert.equal(h.store.state.sessionRegistry.ses_other, undefined);
  assert.equal(Object.keys(h.store.state.forms).length, 0);
  assert.equal(Object.keys(h.store.state.permissions).length, 0);
  assert.equal(Object.keys(h.store.state.refs).length, 0);
  assert.equal(h.store.state.outbox.length, 0);
  assert.equal(h.store.state.stats.ignored, 4);
  assert.equal(h.store.state.recentEvents.at(-1).delivery, 'ignored');
  assert.match(h.store.state.recentEvents.at(-1).detail, /not the Telegram lead/);

  const leadTurn = baseEvent('turn-finished', { session: { id: 'ses_lead', parentId: null } });
  leadTurn.content = { type: 'turn-finished', sessionTitle: 'Lead session', reply: 'lead done', replyTruncated: false };
  await h.events.handle(leadTurn);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /Lead session/);
  assert.equal(h.store.state.sessionRegistry.ses_lead.status, 'idle');
  assert.equal(h.store.state.stats.ignored, 4);
});

test('deleting a non-lead session cleans it up without touching the lead or sending', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  h.store.setLeadSession({ sessionId: 'ses_lead', title: 'Lead session' });
  h.store.touchSession('ses_lead', { title: 'Lead session', status: 'idle' });
  h.store.touchSession('ses_2', { title: 'Other session', status: 'busy', directory: '/repo/other' });
  h.store.watchSession('ses_2');
  h.store.state.forms['ses_2:frm_2'] = {
    sessionId: 'ses_2',
    formId: 'frm_2',
    title: 'Other question',
    sessionTitle: 'Other session',
    chatId: 100,
    messageId: 601,
    fields: [],
    answers: {},
    salt: 'salt2',
    closed: false,
    updatedAt: 1,
  };
  h.store.state.permissions.perm_2 = {
    ref: 'ref_perm_2',
    sessionId: 'ses_2',
    requestId: 'perm_2',
    chatId: 100,
    messageId: 602,
    closed: false,
    at: 1,
  };
  h.store.addOutbox({ id: 'ob_2', chatId: 100, text: 'queued for the other session', sessionId: 'ses_2' });
  h.store.setLastSessionList(100, ['ses_2', 'ses_lead']);

  const result = await h.events.handle(baseEvent('session-deleted', {
    session: { id: 'ses_2', parentId: null },
  }));
  assert.equal(result.ok, true);
  assert.equal(h.store.state.sessionRegistry.ses_2, undefined);
  assert.equal(h.store.isWatched('ses_2'), false);
  assert.equal(h.store.state.forms['ses_2:frm_2'].closed, true);
  assert.equal(h.store.state.permissions.perm_2.closed, true);
  assert.equal(h.store.state.outbox.filter((item) => item.sessionId === 'ses_2').length, 0);
  assert.deepEqual(h.store.lastSessionList(100), [null, 'ses_lead']);
  assert.ok(h.edits.some((edit) => edit.messageId === 601 && /deleted in OpenChamber/.test(edit.text)));
  assert.ok(h.edits.some((edit) => edit.messageId === 602 && /deleted in OpenChamber/.test(edit.text)));
  assert.equal(h.store.state.stats.ignored, 1);
  assert.deepEqual(h.store.leadSession(), {
    sessionId: 'ses_lead',
    title: 'Lead session',
    setAt: h.store.state.leadSetAt,
    paused: false,
  });
  assert.equal(h.sent.length, 0);
  await h.outbox.drain();
  assert.equal(h.sent.length, 0);
  assert.equal(h.store.state.outbox.length, 0);
});

test('a paused binding still cleans a deleted session without sending', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  h.store.clearLeadSession({ paused: true });
  h.store.touchSession('ses_gone', { title: 'Deleted session', status: 'busy', directory: '/repo/gone' });
  h.store.watchSession('ses_gone');
  h.store.addOutbox({ id: 'ob_gone', chatId: 100, text: 'queued for a deleted session', sessionId: 'ses_gone' });

  const result = await h.events.handle(baseEvent('session-deleted', {
    session: { id: 'ses_gone', parentId: null },
  }));
  assert.equal(result.ok, true);
  assert.equal(h.store.state.sessionRegistry.ses_gone, undefined);
  assert.equal(h.store.isWatched('ses_gone'), false);
  assert.equal(h.store.state.outbox.filter((item) => item.sessionId === 'ses_gone').length, 0);
  assert.equal(h.store.state.stats.ignored, 1);
  assert.deepEqual(h.store.leadSession(), { sessionId: null, title: null, setAt: null, paused: true });
  await h.outbox.drain();
  assert.equal(h.sent.length, 0);
});

test('deleting the lead clears the binding, pauses delivery and asks for a new lead', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  h.store.setLeadSession({ sessionId: 'ses_1', title: 'Fix parser' });
  h.store.touchSession('ses_1', { title: 'Fix parser', status: 'busy' });
  h.store.watchSession('ses_1');

  const result = await h.events.handle(baseEvent('session-deleted'));
  assert.equal(result.ok, true);
  assert.equal(h.store.state.sessionRegistry.ses_1, undefined);
  assert.equal(h.store.isWatched('ses_1'), false);
  assert.equal(h.store.state.leadSessionId, null);
  assert.equal(h.store.state.leadPaused, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].chatId, 100);
  assert.match(h.sent[0].text, /Telegram lead removed/);
  assert.match(h.sent[0].text, /deleted in OpenChamber/);
  assert.match(h.sent[0].text, /Choose a new lead/);

  // While paused, even a normal session event is ignored instead of leaking.
  const other = baseEvent('turn-finished', { session: { id: 'ses_2', parentId: null } });
  other.content = { type: 'turn-finished', sessionTitle: 'Other', reply: 'done', replyTruncated: false };
  await h.events.handle(other);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.equal(h.store.state.stats.ignored, 1);
  assert.match(h.store.state.recentEvents.at(-1).detail, /paused/);
  h.store.state.forms['ses_2:frm_keep'] = { sessionId: 'ses_2', closed: false, updatedAt: 1 };
  assert.equal(h.events.pendingCounts('').questions, 0);
  assert.equal(h.events.pendingCounts().questions, 1);

  // Choosing a new lead lifts the pause.
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Other' });
  assert.equal(h.store.leadSession().paused, false);
});

test('archiving the lead clears the binding and pauses delivery', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  h.store.setLeadSession({ sessionId: 'ses_1', title: 'Fix parser' });
  h.store.touchSession('ses_1', { title: 'Fix parser', status: 'busy' });

  const result = await h.events.handle(baseEvent('session-archived'));
  assert.equal(result.ok, true);
  assert.equal(h.store.state.sessionRegistry.ses_1, undefined);
  assert.equal(h.store.state.leadSessionId, null);
  assert.equal(h.store.state.leadPaused, true);
  await settle();
  await h.outbox.drain();
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /Telegram lead removed/);
  assert.match(h.sent[0].text, /archived in OpenChamber/);
  assert.match(h.sent[0].text, /Choose a new lead/);
});

test('a lead reply with an embedded image sends a captioned photo and strips the markup', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode', 'lead-photo-'));
  const file = path.join(dir, 'proof.png');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await fs.writeFile(file, png);
  try {
    h.store.setLeadSession({ sessionId: 'ses_1', title: 'Lead' });
    h.store.touchSession('ses_1', { title: 'Lead', status: 'busy' });
    const request = baseEvent('turn-finished');
    request.content = {
      type: 'turn-finished',
      sessionTitle: 'Lead',
      reply: `Proof is attached.\n\n![screenshot](${file})\n\nThe suite is green.`,
      replyTruncated: false,
    };
    await h.events.handle(request);
    await settle();
    await h.outbox.drain();

    assert.equal(h.photos.length, 1);
    assert.equal(h.photos[0].type, 'photo');
    assert.equal(h.photos[0].photo.kind, 'path');
    assert.match(h.photos[0].caption, /Proof is attached/);
    assert.match(h.photos[0].caption, /suite is green/);
    assert.doesNotMatch(h.photos[0].caption, /!\[/);
    assert.doesNotMatch(h.photos[0].caption, /proof\.png/);
    assert.equal(h.sent.length, 0, 'the caption replaces the separate text');
    assert.equal(h.store.messageRoute(100, 901).sessionId, 'ses_1');
  } finally {
    await removeDir(dir);
    await removeDir(h.dir, { store: h.store });
  }
});

test('a lead reply with only an image sends no caption and no heading message', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode', 'lead-photo-only-'));
  const file = path.join(dir, 'proof.png');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await fs.writeFile(file, png);
  try {
    h.store.setLeadSession({ sessionId: 'ses_1', title: 'Lead' });
    h.store.touchSession('ses_1', { title: 'Lead', status: 'busy' });
    const request = baseEvent('turn-finished');
    request.content = {
      type: 'turn-finished',
      sessionTitle: 'Lead',
      reply: `![proof](${file})`,
      replyTruncated: false,
    };
    await h.events.handle(request);
    await settle();
    await h.outbox.drain();

    assert.equal(h.photos.length, 1);
    assert.equal(h.photos[0].type, 'photo');
    assert.equal(h.photos[0].caption, null, 'an image-only reply has no caption');
    assert.equal(h.sent.length, 0, 'no separate heading message either');
    assert.equal(h.store.messageRoute(100, 901).sessionId, 'ses_1');
  } finally {
    await removeDir(dir);
    await removeDir(h.dir, { store: h.store });
  }
});

test('a lead reply too long for a caption sends the photos first and the text after', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode', 'lead-photo-long-'));
  const file = path.join(dir, 'proof.png');
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  await fs.writeFile(file, png);
  try {
    h.store.setLeadSession({ sessionId: 'ses_1', title: 'Lead' });
    h.store.touchSession('ses_1', { title: 'Lead', status: 'busy' });
    const request = baseEvent('turn-finished');
    request.content = {
      type: 'turn-finished',
      sessionTitle: 'Lead',
      reply: `![proof](${file})\n\n${'x'.repeat(1500)}`,
      replyTruncated: false,
    };
    await h.events.handle(request);
    await settle();
    await h.outbox.drain();

    assert.equal(h.photos.length, 1);
    assert.equal(h.photos[0].caption, null);
    assert.ok(h.sent.length >= 1);
    assert.match(h.sent[0].text, /finished/);
    assert.doesNotMatch(h.sent[0].text, /!\[/);
  } finally {
    await removeDir(dir);
    await removeDir(h.dir, { store: h.store });
  }
});

test('a missing embedded image stays as a text line and the turn still notifies', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'opencode', 'lead-photo-missing-'));
  try {
    h.store.setLeadSession({ sessionId: 'ses_1', title: 'Lead' });
    h.store.touchSession('ses_1', { title: 'Lead', status: 'busy' });
    const request = baseEvent('turn-finished');
    request.content = {
      type: 'turn-finished',
      sessionTitle: 'Lead',
      reply: `Proof follows.\n![screenshot](${path.join(dir, 'gone.png')})`,
      replyTruncated: false,
    };
    await h.events.handle(request);
    await settle();
    await h.outbox.drain();

    assert.equal(h.photos.length, 0);
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].text, /image not sent: file not found/);
    assert.match(h.sent[0].text, /screenshot/);
    assert.doesNotMatch(h.sent[0].text, /!\[/);
  } finally {
    await removeDir(dir);
    await removeDir(h.dir, { store: h.store });
  }
});

const questionFormEvent = (sessionId = 'ses_1', formId = 'frm_close') => {
  const request = baseEvent('question-asked', {
    session: { id: sessionId, parentId: null },
    question: { kind: 'form', id: formId },
  });
  request.content = {
    type: 'question-asked',
    sessionTitle: 'Lead session',
    ask: {
      kind: 'form',
      id: formId,
      title: 'Questions',
      fields: [{
        key: 'choice',
        type: 'string',
        title: 'Choice',
        options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }],
      }],
    },
  };
  return request;
};

const permissionRequestEvent = (sessionId = 'ses_1', requestId = 'perm_close') => {
  const request = baseEvent('permission-asked', {
    session: { id: sessionId, parentId: null },
    permission: { requestId },
  });
  request.content = {
    type: 'permission-asked',
    sessionTitle: 'Lead session',
    action: 'bash',
    resources: ['git push'],
    message: 'Push?',
  };
  return request;
};

const createOpenCards = async (h) => {
  await h.events.handle(questionFormEvent());
  await h.events.handle(permissionRequestEvent());
  await settle();
  await h.outbox.drain();
  const form = h.store.state.forms['ses_1:frm_close'];
  const permission = h.store.state.permissions.perm_close;
  assert.ok(form?.messageId);
  assert.ok(permission?.messageId);
  return { form, permission };
};

test('turn-finished closes open form and permission cards even when notifications are off', async () => {
  const h = await makeHarness({ notifySetting: 'off' });
  try {
    const { form, permission } = await createOpenCards(h);
    const sentBefore = h.sent.length;
    const request = baseEvent('turn-finished');
    request.content = { type: 'turn-finished', sessionTitle: 'Lead session', reply: 'done', replyTruncated: false };
    await h.events.handle(request);
    await settle();

    assert.equal(form.closed, true);
    assert.equal(permission.closed, true);
    assert.equal(h.events.pendingCounts().questions, 0);
    assert.equal(h.events.pendingCounts().permissions, 0);
    assert.equal(h.sent.length, sentBefore, 'off mode does not send the finish card');
    assert.ok(h.edits.some((edit) => edit.messageId === form.messageId && /Question answered or closed in OpenChamber\./.test(edit.text)));
    assert.ok(h.edits.some((edit) => edit.messageId === permission.messageId && /Question answered or closed in OpenChamber\./.test(edit.text)));
    assert.equal(h.store.state.outbox.length, 0);
  } finally {
    await removeDir(h.dir, { store: h.store });
  }
});

test('turn-started closes a queued form card and removes it from the outbox', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  try {
    await h.events.handle(questionFormEvent());
    const form = h.store.state.forms['ses_1:frm_close'];
    form.messageId = null;
    form.chatId = null;
    h.store.state.outbox.push({
      id: 'queued_form',
      chatId: 100,
      formKey: 'ses_1:frm_close',
      kind: 'form',
      text: 'queued form',
      plain: 'queued form',
    });
    const sentBefore = h.sent.length;
    assert.equal(h.store.state.outbox.length, 1);

    await h.events.handle(baseEvent('turn-started'));

    assert.equal(form.closed, true);
    assert.equal(h.sent.length, sentBefore, 'the queued form card never reaches Telegram');
    assert.equal(h.store.state.outbox.length, 0);
    assert.equal(h.events.pendingCounts().questions, 0);
  } finally {
    await removeDir(h.dir, { store: h.store });
  }
});

test('turn-failed closes open cards and still sends the allowed failure card', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  try {
    const { form, permission } = await createOpenCards(h);
    const sentBefore = h.sent.length;
    const request = baseEvent('turn-failed');
    request.content = { type: 'turn-failed', sessionTitle: 'Lead session', error: { message: 'boom' } };
    await h.events.handle(request);
    await settle();
    await h.outbox.drain();

    assert.equal(form.closed, true);
    assert.equal(permission.closed, true);
    assert.equal(h.events.pendingCounts().bySession.get('ses_1'), undefined);
    assert.equal(h.sent.length, sentBefore + 1);
    assert.match(h.sent.at(-1).text, /boom/);
  } finally {
    await removeDir(h.dir, { store: h.store });
  }
});

test('startup closes the live-shaped form card with messageId 592 when the host is idle', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  try {
    const { form } = await createOpenCards(h);
    form.messageId = 592;
    h.store.recordMessage(100, 592, {
      sessionId: form.sessionId,
      sessionTitle: form.sessionTitle,
      kind: 'form',
      formKey: `${form.sessionId}:${form.formId}`,
    });
    h.setHostStatus('idle');
    const result = await h.events.reconcileOpenCards();
    assert.equal(result.closed, 2);
    assert.equal(form.closed, true);
    assert.equal(h.events.pendingCounts().questions, 0);
    assert.equal(h.events.pendingCounts().permissions, 0);
    assert.ok(h.edits.some((edit) => edit.messageId === 592 && /Question answered or closed in OpenChamber\./.test(edit.text)));
  } finally {
    await removeDir(h.dir, { store: h.store });
  }
});

test('startup keeps cards open when the host reports waiting', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  try {
    const { form, permission } = await createOpenCards(h);
    h.setHostStatus('waiting');
    const result = await h.events.reconcileOpenCards();
    assert.equal(result.closed, 0);
    assert.equal(form.closed, false);
    assert.equal(permission.closed, false);
    assert.equal(h.events.pendingCounts().questions, 1);
    assert.equal(h.events.pendingCounts().permissions, 1);
  } finally {
    await removeDir(h.dir, { store: h.store });
  }
});

test('startup keeps cards open when the host status call fails', async () => {
  const h = await makeHarness({ notifySetting: 'all' });
  try {
    const { form, permission } = await createOpenCards(h);
    h.failHostStatus();
    const result = await h.events.reconcileOpenCards();
    assert.equal(result.closed, 0);
    assert.equal(form.closed, false);
    assert.equal(permission.closed, false);
    assert.equal(h.events.pendingCounts().questions, 1);
    assert.equal(h.events.pendingCounts().permissions, 1);
  } finally {
    await removeDir(h.dir, { store: h.store });
  }
});
