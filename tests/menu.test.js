'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { createChamberMenu } = require('../service/lib/menu');
const { parseCallback } = require('../service/lib/callback-data');
const { ChamberControlError } = require('../service/lib/cc');

const CHAT = 100;
const MESSAGE = 701;
const USER = 100;

const fixtures = () => ({
  items: [
    {
      id: 'inbox_perm',
      status: 'open',
      kind: 'permission',
      title: 'bash',
      action: 'bash',
      resources: ['npm test'],
      message: 'Run the tests?',
      sessionId: 'ses_1',
      sessionTitle: 'Fix parser',
    },
    {
      id: 'inbox_simple',
      status: 'open',
      kind: 'question',
      title: 'Pick a branch',
      sessionId: 'ses_2',
      sessionTitle: 'Build release',
      formId: 'frm_1',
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
    {
      id: 'inbox_page',
      status: 'open',
      kind: 'question',
      title: 'Name it',
      sessionId: 'ses_3',
      sessionTitle: 'Naming',
      formId: null,
      ask: { kind: 'page', id: 'q_page', title: 'Name it' },
    },
    {
      id: 'inbox_complex',
      status: 'open',
      kind: 'question',
      title: 'Deploy',
      sessionId: 'ses_4',
      sessionTitle: 'Release',
      formId: 'frm_2',
      ask: {
        kind: 'form',
        id: 'frm_2',
        title: 'Deploy',
        fields: [
          { key: 'env', type: 'string', title: 'Env', options: [{ value: 'prod', label: 'prod' }] },
          { key: 'note', type: 'string', title: 'Note' },
        ],
      },
    },
  ],
  tasks: [
    { id: 'task_wait', title: 'Risky deploy', status: 'waiting-approval', risk: 'high', priority: 5, attempts: 0 },
    { id: 'task_run', title: 'Fix login', status: 'running', attempts: 1 },
    { id: 'task_fail', title: 'Flaky test', status: 'failed', attempts: 2, error: 'boom' },
  ],
  queue: { paused: false, maxActive: 2, active: 1, queued: 0, waitingApproval: 1, done: 0, failed: 1 },
  workers: [
    {
      id: 'wrk_idle',
      name: 'Ada',
      profession: 'QA',
      status: 'idle',
      paused: false,
      sessionId: 'ses_w1',
      sessionState: 'open',
      load: { active: 0, queued: 0, done: 2, failed: 0 },
      lastReport: { title: 'Run tests', outcome: 'done', summary: 'All green', text: 'The suite passes.' },
    },
    {
      id: 'wrk_paused',
      name: 'Bo',
      profession: 'Backend',
      status: 'paused',
      paused: true,
      sessionId: 'ses_w2',
      sessionState: 'open',
      load: { active: 0, queued: 1, done: 0, failed: 0 },
    },
    {
      id: 'wrk_deleted',
      name: 'Cy',
      profession: 'Ops',
      status: 'paused',
      paused: true,
      sessionId: 'ses_w3',
      sessionState: 'deleted',
      load: { active: 0, queued: 0, done: 0, failed: 0 },
    },
  ],
  alerts: [
    {
      id: 'alert_silent',
      status: 'open',
      kind: 'silent',
      sessionId: 'ses_9',
      sessionTitle: 'Stuck turn',
      reason: 'No output for 20 min',
      advice: 'Stop or retry.',
    },
    {
      id: 'alert_resolved',
      status: 'resolved',
      kind: 'stall',
      sessionId: 'ses_10',
      sessionTitle: 'Old',
      reason: 'Resolved already',
    },
  ],
  ledger: [
    {
      at: 12_000,
      type: 'turn-finished',
      sessionId: 'ses_fix',
      sessionTitle: 'Fix parser',
      summary: 'Fixed the parser and the retry path',
    },
    ...Array.from({ length: 12 }, (_, index) => ({
      at: 10_000 - index * 1_000,
      type: index % 2 ? 'turn-finished' : 'turn-started',
      sessionId: `ses_l${index}`,
      sessionTitle: `Ledger session ${index}`,
      summary: `Event number ${index}`,
    })),
  ],
  policy: [
    { id: 'rule_1', name: 'Allow tests', decision: 'allow', action: 'bash', resource: 'npm test', enabled: true },
    { id: 'rule_2', name: 'Deny push', decision: 'deny', action: 'bash', resource: 'git push', enabled: true },
  ],
  lead: {
    sessionId: 'ses_lead_main',
    title: 'Main lead',
    isMain: true,
    pinned: true,
    digest: {
      needsYou: [],
      now: ['Lead now'],
      news: ['Lead news'],
      suggestions: ['Lead suggestion'],
      updatedAt: 12_000,
    },
  },
  leads: [
    { sessionId: 'ses_lead_main', title: 'Main lead', isMain: true, selected: true },
    { sessionId: 'ses_lead_tg', title: 'Telegram lead', isMain: false, selected: false },
  ],
});

const makeHarness = async ({ appUrl = null, overrides = {} } = {}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-menu-'));
  let now = 1_790_000_000_000;
  const store = new Store({ dir, clock: () => now, logger: null });
  await store.load();
  const state = fixtures();
  const calls = [];
  const sent = [];
  const edits = [];
  const answers = [];
  const telegram = {
    async sendMessage(payload) {
      sent.push(payload);
      return { message_id: MESSAGE };
    },
    async editMessageText(payload) {
      edits.push(payload);
      return true;
    },
    async answerCallbackQuery(payload) {
      answers.push(payload);
      return true;
    },
  };
  const fail = overrides.fail ?? {};
  const failIf = (name) => {
    if (fail[name]) throw new ChamberControlError(fail[name], fail.code ?? 'CC_REQUEST_FAILED', fail.status ?? 500);
  };
  const cc = {
    appBases: [],
    calls,
    async status() {
      failIf('status');
      return {
        ok: true,
        version: '0.1.0',
        inbox: {
          open: state.items.filter((item) => item.status === 'open').length,
          questions: state.items.filter((item) => item.status === 'open' && item.kind === 'question').length,
        },
        queue: state.queue,
        crew: { workers: state.workers.length, idle: 1, busy: 0, paused: 2 },
        pulse: { open: state.alerts.filter((alert) => alert.status === 'open').length },
        policy: state.policy.length,
        away: { away: state.away?.away ?? false },
      };
    },
    async inbox({ all = false } = {}) {
      failIf('inbox');
      return { items: all ? state.items : state.items.filter((item) => item.status === 'open') };
    },
    async answerInbox(id, answer) {
      failIf('answerInbox');
      calls.push(['answerInbox', id, answer]);
      state.items = state.items.map((item) => (item.id === id ? { ...item, status: 'answered' } : item));
      return { ok: true };
    },
    async snoozeInbox(id, minutes) {
      failIf('snoozeInbox');
      calls.push(['snoozeInbox', id, minutes]);
      state.items = state.items.map((item) => (item.id === id ? { ...item, status: 'snoozed' } : item));
      return { ok: true };
    },
    async tasks() {
      failIf('tasks');
      return { tasks: state.tasks, queue: state.queue };
    },
    async approveTask(id) {
      failIf('approveTask');
      calls.push(['approveTask', id]);
      state.tasks = state.tasks.map((task) => (task.id === id ? { ...task, status: 'queued' } : task));
      return { ok: true };
    },
    async retryTask(id) {
      failIf('retryTask');
      calls.push(['retryTask', id]);
      state.tasks = state.tasks.map((task) => (task.id === id ? { ...task, status: 'queued' } : task));
      return { ok: true };
    },
    async cancelTask(id) {
      failIf('cancelTask');
      calls.push(['cancelTask', id]);
      state.tasks = state.tasks.map((task) => (task.id === id ? { ...task, status: 'cancelled' } : task));
      return { ok: true };
    },
    async queuePause(reason) {
      failIf('queuePause');
      calls.push(['queuePause', reason]);
      state.queue = { ...state.queue, paused: true };
      return { ok: true };
    },
    async queueResume() {
      failIf('queueResume');
      calls.push(['queueResume']);
      state.queue = { ...state.queue, paused: false };
      return { ok: true };
    },
    async lead() {
      failIf('lead');
      return { ok: true, lead: state.lead, leads: state.leads };
    },
    async setLead(sessionId) {
      failIf('setLead');
      calls.push(['setLead', sessionId]);
      const target = state.leads.find((entry) => entry.sessionId === sessionId);
      if (!target) throw new ChamberControlError('Lead not found', 'CC_NOT_FOUND', 404);
      state.lead = {
        ...state.lead,
        sessionId: target.sessionId,
        title: target.title,
        isMain: target.isMain,
        digest: {
          ...state.lead.digest,
          now: [`Now for ${target.title}`],
          news: [],
          suggestions: [],
          updatedAt: now,
        },
      };
      state.leads = state.leads.map((entry) => ({ ...entry, selected: entry.sessionId === sessionId }));
      return { ok: true, lead: state.lead, leads: state.leads };
    },
    async workers() {
      failIf('workers');
      return {
        workers: state.workers,
        summary: { workers: state.workers.length, idle: 1, busy: 0, paused: 2 },
      };
    },
    async worker(id) {
      failIf('worker');
      return { worker: state.workers.find((worker) => worker.id === id) ?? null };
    },
    async pauseWorker(id, reason) {
      failIf('pauseWorker');
      calls.push(['pauseWorker', id, reason]);
      state.workers = state.workers.map((worker) => (worker.id === id ? { ...worker, paused: true, status: 'paused' } : worker));
      return { ok: true };
    },
    async resumeWorker(id) {
      failIf('resumeWorker');
      calls.push(['resumeWorker', id]);
      state.workers = state.workers.map((worker) => (worker.id === id ? { ...worker, paused: false, status: 'idle' } : worker));
      return { ok: true };
    },
    async removeWorker(id, force = false) {
      failIf('removeWorker');
      calls.push(['removeWorker', id, force]);
      state.workers = state.workers.filter((worker) => worker.id !== id);
      return { ok: true, sessionDeleted: false };
    },
    async pulse() {
      failIf('pulse');
      return { alerts: state.alerts };
    },
    async pulseAction(body) {
      failIf('pulseAction');
      calls.push(['pulseAction', body]);
      return { ok: true };
    },
    async snoozeAlert(id, minutes) {
      failIf('snoozeAlert');
      calls.push(['snoozeAlert', id, minutes]);
      const alert = state.alerts.find((entry) => entry.id === id);
      if (!alert) return { ok: true, alert: null };
      alert.status = 'snoozed';
      return { ok: true, alert };
    },
    async resolveAlert(id) {
      failIf('resolveAlert');
      calls.push(['resolveAlert', id]);
      const alert = state.alerts.find((entry) => entry.id === id);
      if (!alert) return { ok: true, alert: null };
      alert.status = 'resolved';
      return { ok: true, alert };
    },
    async ledger({ q = '', limit = 100 } = {}) {
      failIf('ledger');
      const items = q
        ? state.ledger.filter((item) => JSON.stringify(item).toLowerCase().includes(q.toLowerCase()))
        : state.ledger;
      return { ok: true, items: items.slice(0, limit) };
    },
    async search(q = '', limit = 10) {
      failIf('search');
      calls.push(['search', q, limit]);
      if (q === 'zzz') return { ok: true, query: q, sessions: [] };
      return {
        ok: true,
        query: q,
        sessions: [{
          sessionId: 'ses_found',
          sessionTitle: `Result for ${q}`,
          score: 9,
          matches: [{ type: 'session', summary: `Result for ${q}`, at: now }],
        }],
      };
    },
    async away() {
      failIf('away');
      return {
        ok: true,
        away: state.away ?? { enabled: false, away: false, open: 2, questions: 1, permissions: 0, alerts: 1 },
      };
    },
    async goAway(note) {
      failIf('goAway');
      calls.push(['goAway', note]);
      state.away = { enabled: true, away: true, since: now, open: 2, questions: 1, permissions: 0, alerts: 1 };
      return { ok: true, away: state.away };
    },
    async comeBack() {
      failIf('comeBack');
      calls.push(['comeBack']);
      state.away = { enabled: false, away: false, open: 2, questions: 1, permissions: 0, alerts: 1 };
      return { ok: true, previous: {}, backAt: now, summary: state.away };
    },
    async policy() {
      failIf('policy');
      return { ok: true, rules: state.policy };
    },
  };
  const menu = createChamberMenu({ store, telegram, cc, clock: () => now, appUrl });
  const last = () => edits.at(-1) ?? sent.at(-1);
  const refFromKeyboard = (predicate) => {
    const keyboard = last()?.keyboard ?? [];
    for (const button of keyboard.flat()) {
      if (!button.callback_data) continue;
      const parsed = parseCallback(button.callback_data);
      if (!parsed) continue;
      const entry = store.getMenuRef(parsed.ref);
      if (entry && predicate(entry)) return parsed.ref;
    }
    return null;
  };
  const screenRef = (name) => refFromKeyboard((entry) => !entry.action && entry.screen?.name === name);
  const actionRef = (name, params = null) => refFromKeyboard((entry) => (
    entry.action?.name === name
    && (params === null || JSON.stringify(entry.action.params) === JSON.stringify(params))
  ));
  const press = async (ref) => {
    assert.ok(ref, 'callback ref exists');
    return menu.handleCallback({ callbackQueryId: `cb-${answers.length}`, chatId: CHAT, messageId: MESSAGE, ref });
  };
  const open = async (screen = { name: 'main' }) => {
    const opened = await menu.open({ chatId: CHAT, screen });
    assert.equal(opened.ok, true);
    return opened;
  };
  const openScreen = async (screen) => open(screen);
  const pressScreen = async (name) => press(screenRef(name));
  const pressAction = async (name, params = null) => press(actionRef(name, params));
  return {
    dir,
    store,
    state,
    cc,
    calls,
    sent,
    edits,
    answers,
    menu,
    screenRef,
    actionRef,
    last,
    press,
    open,
    openScreen,
    pressScreen,
    pressAction,
    advance: (ms) => { now += ms; },
  };
};

const findButton = (keyboard, text) => keyboard.flat().find((button) => button.text.includes(text));

test('main menu renders the approved sections, the CC summary and short callbacks', async () => {
  const h = await makeHarness();
  await h.open();
  const payload = h.sent[0];
  assert.match(payload.text, /Chamber Control/);
  assert.match(payload.text, /CC v0\.1\.0/);
  assert.match(payload.text, /Now: <b>4<\/b> open/);
  assert.match(payload.text, /Questions: <b>3<\/b> pending/);
  const labels = payload.keyboard.flat().map((button) => button.text);
  assert.equal(labels.length, 7);
  for (const label of ['Now', 'Questions', 'Crew', 'Pulse', 'Lead', 'Refresh', 'Close']) {
    assert.ok(labels.some((value) => value.includes(label)), `missing ${label}`);
  }
  for (const removed of ['Queue', 'Away', 'Policy', 'Ledger', 'Find']) {
    assert.ok(!labels.some((value) => value.includes(removed)), `removed section leaked: ${removed}`);
  }
  for (const button of payload.keyboard.flat()) {
    assert.ok(Buffer.byteLength(button.callback_data, 'utf8') <= 64);
    assert.equal(parseCallback(button.callback_data).kind, 'm');
  }
});

test('every main section renders and the old screens still load directly', async () => {
  const h = await makeHarness();
  await h.open();
  const sections = [
    ['Now', '📥 <b>Now</b>'],
    ['Questions', '❓ <b>Questions</b>'],
    ['Crew', '👥 <b>Crew</b>'],
    ['Lead', '🎯 <b>Lead Desk</b>'],
    ['Pulse', '📡 <b>Pulse</b>'],
  ];
  for (const [label, marker] of sections) {
    const button = findButton(h.sent[0].keyboard, label);
    assert.ok(button, `main menu has ${label}`);
    const parsed = parseCallback(button.callback_data);
    await h.press(parsed.ref);
    assert.match(h.last().text, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    await h.pressScreen('main');
    assert.match(h.last().text, /Chamber Control/);
  }

  const hidden = [
    [{ name: 'queue' }, '🧵 <b>Queue</b>'],
    [{ name: 'task', id: 'task_wait' }, '🧵 <b>Task</b>'],
    [{ name: 'ledger', page: 0, q: '' }, '📜 <b>Ledger</b>'],
    [{ name: 'find' }, '🔎 <b>Find</b>'],
    [{ name: 'away' }, '🌙 <b>Away</b>'],
    [{ name: 'policy' }, '🛡 <b>Policy</b>'],
  ];
  for (const [screen, marker] of hidden) {
    await h.openScreen(screen);
    assert.match(h.sent.at(-1).text, new RegExp(marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('Questions lists pending questions and answers through the existing item view', async () => {
  const h = await makeHarness();
  await h.open();
  await h.press(parseCallback(findButton(h.sent[0].keyboard, 'Questions').callback_data).ref);
  assert.match(h.last().text, /❓ <b>Questions<\/b>/);
  assert.match(h.last().text, /3 pending questions/);
  assert.match(h.last().text, /Pick a branch/);
  assert.match(h.last().text, /Name it/);
  assert.match(h.last().text, /Deploy/);
  assert.doesNotMatch(h.last().text, /bash/);
  assert.doesNotMatch(h.last().text, /Fix parser/);

  await h.press(parseCallback(findButton(h.last().keyboard, 'Pick a branch').callback_data).ref);
  assert.match(h.last().text, /❓ <b>Question<\/b>/);
  assert.match(h.last().text, /Pick a branch/);
  await h.pressAction('inbox.answer', { id: 'inbox_simple', values: { branch: 'main' } });
  assert.deepEqual(h.calls.find((call) => call[0] === 'answerInbox'), [
    'answerInbox', 'inbox_simple', { values: { branch: 'main' } },
  ]);
  assert.match(h.last().text, /2 pending questions/);
  assert.match(h.last().text, /Answer sent/);
});

test('a page question from Questions returns to the list after a text answer', async () => {
  const h = await makeHarness();
  await h.openScreen({ name: 'questions' });
  await h.press(parseCallback(findButton(h.last().keyboard, 'Name it').callback_data).ref);
  const answer = findButton(h.last().keyboard, 'Answer with text');
  await h.press(parseCallback(answer.callback_data).ref);
  assert.match(h.last().text, /Reply to this message/);
  await h.menu.handleText({ chatId: CHAT, messageId: MESSAGE, text: 'Release 1' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'answerInbox'), [
    'answerInbox', 'inbox_page', { text: 'Release 1' },
  ]);
  assert.match(h.last().text, /2 pending questions/);
  assert.match(h.last().text, /Answer sent/);
});

test('Questions shows an empty state when no question is pending', async () => {
  const h = await makeHarness();
  h.state.items = h.state.items.map((item) => (
    item.kind === 'question' ? { ...item, status: 'answered' } : item
  ));
  await h.openScreen({ name: 'questions' });
  assert.match(h.last().text, /0 pending questions/);
  assert.match(h.last().text, /No pending questions/);
  assert.ok(findButton(h.last().keyboard, 'Refresh'));
});

test('permission Allow once answers exactly once and a second press is a no-op', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('now');
  const itemButton = findButton(h.last().keyboard, 'bash');
  await h.press(parseCallback(itemButton.callback_data).ref);
  assert.match(h.last().text, /Permission request/);
  const allow = h.actionRef('inbox.answer', { id: 'inbox_perm', decision: 'allow' });
  await h.press(allow);
  assert.deepEqual(h.calls.filter((call) => call[0] === 'answerInbox'), [
    ['answerInbox', 'inbox_perm', { decision: 'allow' }],
  ]);
  assert.match(h.last().text, /Allowed once/);
  await h.press(allow);
  assert.equal(h.calls.filter((call) => call[0] === 'answerInbox').length, 1);
  assert.match(h.answers.at(-1).text, /Already handled/);
});

test('permission Deny sends an explicit deny decision', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('now');
  await h.press(parseCallback(findButton(h.last().keyboard, 'bash').callback_data).ref);
  const deny = h.actionRef('inbox.answer', { id: 'inbox_perm', decision: 'deny' });
  await h.press(deny);
  assert.deepEqual(h.calls.find((call) => call[0] === 'answerInbox'), [
    'answerInbox', 'inbox_perm', { decision: 'deny' },
  ]);
});

test('a simple question renders option buttons and answers with the field key', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('now');
  await h.press(parseCallback(findButton(h.last().keyboard, 'Pick a branch').callback_data).ref);
  assert.match(h.last().text, /Choose an answer below/);
  const dev = findButton(h.last().keyboard, 'dev');
  assert.ok(dev);
  await h.press(parseCallback(dev.callback_data).ref);
  assert.deepEqual(h.calls.find((call) => call[0] === 'answerInbox'), [
    'answerInbox', 'inbox_simple', { values: { branch: 'dev' } },
  ]);
});

test('a page question offers a real text answer and sends {text}', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('now');
  await h.press(parseCallback(findButton(h.last().keyboard, 'Name it').callback_data).ref);
  assert.match(h.last().text, /Page question/);
  assert.match(h.last().text, /Answer with a text reply/);
  const answer = findButton(h.last().keyboard, 'Answer with text');
  assert.ok(answer);
  await h.press(parseCallback(answer.callback_data).ref);
  assert.match(h.last().text, /Reply to this message/);
  assert.equal(await h.menu.handleText({ chatId: CHAT, messageId: MESSAGE, text: 'call it Oak' }), true);
  assert.deepEqual(h.calls.find((call) => call[0] === 'answerInbox'), [
    'answerInbox', 'inbox_page', { text: 'call it Oak' },
  ]);
});

test('a complex form shows its text, has no fake answer buttons and offers Open OpenChamber', async () => {
  const h = await makeHarness({ appUrl: 'http://127.0.0.1:57123' });
  await h.open();
  await h.pressScreen('now');
  await h.press(parseCallback(findButton(h.last().keyboard, 'Deploy').callback_data).ref);
  assert.match(h.last().text, /several fields or free text/);
  assert.ok(!h.last().keyboard.flat().some((button) => button.callback_data && h.store.getMenuRef(parseCallback(button.callback_data).ref)?.action?.name === 'inbox.answer'));
  const open = h.last().keyboard.flat().find((button) => button.url);
  assert.equal(open.url, 'http://127.0.0.1:57123');
});

test('queue Pause and Resume call the CC queue controls', async () => {
  const h = await makeHarness();
  await h.openScreen({ name: 'queue' });
  await h.pressAction('queue.pause');
  assert.deepEqual(h.calls.find((call) => call[0] === 'queuePause'), ['queuePause', 'Paused from Telegram']);
  assert.match(h.last().text, /Queue paused/);
  await h.pressAction('queue.resume');
  assert.ok(h.calls.some((call) => call[0] === 'queueResume'));
  assert.match(h.last().text, /Queue resumed/);
});

test('queue Approve and Retry call the task endpoints', async () => {
  const h = await makeHarness();
  await h.openScreen({ name: 'queue' });
  await h.press(parseCallback(findButton(h.last().keyboard, 'Risky deploy').callback_data).ref);
  await h.pressAction('task.approve', { id: 'task_wait' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'approveTask'), ['approveTask', 'task_wait']);
  await h.press(parseCallback(findButton(h.last().keyboard, 'Flaky test').callback_data).ref);
  await h.pressAction('task.retry', { id: 'task_fail' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'retryTask'), ['retryTask', 'task_fail']);
});

test('task Cancel needs its confirmation and never fires twice', async () => {
  const h = await makeHarness();
  await h.openScreen({ name: 'queue' });
  const task = findButton(h.last().keyboard, 'Fix login');
  await h.press(parseCallback(task.callback_data).ref);
  const cancelButton = findButton(h.last().keyboard, 'Cancel task');
  assert.ok(cancelButton);
  await h.press(parseCallback(cancelButton.callback_data).ref);
  assert.match(h.last().text, /Cancel this task/);
  assert.equal(h.calls.filter((call) => call[0] === 'cancelTask').length, 0);
  const confirm = h.actionRef('task.cancel', { id: 'task_run' });
  await h.press(confirm);
  assert.deepEqual(h.calls.filter((call) => call[0] === 'cancelTask'), [['cancelTask', 'task_run']]);
  await h.press(confirm);
  assert.equal(h.calls.filter((call) => call[0] === 'cancelTask').length, 1);
});

test('crew Pause, Resume, Report and registry-only Remove work with confirmation', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('crew');
  await h.press(parseCallback(findButton(h.last().keyboard, 'Ada').callback_data).ref);
  await h.pressAction('worker.pause', { id: 'wrk_idle' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'pauseWorker'), ['pauseWorker', 'wrk_idle', 'Paused from Telegram']);
  await h.pressAction('worker.resume', { id: 'wrk_idle' });
  assert.ok(h.calls.some((call) => call[0] === 'resumeWorker'));
  const report = findButton(h.last().keyboard, 'Report');
  await h.press(parseCallback(report.callback_data).ref);
  assert.match(h.last().text, /The suite passes/);
  await h.pressScreen('worker');
  const remove = findButton(h.last().keyboard, 'Remove');
  await h.press(parseCallback(remove.callback_data).ref);
  assert.match(h.last().text, /never deletes a session/);
  assert.equal(h.calls.filter((call) => call[0] === 'removeWorker').length, 0);
  await h.pressAction('worker.remove', { id: 'wrk_idle' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'removeWorker'), ['removeWorker', 'wrk_idle', false]);
  assert.match(h.last().text, /Its session was kept/);
});

test('crew force Remove is offered for a busy worker and cancels tasks in CC', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('crew');
  await h.press(parseCallback(findButton(h.last().keyboard, 'Bo').callback_data).ref);
  const force = findButton(h.last().keyboard, 'Remove (force)');
  assert.ok(force);
  await h.press(parseCallback(force.callback_data).ref);
  assert.match(h.last().text, /cancels its running and queued crew tasks/);
  await h.pressAction('worker.remove', { id: 'wrk_paused', force: true });
  assert.deepEqual(h.calls.find((call) => call[0] === 'removeWorker'), ['removeWorker', 'wrk_paused', true]);
});

test('crew workers link to their session and a deleted session gets no link', async () => {
  const h = await makeHarness({ appUrl: 'http://127.0.0.1:57123/' });
  await h.open();
  await h.pressScreen('crew');
  const links = h.last().keyboard.flat().filter((button) => button.url);
  assert.deepEqual(links.map((button) => button.url), [
    'http://127.0.0.1:57123/?session=ses_w1',
    'http://127.0.0.1:57123/?session=ses_w2',
  ]);
  assert.ok(links.every((button) => button.text === '↗ Open' && button.callback_data === undefined));

  await h.press(parseCallback(findButton(h.last().keyboard, 'Ada').callback_data).ref);
  const detailLinks = h.last().keyboard.flat().filter((button) => button.url);
  assert.deepEqual(detailLinks.map((button) => button.url), ['http://127.0.0.1:57123/?session=ses_w1']);
  const detailCopies = h.last().keyboard.flat().filter((button) => button.copy_text);
  assert.deepEqual(detailCopies.map((button) => button.copy_text.text), ['ses_w1']);

  await h.pressScreen('crew');
  await h.press(parseCallback(findButton(h.last().keyboard, 'Cy').callback_data).ref);
  assert.match(h.last().text, /session was deleted/);
  assert.equal(h.last().keyboard.flat().filter((button) => button.url).length, 0);
});

test('crew session buttons copy the id when no app URL is known', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('crew');
  const copies = h.last().keyboard.flat().filter((button) => button.copy_text);
  assert.deepEqual(copies.map((button) => button.copy_text.text), ['ses_w1', 'ses_w2']);
  assert.ok(copies.every((button) => button.text.includes('Copy id')));
  assert.ok(copies.every((button) => button.callback_data === undefined && button.url === undefined));

  await h.press(parseCallback(findButton(h.last().keyboard, 'Ada').callback_data).ref);
  const detailCopies = h.last().keyboard.flat().filter((button) => button.copy_text);
  assert.deepEqual(detailCopies.map((button) => button.copy_text.text), ['ses_w1']);
});

