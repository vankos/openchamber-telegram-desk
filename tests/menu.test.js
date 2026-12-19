'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { createSessionMenu, renderProjects, renderProject, renderPrompt } = require('../service/lib/menu');
const { silentLogger } = require('../service/lib/log');

const PROJECTS = [
  { id: 'prj_one', name: 'Repo one', directory: '/repo/one', sessionCount: 2, updatedAt: 200 },
  { id: 'prj_two', name: 'Repo two', directory: '/repo/two', sessionCount: 0, updatedAt: 100 },
];
const SESSIONS = [
  { id: 'ses_1', title: 'Fix parser', status: 'waiting', pendingCount: 1, updatedAt: 200 },
  { id: 'ses_2', title: 'Build release', status: 'busy', pendingCount: 0, updatedAt: 150 },
];

const makeHarness = async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-menu-'));
  let now = 1_000_000;
  const store = new Store({ dir, clock: () => now, logger: silentLogger });
  await store.load();
  store.setPrimaryChat(100);
  store.addPairedId(100);
  const sent = [];
  const edits = [];
  const callbackAnswers = [];
  const telegram = {
    async sendMessage(payload) {
      sent.push(payload);
      return { message_id: 500 + sent.length };
    },
    async editMessageText(payload) {
      edits.push(payload);
      return true;
    },
    async answerCallbackQuery(payload) {
      callbackAnswers.push(payload);
      return true;
    },
  };
  const hostCalls = [];
  const host = {
    sessions: {
      async start(input) {
        hostCalls.push(['start', input]);
        return { sessionId: 'ses_new', directory: input.directory };
      },
    },
  };
  const workspace = {
    async listProjects() { return PROJECTS.map((project) => ({ ...project })); },
    async listSessions({ project } = {}) {
      return project?.id === 'prj_one' ? SESSIONS.map((session) => ({ ...session })) : [];
    },
    async sessionById(sessionId) {
      return SESSIONS.find((session) => session.id === sessionId)
        ?? (sessionId === 'ses_new' ? { id: 'ses_new', title: 'New task', parentId: null, directory: '/repo/one' } : null);
    },
    async projectForSession(sessionOrId) {
      const sessionId = typeof sessionOrId === 'string' ? sessionOrId : sessionOrId?.id;
      return sessionId === 'ses_new' || sessionId === 'ses_1' ? PROJECTS[0] : PROJECTS[1];
    },
    directoryName(value) { return String(value ?? '').split(/[\\/]/).filter(Boolean).at(-1) ?? null; },
  };
  const enforceCalls = [];
  const sessionEvents = {
    async enforceSelection(input) { enforceCalls.push(input); },
  };
  const menu = createSessionMenu({
    store,
    telegram,
    workspace,
    host,
    sessionEvents,
    logger: silentLogger,
    clock: () => now,
    appUrl: 'http://127.0.0.1:3000',
  });
  return {
    dir, store, sent, edits, callbackAnswers, hostCalls, enforceCalls, menu,
    advance: (ms) => { now += ms; },
    findRef(predicate) {
      return Object.entries(store.state.menuRefs).find(([, entry]) => predicate(entry))?.[0] ?? null;
    },
  };
};

const flatten = (keyboard) => (keyboard ?? []).flat();

test('renderProjects lists projects, paginates and marks the selection', () => {
  const projects = Array.from({ length: 10 }, (_, index) => ({
    id: `prj_${index}`, name: `Project ${index}`, directory: `/repo/${index}`, sessionCount: index, updatedAt: index,
  }));
  const card = renderProjects({
    projects,
    selection: { sessionId: 'ses_1', title: 'Fix parser' },
    page: 0,
  });
  assert.match(card.text, /Telegram Desk projects/);
  assert.match(card.text, /page 1\/2/);
  assert.match(card.text, /Current/);
  const labels = flatten(card.buttons).map((button) => button.label);
  assert.ok(labels.includes('Next ➡'));
  assert.ok(labels.some((label) => label.includes('Clear selection')));
});

test('renderProject lists sessions, the selected mark and New session', () => {
  const card = renderProject({
    project: PROJECTS[0],
    sessions: SESSIONS,
    selection: { sessionId: 'ses_1', title: 'Fix parser' },
    sessionPage: 0,
    appUrl: 'http://127.0.0.1:3000',
  });
  assert.match(card.text, /Repo one/);
  assert.match(card.text, /Sessions/);
  assert.match(card.text, /Fix parser/);
  assert.match(card.text, /Build release/);
  const labels = flatten(card.buttons).map((button) => button.label);
  assert.ok(labels.some((label) => label.includes('New session')));
  assert.ok(labels.some((label) => label.includes('Open current')));
  assert.ok(card.buttons.some((row) => row.some((button) => button.target?.url === 'http://127.0.0.1:3000/?session=ses_1')));
});

