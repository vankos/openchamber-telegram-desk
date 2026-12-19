'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { createOutbox } = require('../service/lib/outbox');
const { createSessionEvents } = require('../service/lib/session-events');
const { createAnswerEngine } = require('../service/lib/answers');
const { createWorkspace } = require('../service/lib/workspace');
const { createCommands } = require('../service/lib/commands');
const { createFormState } = require('../service/lib/forms');
const { silentLogger } = require('../service/lib/log');
const { VoiceError } = require('../service/lib/voice');

const makeHarness = async ({ transcribeVoice = null, sendPhotos = null, menu = null } = {}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-commands-'));
  let now = 2_000_000;
  const store = new Store({ dir, clock: () => now, logger: silentLogger });
  await store.load();
  const settings = {
    tokenPresent: true,
    settingsAllowlist: [100],
    notifySetting: 'active',
  };
  const sent = [];
  const telegram = {
    async sendMessage(payload) { sent.push(payload); return { message_id: 900 + sent.length }; },
    async editMessageText() { return true; },
  };
  const hostCalls = [];
  const host = {
    available: true,
    sessions: {
      async start(...args) { hostCalls.push(['start', ...args]); return { sessionId: 'ses_new', directory: '/repo/one' }; },
      async send(...args) { hostCalls.push(['send', ...args]); return { sent: true }; },
      async stop(...args) { hostCalls.push(['stop', ...args]); return { stopped: true }; },
      async status(sessionId) { hostCalls.push(['status', sessionId]); return { status: sessionId === 'ses_2' ? 'busy' : 'idle' }; },
      async answerForm(...args) { hostCalls.push(['answerForm', ...args]); return { answered: true }; },
      async answerPermission(...args) { hostCalls.push(['answerPermission', ...args]); return { answered: true }; },
    },
  };
  const sessions = [
    { id: 'ses_1', title: 'Fix parser', parentId: null, projectId: 'prj_one', directory: '/repo/one', updatedAt: 200 },
    { id: 'ses_2', title: 'Build release', parentId: null, projectId: 'prj_two', directory: '/repo/two', updatedAt: 100 },
  ];
  const opencode = {
    available: true,
    async listSessions() { return sessions.map((session) => ({ ...session })); },
    async listProjects() {
      return [
        { id: 'prj_one', name: 'Repo one', directory: '/repo/one', updatedAt: 200 },
        { id: 'prj_two', name: 'Repo two', directory: '/repo/two', updatedAt: 100 },
      ];
    },
    async listActiveSessionIds() { return new Set(['ses_2']); },
  };
  const outbox = createOutbox({ store, telegram, logger: silentLogger, clock: () => now });
  const sessionEvents = createSessionEvents({
    store,
    host,
    telegram,
    outbox,
    opencode: { messages: async () => [{ type: 'user', text: 'Real user request' }] },
    logger: silentLogger,
    getSettings: () => settings,
    clock: () => now,
  });
  const workspace = createWorkspace({
    store, opencode, host, sessionEvents, logger: silentLogger, clock: () => now,
  });
  const answerEngine = createAnswerEngine({ store, host, telegram, logger: silentLogger, clock: () => now });
  const menuOpens = [];
  const menuStub = menu ?? {
    async open(input) {
      menuOpens.push(input);
      return { ok: true };
    },
  };
  const commands = createCommands({
    store,
    host,
    workspace,
    sessionEvents,
    answerEngine,
    menu: menuStub,
    transcribeVoice,
    sendPhotos,
    logger: silentLogger,
    getSettings: () => settings,
    clock: () => now,
  });
  const select = (patch = {}) => store.setSelection({
    sessionId: 'ses_1',
    title: 'Fix parser',
    projectId: 'prj_one',
    projectName: 'Repo one',
    directory: '/repo/one',
    chatId: 100,
    ...patch,
  });
  return {
    dir,
    store,
    settings,
    sent,
    hostCalls,
    host,
    opencode,
    outbox,
    sessionEvents,
    answerEngine,
    workspace,
    commands,
    menuOpens,
    select,
    advance: (ms) => { now += ms; },
  };
};

const message = (h, text, extra = {}) => h.commands.handleMessage({
  chatId: 100,
  userId: 100,
  text,
  isPrivate: true,
  chatType: 'private',
  ...extra,
});

test('unauthorized chats are ignored', async () => {
  const h = await makeHarness();
  const result = await h.commands.handleMessage({
    chatId: 999, userId: 999, text: '/status', isPrivate: true, chatType: 'private',
  });
  assert.equal(result, null);
});

