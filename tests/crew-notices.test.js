'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { createOutbox } = require('../service/lib/outbox');
const { createCrewNotices } = require('../service/lib/crew-notices');
const { formatCrewTaskNotice } = require('../service/lib/format');

const silent = { debug() {}, info() {}, warn() {}, error() {} };

const TASK_START = 970_000;

const makeTask = (overrides = {}) => ({
  id: 'ctask_1',
  title: 'Ship the card',
  status: 'done',
  outcome: 'done',
  workerId: 'wrk_a',
  workerName: 'Ada',
  workers: [
    { id: 'wrk_a', name: 'Ada' },
    { id: 'wrk_b', name: 'Bea' },
  ],
  startedAt: TASK_START,
  finishedAt: TASK_START + 60_000,
  report: {
    outcome: 'done',
    summary: 'The voice card ships.',
    workers: [
      { id: 'wrk_a', name: 'Ada' },
      { id: 'wrk_b', name: 'Bea' },
    ],
    workersLine: 'Workers: Ada, Bea',
  },
  ...overrides,
});

const setup = async ({ tasks = [], chatId = 100, enabled = true, outbox = null } = {}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-crew-notices-'));
  let now = 1_000_000;
  const clock = () => now;
  const store = new Store({ dir, clock, logger: silent });
  await store.load();
  if (!enabled) store.setCrewNoticesEnabled(false);
  if (Number.isSafeInteger(chatId)) store.setPrimaryChat(chatId);
  await store.flush();

  const enqueued = [];
  const capture = outbox ?? { enqueue: (item) => { enqueued.push(item); return item; } };
  let list = tasks.slice();
  let failure = null;
  let currentChat = Number.isSafeInteger(chatId) ? chatId : null;
  const cc = {
    async crewTasks() {
      if (failure) throw failure;
      return { tasks: list };
    },
  };
  const notices = createCrewNotices({
    store,
    cc,
    outbox: capture,
    logger: silent,
    clock,
    getChatId: () => currentChat,
    maxPerPoll: 10,
  });
  return {
    dir,
    store,
    notices,
    enqueued,
    setTasks: (next) => { list = next; },
    setFailure: (error) => { failure = error; },
    setChat: (id) => { currentChat = id; },
    advance: (ms) => { now += ms; },
    now: () => now,
  };
};

const cleanup = async (h) => {
  h.notices.stop();
  await fs.rm(h.dir, { recursive: true, force: true });
};

test('the first poll seeds the watermark and sends nothing for old tasks', async () => {
  const h = await setup({ tasks: [makeTask()] });
  try {
    const result = await h.notices.poll();
    assert.equal(result.seeded, 1);
    assert.equal(h.store.state.crewNotices.initialized, true);
    assert.equal(h.store.state.crewNotices.cursor, 1_030_001, 'the cursor is past every seeded task');
    assert.equal(h.enqueued.length, 0, 'an old task is seeded, not sent');
    assert.equal(h.store.crewTaskNotified('ctask_1'), false);

    assert.equal((await h.notices.poll()).sent, 0);
    assert.equal(h.enqueued.length, 0);
  } finally {
    await cleanup(h);
  }
});

test('one finished task sends exactly one message with title, Workers, outcome, duration and summary', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(120_000);
    const finishedAt = h.now() - 30_000;
    h.setTasks([makeTask({ finishedAt, startedAt: finishedAt - 90_000 })]);

    const result = await h.notices.poll();
    assert.equal(result.sent, 1);
    assert.equal(h.enqueued.length, 1);
    const item = h.enqueued[0];
    assert.equal(item.kind, 'crew');
    assert.equal(item.chatId, 100);
    assert.match(item.text, /Crew task done/);
    assert.match(item.text, /Ship the card/);
    assert.match(item.text, /Workers: Ada, Bea/);
    assert.match(item.text, /Outcome: done · 2m/);
    assert.match(item.text, /The voice card ships/);
    assert.doesNotMatch(item.plain, /Reply to this message/i, 'no continue-session footer');
    assert.equal(h.store.crewTaskNotified('ctask_1'), true);

    assert.equal((await h.notices.poll()).sent, 0, 'a second poll does not repeat it');
    assert.equal(h.enqueued.length, 1);
  } finally {
    await cleanup(h);
  }
});

test('the real outbox sends one Telegram message, and a restart does not send it again', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-crew-notices-outbox-'));
  let now = 1_000_000;
  const clock = () => now;
  const sent = [];
  const telegram = {
    async sendMessage(payload) { sent.push(payload); return { message_id: 500 + sent.length }; },
  };
  const store = new Store({ dir: dataDir, clock, logger: silent });
  await store.load();
  store.setPrimaryChat(100);
  await store.flush();
  let tasks = [];
  const cc = { async crewTasks() { return { tasks }; } };
  const outbox = createOutbox({ store, telegram, logger: silent, clock });
  const notices = createCrewNotices({ store, cc, outbox, logger: silent, clock, getChatId: () => 100 });
  try {
    await notices.poll();
    now += 120_000;
    tasks = [makeTask({ finishedAt: now - 10_000, startedAt: now - 70_000 })];
    await notices.poll();
    await outbox.drain();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].chatId, 100);
    assert.match(sent[0].text, /Workers: Ada, Bea/);

    // Same state file, a new service run: the persisted watermark blocks it.
    const restarted = new Store({ dir: dataDir, clock, logger: silent });
    await restarted.load();
    const outbox2 = createOutbox({ store: restarted, telegram, logger: silent, clock });
    const notices2 = createCrewNotices({ store: restarted, cc, outbox: outbox2, logger: silent, clock, getChatId: () => 100 });
    const result = await notices2.poll();
    await outbox2.drain();
    assert.equal(result.sent, 0);
    assert.equal(sent.length, 1, 'a restart does not duplicate the notice');
  } finally {
    notices.stop();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test('two tasks finishing in one poll send two messages with unique outbox ids', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(60_000);
    h.setTasks([
      makeTask({ id: 'ctask_one', finishedAt: h.now() - 20_000, startedAt: h.now() - 80_000 }),
      makeTask({ id: 'ctask_two', title: 'Second card', finishedAt: h.now() - 10_000, startedAt: h.now() - 70_000 }),
    ]);
    assert.equal((await h.notices.poll()).sent, 2);
    assert.equal(h.enqueued.length, 2);
    assert.equal(new Set(h.enqueued.map((item) => item.id)).size, 2, 'each queued notice has its own id');
  } finally {
    await cleanup(h);
  }
});

