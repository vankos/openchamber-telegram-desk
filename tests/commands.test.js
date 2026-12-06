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
const { createCommands } = require('../service/lib/commands');
const { createFormState } = require('../service/lib/forms');
const { silentLogger } = require('../service/lib/log');
const { VoiceError } = require('../service/lib/voice');

const makeHarness = async ({ transcribeVoice = null, sendPhotos = null, cc = null, menu = null, logger = silentLogger } = {}) => {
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
  const opencode = {
    available: true,
    async listSessions() {
      return [
        { id: 'ses_1', title: 'Fix parser', parentId: null, directory: '/repo/one', updatedAt: 200 },
        { id: 'ses_2', title: 'Build release', parentId: null, directory: '/repo/two', updatedAt: 100 },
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
  const answerEngine = createAnswerEngine({ store, host, telegram, logger: silentLogger, clock: () => now });
  const commands = createCommands({
    store, host, opencode, sessionEvents, answerEngine, menu, transcribeVoice, sendPhotos, cc, logger, getSettings: () => settings, clock: () => now,
  });
  return { dir, store, settings, sent, hostCalls, host, opencode, outbox, sessionEvents, answerEngine, commands, advance: (ms) => { now += ms; } };
};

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

test('/status reports waiting, busy and idle sessions', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.state.forms['ses_1:frm_1'] = { sessionId: 'ses_1', closed: false, updatedAt: 1 };
  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/status', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /1 busy/);
  assert.match(result.text, /1 waiting/);
  assert.match(result.text, /Fix parser/);
  assert.match(result.text, /Crew task wakes: on/);
  assert.match(result.text, /Telegram Desk panel/);
});

test('/sessions lists work in progress and stores the list index', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  const sessions = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/sessions', isPrivate: true, chatType: 'private',
  });
  assert.match(sessions.text, /Build release/);
  assert.doesNotMatch(sessions.text, /Fix parser/);
  assert.deepEqual(h.store.lastSessionList(100), ['ses_2']);
});

test('a deleted session leaves /sessions', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.touchSession('ses_gone', { title: 'Deleted session', status: 'busy', directory: '/repo/gone' });
  await h.sessionEvents.handle({
    v: 1,
    requestId: 'req_deleted',
    event: {
      id: 'evt_deleted',
      type: 'session-deleted',
      at: 1,
      session: { id: 'ses_gone', parentId: null },
      project: { directory: '/repo/gone' },
      linked: [],
    },
  });
  assert.equal(h.store.state.sessionRegistry.ses_gone, undefined);

  const sessions = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/sessions', isPrivate: true, chatType: 'private',
  });
  assert.doesNotMatch(sessions.text, /ses_gone/);
  assert.match(sessions.text, /Build release/);
  assert.doesNotMatch(sessions.text, /Fix parser/);
});

test('/new starts a session with the task and routes the confirmation', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/new fix the failing tests', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /New session started/);
  assert.match(result.text, /ses_new/);
  assert.equal(result.sessionId, 'ses_new');
  assert.deepEqual(h.hostCalls.find((call) => call[0] === 'start'), ['start', { prompt: 'fix the failing tests', directory: '/repo/one' }]);
  assert.equal(h.store.isWatched('ses_new'), true);
  assert.equal(h.store.state.sessionRegistry.ses_new.status, 'busy');
  assert.equal(h.store.state.sessionRegistry.ses_new.directory, '/repo/one');
});

test('/new requires a task', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/new', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /Usage: \/new/);
  assert.equal(h.hostCalls.filter((call) => call[0] === 'start').length, 0);
});

test('/new explains when no project is known', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.opencode.listSessions = async () => [];
  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/new ship it', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /No project is known/);
  assert.equal(h.hostCalls.filter((call) => call[0] === 'start').length, 0);
});

test('/new explains a missing model', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.host.sessions.start = async () => {
    const error = new Error('No model');
    error.code = 'NO_MODEL';
    throw error;
  };
  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/new go', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /No model/);
  assert.equal(result.sessionId, undefined);
});