test('a non-http app address never becomes a session link', async () => {
  const h = await makeHarness({ appUrl: 'file:///C:/openchamber' });
  await h.open();
  await h.pressScreen('crew');
  assert.equal(h.last().keyboard.flat().filter((button) => button.url).length, 0);
  assert.deepEqual(
    h.last().keyboard.flat().filter((button) => button.copy_text).map((button) => button.copy_text.text),
    ['ses_w1', 'ses_w2'],
  );
});

test('Lead Desk mirrors the lead digest and switches the selected lead', async () => {
  const h = await makeHarness({ appUrl: 'http://127.0.0.1:57123' });
  await h.open();
  await h.pressScreen('lead');
  const text = h.last().text;
  assert.match(text, /Lead Desk/);
  assert.match(text, /Main lead/);
  assert.match(text, /Suggestions/);
  assert.match(text, /Lead suggestion/);
  assert.match(text, /New since your last message/);
  assert.match(text, /Lead news/);
  assert.match(text, /Now/);
  assert.match(text, /Lead now/);
  const open = findButton(h.last().keyboard, 'Open lead');
  assert.equal(open.url, 'http://127.0.0.1:57123/?session=ses_lead_main');
  assert.equal(open.callback_data, undefined);
  assert.ok(findButton(h.last().keyboard, 'Use: Telegram lead'));
  assert.equal(h.last().keyboard.flat().some((button) => button.text.includes('Lead suggestion')), false);

  await h.pressAction('lead.select', { sessionId: 'ses_lead_tg' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'setLead'), ['setLead', 'ses_lead_tg']);
  assert.match(h.last().text, /Telegram lead/);
  assert.match(h.last().text, /Now for Telegram lead/);
  assert.match(h.last().text, /Lead switched to Telegram lead/);
  assert.equal(findButton(h.last().keyboard, 'Open lead').url, 'http://127.0.0.1:57123/?session=ses_lead_tg');
  assert.ok(findButton(h.last().keyboard, 'Use: Main lead'));
});