test('a task finished while the service was down is caught up once', async () => {  const h = await setup();
  try {
    await h.notices.poll();
    // Simulate downtime: the cursor is persisted, a task finishes later.
    h.advance(10 * 60_000);
    h.setTasks([makeTask({ id: 'ctask_late', finishedAt: h.now() - 5 * 60_000, startedAt: h.now() - 9 * 60_000 })]);
    assert.equal((await h.notices.poll()).sent, 1);
    assert.equal(h.enqueued.length, 1);
    assert.match(h.enqueued[0].text, /Ship the card/);
    assert.equal((await h.notices.poll()).sent, 0);
  } finally {
    await cleanup(h);
  }
});

test('a failed task sends a failed card with the error and workers', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(60_000);
    h.setTasks([makeTask({
      id: 'ctask_failed',
      title: 'Break the build',
      status: 'failed',
      outcome: null,
      error: 'npm test exit 1',
      finishedAt: h.now() - 10_000,
      startedAt: h.now() - 40_000,
      report: {
        outcome: 'failed',
        summary: 'The suite is red.',
        workers: [{ id: 'wrk_a', name: 'Ada' }],
      },
    })]);
    const result = await h.notices.poll();
    assert.equal(result.sent, 1);
    const item = h.enqueued[0];
    assert.match(item.text, /Crew task failed/);
    assert.match(item.text, /Break the build/);
    assert.match(item.text, /Workers: Ada/);
    assert.match(item.text, /Outcome: failed/);
    assert.match(item.text, /The suite is red/);
  } finally {
    await cleanup(h);
  }
});

test('the toggle off suppresses notices and re-enabling does not replay the past', async () => {
  const h = await setup({ enabled: false });
  try {
    h.advance(120_000);
    h.setTasks([makeTask({ finishedAt: h.now() - 30_000 })]);
    assert.deepEqual(await h.notices.poll(), { ok: true, skipped: 'disabled' });
    assert.equal(h.enqueued.length, 0);

    h.store.setCrewNoticesEnabled(true);
    const seeded = await h.notices.poll();
    assert.equal(seeded.seeded, 1, 're-enabling seeds instead of replaying');
    assert.equal(h.enqueued.length, 0);

    h.advance(120_000);
    h.setTasks([makeTask({ id: 'ctask_new', finishedAt: h.now() - 20_000, startedAt: h.now() - 80_000 })]);
    assert.equal((await h.notices.poll()).sent, 1);
    assert.equal(h.enqueued.length, 1);
  } finally {
    await cleanup(h);
  }
});

test('Chamber Control being unavailable is silent and retried', async () => {
  const h = await setup();
  try {
    const failure = Object.assign(new Error('Chamber Control did not answer.'), { code: 'CC_UNAVAILABLE' });
    h.setFailure(failure);
    const first = await h.notices.poll();
    assert.equal(first.ok, false);
    assert.match(h.store.state.crewNotices.lastError, /did not answer/);
    assert.equal(h.store.state.crewNotices.initialized, false, 'a failed first poll does not seed');

    h.setFailure(null);
    await h.notices.poll();
    assert.equal(h.store.state.crewNotices.initialized, true);
    h.advance(60_000);
    h.setTasks([makeTask({ finishedAt: h.now() - 10_000 })]);
    assert.equal((await h.notices.poll()).sent, 1);
    assert.equal(h.enqueued.length, 1);
  } finally {
    await cleanup(h);
  }
});

test('with no bound chat the notice waits and is sent after a chat is paired', async () => {
  const h = await setup({ chatId: null });
  try {
    await h.notices.poll();
    assert.equal(h.store.state.pairedIds.length, 0);
    h.advance(60_000);
    h.setTasks([makeTask({ id: 'ctask_waiting', finishedAt: h.now() - 10_000 })]);
    const pending = await h.notices.poll();
    assert.equal(pending.sent, 0);
    assert.equal(pending.pending, 1);
    assert.equal(h.enqueued.length, 0);

    h.setChat(100);
    assert.equal((await h.notices.poll()).sent, 1);
    assert.equal(h.enqueued.length, 1);
  } finally {
    await cleanup(h);
  }
});

test('the notice summary is bounded and a task without workers falls back to the assignee', async () => {
  const long = 'ж'.repeat(1200);
  const card = formatCrewTaskNotice({
    task: makeTask({
      workers: undefined,
      workerName: 'Ada',
      report: { outcome: 'done', summary: long },
    }),
    now: 1_060_000,
  });
  assert.match(card.plain, /Workers: Ada/);
  assert.match(card.plain, /Outcome: done/);
  assert.equal(card.plain.includes('ж'.repeat(600)), false, 'the summary is clipped');
  assert.match(card.plain, /…/);
  assert.doesNotMatch(card.plain, /Reply to this message/i);
  assert.doesNotMatch(card.text, /continue the session/i);
});