test('/send and /stop are removed and never reach the host', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });

  for (const text of ['/send hello', '/send ses_1 hi', '/stop', '/stop ses_1']) {
    const result = await h.commands.handleMessage({
      chatId: 100, userId: 100, text, isPrivate: true, chatType: 'private',
    });
    assert.match(result.text, /was removed/);
    assert.match(result.text, /plain message|OpenChamber|Chamber Control menu/);
  }
  assert.equal(h.hostCalls.filter((call) => call[0] === 'send' || call[0] === 'stop').length, 0);
});

test('/questions opens the Questions screen and /cc still opens the main menu', async () => {
  const opened = [];
  const menu = {
    async open(payload) {
      opened.push(payload);
      return { ok: true };
    },
  };
  const h = await makeHarness({ menu });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);

  const questions = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/questions', isPrivate: true, chatType: 'private',
  });
  assert.deepEqual(questions, { quiet: true });
  assert.deepEqual(opened, [{ chatId: 100, screen: { name: 'questions' } }]);

  const cc = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/cc', isPrivate: true, chatType: 'private',
  });
  assert.deepEqual(cc, { quiet: true });
  assert.deepEqual(opened.at(-1), { chatId: 100, screen: { name: 'main' } });
});

test('/help names /questions and the current Chamber Control sections', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  const help = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/help', isPrivate: true, chatType: 'private',
  });
  assert.match(help.text, /\/questions — pending questions from the lead/);
  assert.match(help.text, /\/cc — Chamber Control menu: now, questions, crew, pulse/);
  assert.doesNotMatch(help.text, /\/queue\b/);
});

test('/digest records the digest time and reports pending answers', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.state.forms['ses_1:frm_1'] = { sessionId: 'ses_1', closed: false, updatedAt: 1 };
  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/digest', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /digest/i);
  assert.match(result.text, /1 question/);
  assert.ok(h.store.lastDigest(100) > 0);
});

test('a reply to a session message is sent to that session with a quoted prefix', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.recordMessage(100, 501, { sessionId: 'ses_2', sessionTitle: 'Build release', kind: 'finish' });
  const result = await h.commands.handleMessage({
    chatId: 100,
    userId: 100,
    text: 'one more thing',
    isPrivate: true,
    chatType: 'private',
    replyToMessageId: 501,
    replyQuote: { messageId: 501, text: 'The build is green. Next?' },
  });
  assert.match(result.text, /Sent to/);
  assert.deepEqual(
    h.hostCalls.find((call) => call[0] === 'send'),
    ['send', 'ses_2', '↪ В ответ на: The build is green. Next?\n\none more thing'],
  );
});

test('a reply to a message without text quotes its message id', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.recordMessage(100, 501, { sessionId: 'ses_2', sessionTitle: 'Build release', kind: 'finish' });
  await h.commands.handleMessage({
    chatId: 100,
    userId: 100,
    text: 'what is this?',
    isPrivate: true,
    chatType: 'private',
    replyToMessageId: 501,
    replyQuote: { messageId: 501, text: '' },
  });
  assert.deepEqual(
    h.hostCalls.find((call) => call[0] === 'send'),
    ['send', 'ses_2', '↪ В ответ на сообщение #501\n\nwhat is this?'],
  );
});

test('a quoted reply caps the quote at 200 characters', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.recordMessage(100, 501, { sessionId: 'ses_2', sessionTitle: 'Build release', kind: 'finish' });
  await h.commands.handleMessage({
    chatId: 100,
    userId: 100,
    text: 'continue',
    isPrivate: true,
    chatType: 'private',
    replyToMessageId: 501,
    replyQuote: { messageId: 501, text: 'x'.repeat(250) },
  });
  const sent = h.hostCalls.find((call) => call[0] === 'send');
  assert.equal(sent[2], `↪ В ответ на: ${'x'.repeat(199)}…\n\ncontinue`);
});

test('a reply to an open form answers its text field', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  const form = createFormState(
    { sessionId: 'ses_1', sessionTitle: 'Fix parser', chatId: 100 },
    {
      id: 'frm_1',
      title: 'Details',
      fields: [{ key: 'note', type: 'string', title: 'Note', required: true }],
    },
  );
  form.messageId = 777;
  h.store.state.forms['ses_1:frm_1'] = form;
  h.store.recordMessage(100, 777, { sessionId: 'ses_1', sessionTitle: 'Fix parser', kind: 'form', formKey: 'ses_1:frm_1' });
  const result = await h.commands.handleMessage({
    chatId: 100,
    userId: 100,
    text: 'some details',
    isPrivate: true,
    chatType: 'private',
    replyToMessageId: 777,
    replyQuote: { messageId: 777, text: 'Details question card' },
  });
  assert.match(result.text, /Answer sent|Saved/);
  const call = h.hostCalls.find((item) => item[0] === 'answerForm');
  assert.deepEqual(call, ['answerForm', 'ses_1', 'frm_1', { note: 'some details' }, undefined]);
});