test('a pairing code allows a private chat and is single use', async () => {
  const h = await makeHarness();
  h.store.setPairCode('ABCD2345', 600_000);
  const paired = await h.commands.handleMessage({
    chatId: 200, userId: 200, text: '/start ABCD-2345', isPrivate: true, chatType: 'private', botUsername: 'desk_bot',
  });
  assert.match(paired.text, /Paired/);
  assert.deepEqual(h.store.state.pairedIds, [200]);
  const again = await h.commands.handleMessage({
    chatId: 200, userId: 200, text: '/start', isPrivate: true, chatType: 'private', botUsername: 'desk_bot',
  });
  assert.match(again.text, /already paired/i);
});

test('/menu opens the project picker', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  const result = await message(h, '/menu');
  assert.equal(result.quiet, true);
  assert.deepEqual(h.menuOpens.at(-1), { chatId: 100, screen: { name: 'projects', page: 0 } });
});

test('/status names the selected session and other work', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  h.select();
  h.store.state.forms['ses_1:frm_1'] = { sessionId: 'ses_1', closed: false, updatedAt: 1 };
  const result = await message(h, '/status');
  assert.match(result.text, /Current session/);
  assert.match(result.text, /Fix parser/);
  assert.match(result.text, /0 busy · 1 waiting/);
  assert.doesNotMatch(result.text, /Build release/);
  assert.match(result.text, /Repo one/);
});

test('/status without a selection explains the menu', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  const result = await message(h, '/status');
  assert.match(result.text, /Current session.*none/);
  assert.match(result.text, /\/menu/);
});

test('/sessions opens the current session project', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  h.select();
  const result = await message(h, '/sessions');
  assert.equal(result.quiet, true);
  assert.deepEqual(h.menuOpens.at(-1), {
    chatId: 100,
    screen: { name: 'project', projectId: 'prj_one', sessionPage: 0 },
  });
});

test('/sessions falls back to projects without a selection', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  const result = await message(h, '/sessions');
  assert.equal(result.quiet, true);
  assert.deepEqual(h.menuOpens.at(-1), { chatId: 100, screen: { name: 'projects', page: 0 } });
});

test('/new starts a session in the selected project and selects it', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  h.select();
  const result = await message(h, '/new ship the fix');
  assert.match(result.text, /New session started/);
  assert.equal(result.sessionId, 'ses_new');
  const [call] = h.hostCalls.filter((entry) => entry[0] === 'start');
  assert.deepEqual(call[1], {
    prompt: 'ship the fix',
    projectId: 'prj_one',
    directory: '/repo/one',
    title: 'ship the fix',
  });
  assert.equal(h.store.selection().sessionId, 'ses_new');
  assert.equal(h.store.selection().projectName, 'Repo one');
});

test('/new uses the last browsed project without a selection', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  h.store.setLastProject({ id: 'prj_two', name: 'Repo two', directory: '/repo/two' });
  const result = await message(h, '/new build');
  assert.match(result.text, /New session started/);
  assert.deepEqual(h.hostCalls.filter((entry) => entry[0] === 'start').at(-1)[1], {
    prompt: 'build',
    projectId: 'prj_two',
    directory: '/repo/two',
    title: 'build',
  });
});

test('/new asks for a project when none is known', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  const result = await message(h, '/new build');
  assert.match(result.text, /Choose a project with \/menu/);
  assert.equal(h.hostCalls.some((entry) => entry[0] === 'start'), false);
});

test('plain text goes to the selected session', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  h.select();
  const result = await message(h, 'continue please');
  assert.match(result.text, /Sent to/);
  assert.deepEqual(h.hostCalls.filter((entry) => entry[0] === 'send').at(-1), ['send', 'ses_1', 'continue please']);
});

test('plain text without a selection asks for the menu', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  const result = await message(h, 'hello');
  assert.match(result.text, /No session selected/);
  assert.equal(h.hostCalls.some((entry) => entry[0] === 'send'), false);
});

test('a reply goes to the session its bot message belongs to', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  h.store.recordMessage(100, 50, { sessionId: 'ses_2', sessionTitle: 'Build release' });
  const result = await message(h, 'keep going', {
    replyToMessageId: 50,
    replyQuote: { messageId: 50, text: 'Earlier card' },
  });
  assert.match(result.text, /Sent to/);
  assert.deepEqual(h.hostCalls.filter((entry) => entry[0] === 'send').at(-1), [
    'send',
    'ses_2',
    '↪ В ответ на: Earlier card\n\nkeep going',
  ]);
});