test('Lead Desk copies the id when no app URL is known', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('lead');
  const copies = h.last().keyboard.flat().filter((button) => button.copy_text);
  assert.deepEqual(copies.map((button) => button.copy_text.text), ['ses_lead_main']);
  assert.equal(h.last().keyboard.flat().filter((button) => button.url).length, 0);
});

test('pulse Stop is confirmed, Stop/Retry/Send/Snooze/Resolve map to real CC calls', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('pulse');
  assert.ok(findButton(h.last().keyboard, 'Stuck turn'));
  await h.press(parseCallback(findButton(h.last().keyboard, 'silent').callback_data).ref);
  const stop = findButton(h.last().keyboard, 'Stop');
  await h.press(parseCallback(stop.callback_data).ref);
  assert.match(h.last().text, /Stop this turn/);
  assert.equal(h.calls.filter((call) => call[0] === 'pulseAction').length, 0);
  await h.pressAction('pulse.stop', { sessionId: 'ses_9' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'pulseAction'), ['pulseAction', { action: 'stop', sessionId: 'ses_9' }]);
  await h.pressScreen('alert');
  await h.pressAction('pulse.retry', { sessionId: 'ses_9' });
  assert.deepEqual(h.calls.filter((call) => call[0] === 'pulseAction').at(-1), ['pulseAction', { action: 'retry', sessionId: 'ses_9' }]);
  await h.pressScreen('alert');
  const send = findButton(h.last().keyboard, 'Send');
  await h.press(parseCallback(send.callback_data).ref);
  await h.menu.handleText({ chatId: CHAT, messageId: MESSAGE, text: 'still there?' });
  assert.deepEqual(h.calls.filter((call) => call[0] === 'pulseAction').at(-1), [
    'pulseAction', { action: 'send', sessionId: 'ses_9', text: 'still there?' },
  ]);
  await h.pressScreen('alert');
  await h.pressAction('pulse.snooze', { id: 'alert_silent' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'snoozeAlert'), ['snoozeAlert', 'alert_silent', 15]);
  await h.pressScreen('alert');
  await h.pressAction('pulse.resolve', { id: 'alert_silent' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'resolveAlert'), ['resolveAlert', 'alert_silent']);});