test('unknown commands and plain text get a short help reply', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  const unknown = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/nope', isPrivate: true, chatType: 'private',
  });
  assert.match(unknown.text, /Unknown command/);
  const plain = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: 'hello', isPrivate: true, chatType: 'private',
  });
  assert.match(plain.text, /Send a plain message/);
  assert.match(plain.text, /reply to a bot message/i);
  const help = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/help', isPrivate: true, chatType: 'private',
  });
  assert.doesNotMatch(help.text, /\/send/);
  assert.doesNotMatch(help.text, /\/stop/);
  assert.match(help.text, /plain message/);
});

test('plain text goes to the bound lead and keeps the hint when there is none', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });

  const sent = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '  please continue  ', isPrivate: true, chatType: 'private',
  });
  assert.match(sent.text, /Sent to/);
  assert.deepEqual(h.hostCalls.find((call) => call[0] === 'send'), ['send', 'ses_2', 'please continue']);

  h.store.clearLeadSession();
  const before = h.hostCalls.filter((call) => call[0] === 'send').length;
  const hint = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: 'hello', isPrivate: true, chatType: 'private',
  });
  assert.match(hint.text, /Send a plain message/);
  assert.equal(h.hostCalls.filter((call) => call[0] === 'send').length, before);
});

test('a voice note is transcribed and sent to the lead', async () => {
  const transcribed = [];
  const h = await makeHarness({
    transcribeVoice: async ({ voice }) => {
      transcribed.push(voice);
      return '  take the screenshots  ';
    },
  });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });

  const result = await h.commands.handleVoice({
    chatId: 100,
    userId: 100,
    voice: { file_id: 'voice_file_1', duration: 4, file_size: 1024 },
  });
  assert.match(result.text, /Transcribed/);
  assert.match(result.text, /take the screenshots/);
  assert.match(result.text, /Build release/);
  assert.equal(transcribed[0].file_id, 'voice_file_1');
  assert.deepEqual(h.hostCalls.find((call) => call[0] === 'send'), ['send', 'ses_2', 'take the screenshots']);
});

test('a voice note with the dictation model still downloading gets a clear reply and sends nothing', async () => {
  const h = await makeHarness({
    transcribeVoice: async () => {
      throw new VoiceError(
        'The local dictation model is still downloading (12%). Try again when it finishes.',
        'VOICE_MODEL_DOWNLOADING',
      );
    },
  });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });

  const result = await h.commands.handleVoice({
    chatId: 100,
    userId: 100,
    voice: { file_id: 'voice_file_1' },
  });
  assert.match(result.text, /Voice note not sent/);
  assert.match(result.text, /still downloading/);
  assert.match(result.text, /12%/);
  assert.equal(h.hostCalls.filter((call) => call[0] === 'send').length, 0);
});

test('the voice handler logs the Telegram cause and keeps the type fallback', async () => {
  const entries = [];
  const logger = {
    debug() {},
    info() {},
    warn(message, meta) { entries.push({ message, meta }); },
    error() {},
  };
  const token = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';
  const h = await makeHarness({
    logger,
    transcribeVoice: async () => {
      throw new VoiceError('Could not download the voice note from Telegram. Try again.', 'VOICE_TELEGRAM_FAILED', {
        cause: {
          code: 500,
          status: 500,
          transient: true,
          description: `downloadFile: HTTP 500 ${token}`,
        },
      });
    },
  });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });

  const result = await h.commands.handleVoice({
    chatId: 100,
    userId: 100,
    voice: { file_id: 'voice_file_1' },
  });
  assert.match(result.text, /Could not download the voice note from Telegram\. Try again\./);
  assert.match(result.text, /You can type the message instead\./);
  const entry = entries.find((item) => item.message === 'Voice transcription failed');
  assert.ok(entry);
  assert.equal(entry.meta.voiceCode, 'VOICE_TELEGRAM_FAILED');
  assert.equal(entry.meta.code, 500);
  assert.equal(entry.meta.status, 500);
  assert.equal(entry.meta.transient, true);
  assert.match(entry.meta.description, /redacted-token/);
  assert.ok(!JSON.stringify(entries).includes(token));
  assert.equal(h.hostCalls.filter((call) => call[0] === 'send').length, 0);
});