test('a reply to an open question card answers its text field', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  h.select();
  const form = createFormState({ sessionId: 'ses_1', sessionTitle: 'Fix parser' }, {
    id: 'frm_1',
    title: 'Branch?',
    fields: [{ key: 'branch', type: 'string', title: 'Branch', required: true }],
  });
  h.store.state.forms['ses_1:frm_1'] = form;
  h.store.recordMessage(100, 60, { sessionId: 'ses_1', sessionTitle: 'Fix parser', kind: 'form', formKey: 'ses_1:frm_1' });
  const result = await message(h, 'feature/x', { replyToMessageId: 60 });
  assert.match(result.text, /Answer sent/);
  assert.deepEqual(h.hostCalls.filter((entry) => entry[0] === 'answerForm').at(-1), [
    'answerForm', 'ses_1', 'frm_1', { branch: 'feature/x' }, undefined,
  ]);
});

test('voice notes go to the selected session', async () => {
  const calls = [];
  const h = await makeHarness({
    transcribeVoice: async (input) => { calls.push(input); return 'voice text'; },
  });
  h.store.addPairedId(100);
  h.select();
  const result = await h.commands.handleVoice({ chatId: 100, userId: 100, voice: { file_id: 'v1' } });
  assert.match(result.text, /Transcribed/);
  assert.match(result.text, /voice text/);
  assert.equal(calls.length, 1);
  assert.deepEqual(h.hostCalls.filter((entry) => entry[0] === 'send').at(-1), ['send', 'ses_1', 'voice text']);
});

test('voice notes without a selection do not transcribe', async () => {
  let called = false;
  const h = await makeHarness({ transcribeVoice: async () => { called = true; return 'x'; } });
  h.store.addPairedId(100);
  const result = await h.commands.handleVoice({ chatId: 100, userId: 100, voice: { file_id: 'v1' } });
  assert.match(result.text, /No session selected/);
  assert.equal(called, false);
});

test('voice failures keep a clear reply', async () => {
  const h = await makeHarness({
    transcribeVoice: async () => { throw new VoiceError('ffmpeg is missing', 'VOICE_NO_FFMPEG'); },
  });
  h.store.addPairedId(100);
  h.select();
  const result = await h.commands.handleVoice({ chatId: 100, userId: 100, voice: { file_id: 'v1' } });
  assert.match(result.text, /Voice note not sent/);
  assert.match(result.text, /ffmpeg/);
});

test('photos go to the selected session', async () => {
  const calls = [];
  const h = await makeHarness({ sendPhotos: async (input) => { calls.push(input); } });
  h.store.addPairedId(100);
  h.select();
  const result = await h.commands.handlePhoto({
    chatId: 100,
    userId: 100,
    media: { kind: 'photo', fileId: 'f1' },
    caption: 'proof',
  });
  assert.match(result.text, /sent to/);
  assert.equal(calls[0].sessionId, 'ses_1');
  assert.equal(calls[0].caption, 'proof');
});

test('photos without a selection ask for the menu', async () => {
  const h = await makeHarness({ sendPhotos: async () => {} });
  h.store.addPairedId(100);
  const result = await h.commands.handlePhoto({ chatId: 100, userId: 100, media: { kind: 'photo', fileId: 'f1' } });
  assert.match(result.text, /No session selected/);
});

test('/digest is no longer a command', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  h.select();
  const result = await message(h, '/digest');
  assert.match(result.text, /Unknown command/);
});

test('/help lists the menu and session commands', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  const result = await message(h, '/help');
  assert.match(result.text, /\/menu/);
  assert.match(result.text, /\/new/);
  assert.doesNotMatch(result.text, /Chamber Control/);
});

test('/stop and /send are reported as removed', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  assert.match((await message(h, '/stop')).text, /removed/);
  assert.match((await message(h, '/send hi')).text, /removed/);
});

test('/unpair removes the paired chat but reports the settings allowlist', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  const result = await message(h, '/unpair');
  assert.match(result.text, /still allowed by the extension settings/);
  assert.equal(h.store.state.pairedIds.includes(100), false);
});

test('unknown commands keep the help hint', async () => {
  const h = await makeHarness();
  h.store.addPairedId(100);
  const result = await message(h, '/cc');
  assert.match(result.text, /Unknown command/);
});