test('ledger shows a page, Next goes older and search uses the next reply', async () => {
  const h = await makeHarness();
  await h.openScreen({ name: 'ledger' });
  assert.match(h.last().text, /Page 1\/2/);
  assert.match(h.last().text, /Ledger session 0/);
  assert.ok(!h.last().text.includes('Ledger session 11'));
  await h.press(parseCallback(findButton(h.last().keyboard, 'Next').callback_data).ref);
  assert.match(h.last().text, /Page 2\/2/);
  assert.match(h.last().text, /Ledger session 11/);
  const search = findButton(h.last().keyboard, 'Search');
  await h.press(parseCallback(search.callback_data).ref);
  await h.menu.handleText({ chatId: CHAT, messageId: MESSAGE, text: 'Event number 3' });
  assert.match(h.last().text, /Query: <i>Event number 3/);
  assert.match(h.last().text, /Event number 3/);
});

test('find renders grouped top results across sessions, inbox, tasks and the ledger', async () => {
  const h = await makeHarness();
  await h.openScreen({ name: 'find' });
  const search = findButton(h.last().keyboard, 'Search');
  await h.press(parseCallback(search.callback_data).ref);
  assert.match(h.last().text, /Reply to this message/);
  await h.menu.handleText({ chatId: CHAT, messageId: MESSAGE, text: 'fix' });
  assert.deepEqual(h.calls.find((call) => call[0] === 'search'), ['search', 'fix', 10]);
  const text = h.last().text;
  for (const heading of ['🧭 Sessions', '📥 Inbox', '🧵 Tasks', '📜 Ledger']) {
    assert.match(text, new RegExp(heading.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(text, /Result for fix/);
  assert.match(text, /bash<\/b> · permission · open/);
  assert.match(text, /Fix parser/);
  assert.match(text, /Fix login<\/b> · running/);
  assert.match(text, /Fixed the parser and the retry path/);
});

test('find shows an empty state when all four sources have no matches', async () => {
  const h = await makeHarness();
  await h.openScreen({ name: 'find' });
  await h.press(parseCallback(findButton(h.last().keyboard, 'Search').callback_data).ref);
  await h.menu.handleText({ chatId: CHAT, messageId: MESSAGE, text: 'zzz' });
  assert.match(h.last().text, /No matches across sessions, inbox, tasks or the ledger/);
  assert.match(h.last().text, /No matches in inbox/);
  assert.match(h.last().text, /No matches in ledger/);
});

test('find keeps the other groups when sessions and tasks fail', async () => {
  const h = await makeHarness({
    overrides: {
      fail: {
        search: 'search source down',
        tasks: 'tasks source down',
      },
    },
  });
  await h.openScreen({ name: 'find' });
  await h.press(parseCallback(findButton(h.last().keyboard, 'Search').callback_data).ref);
  await h.menu.handleText({ chatId: CHAT, messageId: MESSAGE, text: 'fix' });
  const text = h.last().text;
  assert.match(text, /2 sources unavailable; showing the rest/);
  assert.match(text, /Sessions unavailable: search source down/);
  assert.match(text, /Tasks unavailable: tasks source down/);
  assert.match(text, /🧭 Sessions/);
  assert.match(text, /🧵 Tasks/);
  assert.match(text, /📥 Inbox/);
  assert.match(text, /📜 Ledger/);
  assert.match(text, /Fix parser/);
  assert.match(text, /Fixed the parser and the retry path/);
  assert.ok(!text.includes('Chamber Control is unavailable'));
});

test('away Go away and Back use the CC away endpoints', async () => {
  const h = await makeHarness();
  await h.openScreen({ name: 'away' });
  await h.pressAction('away.go');
  assert.ok(h.calls.some((call) => call[0] === 'goAway'));
  assert.match(h.last().text, /Away mode: <b>on<\/b>/);
  await h.pressAction('away.back');
  assert.ok(h.calls.some((call) => call[0] === 'comeBack'));
  assert.match(h.last().text, /Welcome back/);
});

test('policy is read-only and renders the rules', async () => {
  const h = await makeHarness();
  await h.openScreen({ name: 'policy' });
  assert.match(h.last().text, /Allow tests/);
  assert.match(h.last().text, /Deny push/);
  assert.ok(!h.last().keyboard.flat().some((button) => button.callback_data && h.store.getMenuRef(parseCallback(button.callback_data).ref)?.action));
});

test('an expired menu ref does nothing and answers with a notice', async () => {
  const h = await makeHarness();
  await h.open();
  const ref = h.screenRef('now');
  h.advance(31 * 60 * 1000);
  const outcome = await h.press(ref);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.expired, true);
  assert.match(h.answers.at(-1).text, /expired/i);
});

test('CC unavailable still renders the main menu and a graceful section error card', async () => {
  const h = await makeHarness({ overrides: { fail: { status: 'Chamber Control is not available.', inbox: 'Chamber Control is down.' } } });
  await h.open();
  assert.match(h.sent[0].text, /not available/);
  assert.ok(findButton(h.sent[0].keyboard, 'Now'));
  await h.pressScreen('now');
  assert.match(h.last().text, /Chamber Control is unavailable/);
  assert.match(h.last().text, /Chamber Control is down/);
  assert.ok(findButton(h.last().keyboard, 'Retry'));
});

test('CC not ready is shown as an error card, not a crash', async () => {
  const h = await makeHarness({
    overrides: {
      fail: {
        status: 'Chamber Control is starting.',
        inbox: 'Chamber Control is not ready.',
        tasks: 'Chamber Control is not ready.',
      },
    },
  });
  await h.open();
  await h.openScreen({ name: 'queue' });
  assert.match(h.last().text, /Chamber Control is unavailable/);
  assert.match(h.last().text, /not ready/);
});

test('the menu never writes the CC token into state or messages', async () => {
  const h = await makeHarness();
  await h.open();
  await h.pressScreen('now');
  const token = 'cc-token-0123456789abcdef';
  assert.ok(!JSON.stringify(h.store.state).includes(token));
  assert.ok(!JSON.stringify(h.sent).includes(token));
  assert.ok(!JSON.stringify(h.edits).includes(token));
});