test('a voice note without a lead is refused before transcription', async () => {
  let calls = 0;
  const h = await makeHarness({
    transcribeVoice: async () => {
      calls += 1;
      return 'unused';
    },
  });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);

  const result = await h.commands.handleVoice({
    chatId: 100,
    userId: 100,
    voice: { file_id: 'voice_file_1' },
  });
  assert.match(result.text, /No Telegram lead/);
  assert.equal(calls, 0);
  assert.equal(h.hostCalls.filter((call) => call[0] === 'send').length, 0);
});

test('a photo with a caption is delivered to the lead', async () => {
  const delivered = [];
  const h = await makeHarness({ sendPhotos: async (args) => { delivered.push(args); } });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });

  const result = await h.commands.handlePhoto({
    chatId: 100,
    userId: 100,
    media: { kind: 'photo', fileId: 'photo_1', mime: 'image/jpeg', name: 'photo.jpg', size: 128 },
    caption: '  Look at this  ',
  });
  assert.match(result.text, /Photo sent/);
  assert.match(result.text, /Build release/);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].sessionId, 'ses_2');
  assert.equal(delivered[0].caption, 'Look at this');
  assert.equal(delivered[0].media.fileId, 'photo_1');
});

test('a photo without a lead is refused before delivery', async () => {
  let calls = 0;
  const h = await makeHarness({ sendPhotos: async () => { calls += 1; } });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  const result = await h.commands.handlePhoto({
    chatId: 100,
    userId: 100,
    media: { kind: 'photo', fileId: 'photo_1', mime: 'image/jpeg', name: 'photo.jpg' },
  });
  assert.match(result.text, /No Telegram lead/);
  assert.equal(calls, 0);
});

test('album and image-document acknowledgements say what was sent', async () => {
  const delivered = [];
  const h = await makeHarness({ sendPhotos: async (args) => { delivered.push(args); } });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });

  const album = await h.commands.handlePhoto({
    chatId: 100,
    userId: 100,
    media: { kind: 'photo', fileId: 'photo_2', mime: 'image/jpeg', name: 'photo.jpg' },
    album: true,
  });
  assert.match(album.text, /from an album/);

  const document = await h.commands.handlePhoto({
    chatId: 100,
    userId: 100,
    media: { kind: 'document', fileId: 'doc_1', mime: 'image/png', name: 'scan.png' },
  });
  assert.match(document.text, /Image sent/);
  assert.equal(delivered[1].media.kind, 'document');
});

test('a failed photo delivery is a clear reply, not a crash', async () => {
  const h = await makeHarness({
    sendPhotos: async () => {
      throw new Error('OpenChamber refused the photo (HTTP 400).');
    },
  });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });
  const result = await h.commands.handlePhoto({
    chatId: 100,
    userId: 100,
    media: { kind: 'photo', fileId: 'photo_3', mime: 'image/jpeg', name: 'photo.jpg' },
  });
  assert.match(result.text, /Photo not sent/);
  assert.match(result.text, /HTTP 400/);
});

test('a lead is one header line while other busy sessions still show', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });
  h.store.state.forms['ses_2:frm_lead'] = { sessionId: 'ses_2', closed: false, updatedAt: 1 };
  h.store.state.forms['ses_1:frm_other'] = { sessionId: 'ses_1', closed: false, updatedAt: 1 };

  const status = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/status', isPrivate: true, chatType: 'private',
  });
  assert.match(status.text, /sessions: 0 busy · 2 waiting/);
  assert.match(status.text, /Lead: 🔵 <b>Build release<\/b>/);
  assert.match(status.text, /Fix parser/);
  assert.equal((status.text.match(/Build release/g) ?? []).length, 1);

  const sessions = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/sessions', isPrivate: true, chatType: 'private',
  });
  assert.match(sessions.text, /1\. 🔵 <b>Fix parser<\/b>/);
  assert.match(sessions.text, /Lead: 🔵 <b>Build release<\/b>/);
  assert.equal((sessions.text.match(/Build release/g) ?? []).length, 1);
  assert.deepEqual(h.store.lastSessionList(100), ['ses_2', 'ses_1']);
});