test('renderPrompt asks for the first message', () => {
  const card = renderPrompt({ title: 'New session', text: 'Reply with the task.', back: { name: 'projects' } });
  assert.match(card.text, /New session/);
  assert.match(card.text, /next reply is used once/);
});

test('opening the menu sends one message with project buttons', async () => {
  const h = await makeHarness();
  const opened = await h.menu.open({ chatId: 100 });
  assert.equal(opened.ok, true);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /Repo one/);
  assert.match(h.sent[0].text, /Repo two/);
  assert.ok(flatten(h.sent[0].keyboard).some((button) => button.callback_data));
});

test('selecting a session binds it and returns to the project', async () => {
  const h = await makeHarness();
  await h.menu.open({ chatId: 100 });
  const ref = h.findRef((entry) => entry.screen?.name === 'project' && entry.label);
  assert.ok(ref, 'project button ref exists');
  const messageId = h.sent[0].keyboard.length ? 501 : 501;
  const result = await h.menu.handleCallback({
    callbackQueryId: 'cb1', chatId: 100, messageId, ref,
  });
  assert.equal(result.ok, true);
  const sessionRef = h.findRef((entry) => entry.action?.name === 'session.select');
  assert.ok(sessionRef, 'session button ref exists');
  const selected = await h.menu.handleCallback({
    callbackQueryId: 'cb2', chatId: 100, messageId, ref: sessionRef,
  });
  assert.equal(selected.ok, true);
  assert.equal(h.store.selection().sessionId, 'ses_1');
  assert.equal(h.store.selection().chatId, 100);
  assert.deepEqual(h.enforceCalls.at(-1), { closeCards: true });
  assert.ok(h.edits.some((edit) => /Selected Fix parser/.test(edit.text)));
});

test('New session prompts and creates in the chosen project', async () => {
  const h = await makeHarness();
  await h.menu.open({ chatId: 100 });
  const projectRef = h.findRef((entry) => entry.screen?.name === 'project');
  await h.menu.handleCallback({ callbackQueryId: 'cb1', chatId: 100, messageId: 501, ref: projectRef });
  const promptRef = h.findRef((entry) => entry.screen?.name === 'prompt');
  assert.ok(promptRef, 'new session prompt ref exists');
  const shown = await h.menu.handleCallback({ callbackQueryId: 'cb2', chatId: 100, messageId: 501, ref: promptRef });
  assert.equal(shown.ok, true);
  assert.ok(h.store.getMenuPrompt(100, 501), 'prompt is registered');

  const handled = await h.menu.handleText({ chatId: 100, messageId: 501, text: 'ship the fix' });
  assert.equal(handled, true);
  assert.deepEqual(h.hostCalls[0][1], {
    prompt: 'ship the fix',
    projectId: 'prj_one',
    directory: '/repo/one',
    title: 'ship the fix',
  });
  assert.equal(h.store.selection().sessionId, 'ses_new');
  assert.equal(h.store.selection().projectName, 'Repo one');
  assert.ok(h.edits.some((edit) => /New session started/.test(edit.text)));
});

test('Clear selection drops the current session', async () => {
  const h = await makeHarness();
  h.store.setSelection({ sessionId: 'ses_1', title: 'Fix parser', chatId: 100, projectId: 'prj_one' });
  await h.menu.open({ chatId: 100 });
  const ref = h.findRef((entry) => entry.action?.name === 'session.clear');
  assert.ok(ref);
  const result = await h.menu.handleCallback({ callbackQueryId: 'cb1', chatId: 100, messageId: 501, ref });
  assert.equal(result.ok, true);
  assert.equal(h.store.selection(), null);
  assert.ok(h.edits.some((edit) => /Selection cleared/.test(edit.text)));
});

test('an expired menu ref is refused', async () => {
  const h = await makeHarness();
  await h.menu.open({ chatId: 100 });
  const ref = h.findRef(() => true);
  h.advance(31 * 60 * 1000);
  const result = await h.menu.handleCallback({ callbackQueryId: 'cb1', chatId: 100, messageId: 501, ref });
  assert.equal(result.expired, true);
  assert.equal(h.store.selection(), null);
});

test('a project with no sessions still offers New session', () => {
  const card = renderProject({ project: PROJECTS[1], sessions: [], selection: null, sessionPage: 0 });
  assert.match(card.text, /No sessions in this project yet/);
  assert.ok(flatten(card.buttons).some((button) => button.label.includes('New session')));
});