test('/sessions shows Crew work, active and queued tasks, and busy sessions', async () => {
  const cc = {
    async workers() {
      return {
        workers: [
          { id: 'w1', name: 'Forge', profession: 'OpenChamber extension developer', status: 'busy' },
          { id: 'w2', name: 'Voice', profession: 'Voice/STT engineer', status: 'idle', lastTask: { title: 'STT test', status: 'done', at: 800 } },
          { id: 'w3', name: 'Секретарь', profession: 'Личный секретарь', status: 'idle', lastTask: { title: 'Buy list', status: 'done', at: 700 } },
        ],
        summary: { workers: 3, busy: 1, idle: 2, paused: 0 },
      };
    },
    async crewTasks() {
      return {
        tasks: [
          { id: 't1', workerId: 'w1', title: 'Telegram: work view in /sessions', status: 'running', startedAt: 900 },
          { id: 't2', workerId: 'w1', title: 'CC Now: stale questions', status: 'queued', queuedAt: 950 },
        ],
      };
    },
  };
  const h = await makeHarness({ cc });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });
  h.opencode.listActiveSessionIds = async () => new Set(['ses_1', 'ses_2']);

  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/sessions', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /Crew<\/b> · 3 workers · 1 busy · 2 idle/);
  assert.match(result.text, /🟡 <b>Forge<\/b> · OpenChamber extension developer — busy/);
  assert.match(result.text, /▶ <b>Telegram: work view in \/sessions<\/b>/);
  assert.match(result.text, /⏳ <b>CC Now: stale questions<\/b> · queued/);
  assert.match(result.text, /Voice/);
  assert.match(result.text, /Секретарь/);
  assert.match(result.text, /Fix parser/);
  assert.match(result.text, /Lead: 🟡 <b>Build release<\/b>/);
  assert.equal((result.text.match(/Build release/g) ?? []).length, 1);
});

test('/sessions falls back to busy sessions when Chamber Control is absent', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.opencode.listActiveSessionIds = async () => new Set(['ses_1']);

  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/sessions', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /Crew unavailable/);
  assert.match(result.text, /Chamber Control is not answering/);
  assert.match(result.text, /Fix parser/);

  const broken = await makeHarness({ cc: { async workers() { throw new Error('down'); } } });
  broken.store.setPrimaryChat(100);
  broken.store.addPairedId(100);
  broken.opencode.listActiveSessionIds = async () => new Set(['ses_1']);
  const failed = await broken.commands.handleMessage({
    chatId: 100, userId: 100, text: '/sessions', isPrivate: true, chatType: 'private',
  });
  assert.match(failed.text, /Crew unavailable/);
  assert.match(failed.text, /Fix parser/);
});

test('a failing Crew tasks call still shows workers and their last task', async () => {
  const h = await makeHarness({
    cc: {
      async workers() {
        return {
          workers: [{ id: 'w1', name: 'Forge', profession: 'Extension developer', status: 'idle', lastTask: { title: 'Photo messages', status: 'done', at: 900 } }],
          summary: { workers: 1, busy: 0, idle: 1 },
        };
      },
      async crewTasks() { throw new Error('tasks endpoint down'); },
    },
  });
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);

  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/status', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /Forge/);
  assert.match(result.text, /last: Photo messages/);
  assert.doesNotMatch(result.text, /Crew unavailable/);
});

test('a lead blocks /new and points the task at the lead', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });
  const result = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/new fix the failing tests', isPrivate: true, chatType: 'private',
  });
  assert.match(result.text, /Telegram lead/);
  assert.match(result.text, /Build release/);
  assert.match(result.text, /plain message/);
  assert.equal(h.hostCalls.filter((call) => call[0] === 'start').length, 0);

  const noTask = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/new', isPrivate: true, chatType: 'private',
  });
  assert.match(noTask.text, /Telegram lead/);
});

test('with a lead, replies go to the lead and other form cards are stale', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });

  h.store.recordMessage(100, 501, { sessionId: 'ses_1', sessionTitle: 'Fix parser', kind: 'finish' });
  const reply = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: 'one more thing', isPrivate: true, chatType: 'private', replyToMessageId: 501,
  });
  assert.match(reply.text, /Sent to/);
  assert.deepEqual(h.hostCalls.find((call) => call[0] === 'send'), ['send', 'ses_2', 'one more thing']);

  const otherForm = createFormState(
    { sessionId: 'ses_1', sessionTitle: 'Fix parser', chatId: 100 },
    { id: 'frm_other', title: 'Old question', fields: [{ key: 'note', type: 'string', title: 'Note', required: true }] },
  );
  otherForm.messageId = 777;
  h.store.state.forms['ses_1:frm_other'] = otherForm;
  h.store.recordMessage(100, 777, {
    sessionId: 'ses_1', sessionTitle: 'Fix parser', kind: 'form', formKey: 'ses_1:frm_other',
  });
  const stale = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: 'some details', isPrivate: true, chatType: 'private', replyToMessageId: 777,
  });
  assert.match(stale.text, /not the Telegram lead/);
  assert.equal(otherForm.closed, true);
  assert.equal(h.hostCalls.filter((call) => call[0] === 'answerForm').length, 0);

  const leadForm = createFormState(
    { sessionId: 'ses_2', sessionTitle: 'Build release', chatId: 100 },
    { id: 'frm_lead', title: 'Lead question', fields: [{ key: 'note', type: 'string', title: 'Note', required: true }] },
  );
  leadForm.messageId = 778;
  h.store.state.forms['ses_2:frm_lead'] = leadForm;
  h.store.recordMessage(100, 778, {
    sessionId: 'ses_2', sessionTitle: 'Build release', kind: 'form', formKey: 'ses_2:frm_lead',
  });
  const answered = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: 'lead details', isPrivate: true, chatType: 'private', replyToMessageId: 778,
  });
  assert.match(answered.text, /Answer sent|Saved/);
  assert.deepEqual(h.hostCalls.find((call) => call[0] === 'answerForm'), [
    'answerForm', 'ses_2', 'frm_lead', { note: 'lead details' }, undefined,
  ]);
});

test('a deleted non-lead session stays gone after the lead is cleared', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.touchSession('ses_gone', { title: 'Deleted session', status: 'busy', directory: '/repo/gone' });
  h.store.watchSession('ses_gone');
  h.store.setLeadSession({ sessionId: 'ses_2', title: 'Build release' });

  await h.sessionEvents.handle({
    v: 1,
    requestId: 'req_deleted_under_lead',
    event: {
      id: 'evt_deleted_under_lead',
      type: 'session-deleted',
      at: 1,
      session: { id: 'ses_gone', parentId: null },
      project: { directory: '/repo/gone' },
      linked: [],
    },
  });
  assert.equal(h.store.state.sessionRegistry.ses_gone, undefined);
  assert.equal(h.store.isWatched('ses_gone'), false);
  assert.equal(h.store.state.stats.ignored, 1);
  assert.equal(h.store.leadSession().sessionId, 'ses_2');

  h.store.clearLeadSession();
  const sessions = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/sessions', isPrivate: true, chatType: 'private',
  });
  assert.doesNotMatch(sessions.text, /ses_gone/);
  assert.match(sessions.text, /ses_2/);
  assert.doesNotMatch(sessions.text, /ses_1/);
  const status = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/status', isPrivate: true, chatType: 'private',
  });
  assert.doesNotMatch(status.text, /ses_gone/);
});

test('a paused lead rejects work commands until a new lead is chosen', async () => {
  const h = await makeHarness();
  h.store.setPrimaryChat(100);
  h.store.addPairedId(100);
  h.store.clearLeadSession({ paused: true });
  for (const text of ['/status', '/sessions', '/new do it', '/digest']) {
    const result = await h.commands.handleMessage({
      chatId: 100, userId: 100, text, isPrivate: true, chatType: 'private',
    });
    assert.match(result.text, /No Telegram lead/);
    assert.match(result.text, /Choose a new lead/);
  }
  assert.equal(h.hostCalls.filter((call) => call[0] === 'send' || call[0] === 'stop' || call[0] === 'start').length, 0);
  const help = await h.commands.handleMessage({
    chatId: 100, userId: 100, text: '/help', isPrivate: true, chatType: 'private',
  });
  assert.match(help.text, /Telegram Desk/);
});
