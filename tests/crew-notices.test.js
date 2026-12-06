'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');
const { createCrewNotices, formatCrewWakePrompt, PROMPT_MAX } = require('../service/lib/crew-notices');
const { removeDir } = require('./helpers/remove-dir');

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
  review: { enabled: true, status: 'accepted', verdict: 'accept', round: 1 },
  report: {
    outcome: 'done',
    summary: 'The voice card ships.',
    workers: [
      { id: 'wrk_a', name: 'Ada' },
      { id: 'wrk_b', name: 'Bea' },
    ],
  },
  ...overrides,
});

const setup = async ({ tasks = [], leadId = 'ses_lead', enabled = true } = {}) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-crew-wake-'));
  let now = 1_000_000;
  const clock = () => now;
  const store = new Store({ dir, clock, logger: silent });
  await store.load();
  if (!enabled) store.setCrewNoticesEnabled(false);
  let lead = leadId;
  if (lead) store.setLeadSession({ sessionId: lead, title: 'Lead' });
  await store.flush();

  const sends = [];
  const host = {
    sessions: {
      async send(sessionId, prompt) {
        sends.push({ sessionId, prompt });
        return { sent: true };
      },
    },
  };
  let list = tasks.slice();
  let failure = null;
  const cc = {
    async crewTasks() {
      if (failure) throw failure;
      return { tasks: list };
    },
  };
  const notices = createCrewNotices({
    store,
    cc,
    host,
    logger: silent,
    clock,
    getLeadSessionId: () => lead,
    maxPerPoll: 10,
  });
  return {
    dir,
    store,
    notices,
    sends,
    host,
    setTasks: (next) => { list = next; },
    setFailure: (error) => { failure = error; },
    setLead: (id) => { lead = id; },
    advance: (ms) => { now += ms; },
    now: () => now,
  };
};

const cleanup = async (h) => {
  h.notices.stop();
  await removeDir(h.dir, { store: h.store });
};

test('the first poll seeds the watermark and wakes nobody for old tasks', async () => {
  const h = await setup({ tasks: [makeTask()] });
  try {
    const result = await h.notices.poll();
    assert.equal(result.seeded, 1);
    assert.equal(h.store.state.crewNotices.initialized, true);
    assert.equal(h.store.state.crewNotices.cursor, 1_030_001);
    assert.equal(h.sends.length, 0, 'history does not wake the lead');
    assert.equal((await h.notices.poll()).woke, 0);
  } finally {
    await cleanup(h);
  }
});

test('one finished task sends one prompt to the lead with all required facts', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(120_000);
    const finishedAt = h.now() - 30_000;
    h.setTasks([makeTask({ finishedAt, startedAt: finishedAt - 90_000 })]);

    const result = await h.notices.poll();
    assert.equal(result.woke, 1);
    assert.equal(result.tasks, 1);
    assert.equal(h.sends.length, 1);
    assert.equal(h.sends[0].sessionId, 'ses_lead');
    const prompt = h.sends[0].prompt;
    assert.match(prompt, /Crew task completions/);
    assert.match(prompt, /Ship the card/);
    assert.match(prompt, /id: ctask_1/);
    assert.match(prompt, /Workers: Ada, Bea/);
    assert.match(prompt, /Outcome: done · 2m/);
    assert.match(prompt, /The voice card ships/);
    assert.match(prompt, /Tell the user in your own words/);
    assert.match(prompt, /crew report <taskId>/);
    assert.match(prompt, /proof photos only if they are useful/);
    assert.equal(h.store.state.crewNotices.wakes, 1);
    assert.equal(h.store.crewNoticesStatus().handled, 1);

    assert.equal((await h.notices.poll()).woke, 0, 'a second poll does not wake again');
    assert.equal(h.sends.length, 1);
  } finally {
    await cleanup(h);
  }
});

test('a batch of tasks produces exactly one wake prompt listing every task', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(120_000);
    h.setTasks([
      makeTask({ id: 'ctask_one', finishedAt: h.now() - 20_000, startedAt: h.now() - 80_000 }),
      makeTask({
        id: 'ctask_two',
        title: 'Second card',
        workers: [{ id: 'wrk_c', name: 'Cy' }],
        finishedAt: h.now() - 10_000,
        startedAt: h.now() - 70_000,
      }),
    ]);
    const result = await h.notices.poll();
    assert.equal(result.woke, 1);
    assert.equal(result.tasks, 2);
    assert.equal(h.sends.length, 1, 'one batched prompt per poll');
    const prompt = h.sends[0].prompt;
    assert.match(prompt, /1\. Ship the card/);
    assert.match(prompt, /2\. Second card/);
    assert.match(prompt, /id: ctask_one/);
    assert.match(prompt, /id: ctask_two/);
    assert.match(prompt, /Workers: Cy/);
  } finally {
    await cleanup(h);
  }
});

test('a restart keeps the watermark and does not wake again', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-crew-wake-restart-'));
  let now = 1_000_000;
  const clock = () => now;
  const tasks = [];
  const cc = { async crewTasks() { return { tasks }; } };
  const host = { sessions: { async send() { return { sent: true }; } } };
  const firstStore = new Store({ dir: dataDir, clock, logger: silent });
  await firstStore.load();
  firstStore.setLeadSession({ sessionId: 'ses_lead', title: 'Lead' });
  const first = createCrewNotices({ store: firstStore, cc, host, logger: silent, clock, getLeadSessionId: () => 'ses_lead' });
  const sends = [];
  const secondHost = { sessions: { async send(sessionId, prompt) { sends.push(prompt); return { sent: true }; } } };
  try {
    await first.poll();
    now += 120_000;
    tasks.push(makeTask({ finishedAt: now - 10_000, startedAt: now - 70_000 }));
    assert.equal((await first.poll()).woke, 1);

    const restarted = new Store({ dir: dataDir, clock, logger: silent });
    await restarted.load();
    const second = createCrewNotices({ store: restarted, cc, host: secondHost, logger: silent, clock, getLeadSessionId: () => 'ses_lead' });
    const result = await second.poll();
    assert.equal(result.woke, 0);
    assert.equal(sends.length, 0, 'the restart does not wake the lead twice');
  } finally {
    await removeDir(dataDir);
  }
});

test('a task finished after the previous check is caught up once', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(10 * 60_000);
    h.setTasks([makeTask({ id: 'ctask_late', finishedAt: h.now() - 5 * 60_000, startedAt: h.now() - 9 * 60_000 })]);
    assert.equal((await h.notices.poll()).woke, 1);
    assert.equal(h.sends.length, 1);
    assert.match(h.sends[0].prompt, /Ship the card/);
    assert.equal((await h.notices.poll()).woke, 0);
  } finally {
    await cleanup(h);
  }
});

test('an escalated failed task wakes the lead with the QA findings', async () => {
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
      review: { status: 'escalated', verdict: 'reject', round: 2, findings: 'The suite is red.' },
      finishedAt: h.now() - 10_000,
      startedAt: h.now() - 40_000,
      report: { outcome: 'failed', summary: 'The suite is red.', workers: [{ id: 'wrk_a', name: 'Ada' }] },
    })]);
    assert.equal((await h.notices.poll()).woke, 1);
    const prompt = h.sends[0].prompt;
    assert.match(prompt, /Break the build/);
    assert.match(prompt, /Outcome: failed/);
    assert.match(prompt, /Workers: Ada/);
    assert.match(prompt, /The suite is red/);
    assert.match(prompt, /Review: escalated/);
  } finally {
    await cleanup(h);
  }
});

test('the toggle off suppresses wakes and re-enabling does not replay the past', async () => {
  const h = await setup({ enabled: false });
  try {
    h.advance(120_000);
    h.setTasks([makeTask({ finishedAt: h.now() - 30_000 })]);
    assert.deepEqual(await h.notices.poll(), { ok: true, skipped: 'disabled' });
    assert.equal(h.sends.length, 0);

    h.store.setCrewNoticesEnabled(true);
    assert.equal((await h.notices.poll()).seeded, 1);
    assert.equal(h.sends.length, 0);

    h.advance(120_000);
    h.setTasks([makeTask({ id: 'ctask_new', finishedAt: h.now() - 20_000, startedAt: h.now() - 80_000 })]);
    assert.equal((await h.notices.poll()).woke, 1);
    assert.equal(h.sends.length, 1);
  } finally {
    await cleanup(h);
  }
});

test('without a lead nothing is sent and binding one later does not replay the backlog', async () => {
  const h = await setup({ leadId: null });
  try {
    await h.notices.poll();
    h.advance(60_000);
    h.setTasks([makeTask({ id: 'ctask_waiting', finishedAt: h.now() - 10_000 })]);
    const pending = await h.notices.poll();
    assert.equal(pending.woke, 0);
    assert.equal(pending.skipped, 'no-lead');
    assert.equal(h.sends.length, 0);
    assert.equal(h.store.crewNoticesStatus().handled, 1, 'the batch is consumed');

    h.setLead('ses_lead');
    assert.equal((await h.notices.poll()).woke, 0, 'no backlog after binding');
    assert.equal(h.sends.length, 0);

    h.advance(60_000);
    h.setTasks([makeTask({ id: 'ctask_newer', finishedAt: h.now() - 10_000, startedAt: h.now() - 70_000 })]);
    assert.equal((await h.notices.poll()).woke, 1);
    assert.equal(h.sends.length, 1);
  } finally {
    await cleanup(h);
  }
});

test('Chamber Control being unavailable is silent and retried', async () => {
  const h = await setup();
  try {
    h.setFailure(Object.assign(new Error('Chamber Control did not answer.'), { code: 'CC_UNAVAILABLE' }));
    const first = await h.notices.poll();
    assert.equal(first.ok, false);
    assert.match(h.store.state.crewNotices.lastError, /did not answer/);
    assert.equal(h.sends.length, 0);
    assert.equal(h.store.state.crewNotices.initialized, false);

    h.setFailure(null);
    await h.notices.poll();
    assert.equal(h.store.state.crewNotices.initialized, true);
    h.advance(60_000);
    h.setTasks([makeTask({ finishedAt: h.now() - 10_000 })]);
    assert.equal((await h.notices.poll()).woke, 1);
    assert.equal(h.sends.length, 1);
  } finally {
    await cleanup(h);
  }
});

test('a failed lead send is retried on the next poll and only then marked', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(60_000);
    h.setTasks([makeTask({ finishedAt: h.now() - 10_000 })]);
    h.host.sessions.send = async () => {
      throw Object.assign(new Error('lead session is busy'), { code: 'REQUEST_FAILED' });
    };
    const failed = await h.notices.poll();
    assert.equal(failed.ok, false);
    assert.equal(h.sends.length, 0);
    assert.equal(h.store.crewNoticesStatus().handled, 0, 'not marked when the wake failed');
    assert.match(h.store.state.crewNotices.lastError, /lead session is busy/);

    h.host.sessions.send = async (sessionId, prompt) => {
      h.sends.push({ sessionId, prompt });
      return { sent: true };
    };
    assert.equal((await h.notices.poll()).woke, 1);
    assert.equal(h.sends.length, 1);
  } finally {
    await cleanup(h);
  }
});

test('a done task with notify wakes without QA and is marked notify-only in the prompt', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(120_000);
    h.setTasks([makeTask({
      id: 'ctask_notify',
      title: 'Notify-only completion',
      notify: true,
      review: { enabled: false, status: 'disabled' },
      finishedAt: h.now() - 10_000,
      startedAt: h.now() - 70_000,
    })]);
    const result = await h.notices.poll();
    assert.equal(result.woke, 1);
    assert.equal(result.tasks, 1);
    assert.equal(h.sends.length, 1);
    assert.match(h.sends[0].prompt, /id: ctask_notify/);
    assert.match(h.sends[0].prompt, /Review: none \(notify\)/);
    assert.doesNotMatch(h.sends[0].prompt, /Review: disabled/);
    assert.equal((await h.notices.poll()).woke, 0, 'the notify task is marked after the wake');
  } finally {
    await cleanup(h);
  }
});

test('a done task without notify and without QA still does not wake', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(120_000);
    h.setTasks([makeTask({
      id: 'ctask_no_notify',
      title: 'Ordinary no-review completion',
      review: { enabled: false, status: 'disabled' },
      finishedAt: h.now() - 10_000,
      startedAt: h.now() - 70_000,
    })]);
    assert.equal((await h.notices.poll()).woke, 0);
    assert.equal(h.sends.length, 0);
  } finally {
    await cleanup(h);
  }
});

test('a rejected review with notify is not a done wake', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(120_000);
    h.setTasks([makeTask({
      id: 'ctask_notify_rejected',
      title: 'Rejected with notify',
      notify: true,
      review: { enabled: true, status: 'rejected', verdict: 'reject', round: 1 },
      finishedAt: h.now() - 10_000,
      startedAt: h.now() - 70_000,
    })]);
    assert.equal((await h.notices.poll()).woke, 0);
    assert.equal(h.sends.length, 0);
  } finally {
    await cleanup(h);
  }
});

test('notify and accepted completions share one batch and the watermark', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(120_000);
    h.setTasks([
      makeTask({
        id: 'ctask_batch_accept',
        title: 'Accepted completion',
        finishedAt: h.now() - 20_000,
        startedAt: h.now() - 80_000,
      }),
      makeTask({
        id: 'ctask_batch_notify',
        title: 'Notify completion',
        notify: true,
        review: { enabled: false, status: 'disabled' },
        finishedAt: h.now() - 10_000,
        startedAt: h.now() - 70_000,
      }),
    ]);
    const result = await h.notices.poll();
    assert.equal(result.woke, 1);
    assert.equal(result.tasks, 2);
    assert.equal(h.sends.length, 1, 'one batched prompt');
    assert.match(h.sends[0].prompt, /id: ctask_batch_accept/);
    assert.match(h.sends[0].prompt, /id: ctask_batch_notify/);
    assert.match(h.sends[0].prompt, /Review: accepted/);
    assert.match(h.sends[0].prompt, /Review: none \(notify\)/);
    assert.equal((await h.notices.poll()).woke, 0, 'the batch is not replayed');
  } finally {
    await cleanup(h);
  }
});

test('the prompt stays bounded and clips a long summary', () => {
  const prompt = formatCrewWakePrompt([makeTask({
    report: { outcome: 'done', summary: 'x'.repeat(2000) },
  })], { now: 1_000_000 });
  assert.ok(prompt.length <= PROMPT_MAX);
  assert.match(prompt, /…/);
  assert.equal(prompt.includes('x'.repeat(600)), false);
  assert.match(prompt, /Workers: Ada, Bea/);
});

test('only an accepted done or escalated failed task wakes the lead', async () => {
  const h = await setup();
  try {
    await h.notices.poll();
    h.advance(120_000);
    const accepted = makeTask({
      id: 'ctask_accepted',
      review: { status: 'accepted', verdict: 'accept', round: 1 },
      workers: [{ id: 'wrk_a', name: 'Ada' }, { id: 'wrk_q', name: 'Quinn' }],
      finishedAt: h.now() - 30_000,
      startedAt: h.now() - 90_000,
    });
    const reviewTask = makeTask({
      id: 'ctask_review',
      reviewOf: 'ctask_accepted',
      workerName: 'Quinn',
      workers: [{ id: 'wrk_q', name: 'Quinn' }],
      finishedAt: h.now() - 20_000,
      startedAt: h.now() - 60_000,
    });
    const escalated = makeTask({
      id: 'ctask_escalated',
      title: 'Never passed QA',
      status: 'failed',
      outcome: null,
      error: 'QA rejected after the final round: still broken',
      review: { status: 'escalated', verdict: 'reject', round: 2, findings: 'still broken' },
      workers: [{ id: 'wrk_a', name: 'Ada' }, { id: 'wrk_q', name: 'Quinn' }],
      finishedAt: h.now() - 10_000,
      startedAt: h.now() - 70_000,
    });
    const failedPending = makeTask({
      id: 'ctask_failed_pending',
      title: 'Raw executor failure',
      status: 'failed',
      outcome: null,
      error: 'turn failed before review',
      review: { status: 'pending' },
      finishedAt: h.now() - 9_000,
      startedAt: h.now() - 50_000,
    });
    const noReview = makeTask({
      id: 'ctask_no_review',
      title: 'No review completion',
      review: { enabled: false, status: 'disabled' },
      finishedAt: h.now() - 8_000,
      startedAt: h.now() - 40_000,
    });
    const skipped = makeTask({
      id: 'ctask_skipped',
      title: 'Skipped review completion',
      review: { enabled: false, status: 'skipped', reason: 'no QA reviewer registered' },
      finishedAt: h.now() - 7_000,
      startedAt: h.now() - 30_000,
    });
    const legacy = makeTask({
      id: 'ctask_legacy',
      title: 'Legacy done without review',
      review: undefined,
      finishedAt: h.now() - 6_000,
      startedAt: h.now() - 20_000,
    });
    const legacyFailed = makeTask({
      id: 'ctask_legacy_failed',
      title: 'Legacy failed without review',
      status: 'failed',
      outcome: null,
      error: 'old failure',
      review: undefined,
      finishedAt: h.now() - 5_000,
      startedAt: h.now() - 15_000,
    });
    h.setTasks([accepted, reviewTask, escalated, failedPending, noReview, skipped, legacy, legacyFailed]);

    const result = await h.notices.poll();
    assert.equal(result.woke, 1);
    assert.equal(result.tasks, 2, 'only the accepted original and the escalated failure are lead-facing');
    assert.equal(h.sends.length, 1);
    const prompt = h.sends[0].prompt;
    assert.match(prompt, /id: ctask_accepted/);
    assert.match(prompt, /id: ctask_escalated/);
    for (const excluded of ['ctask_review', 'ctask_failed_pending', 'ctask_no_review', 'ctask_skipped', 'ctask_legacy', 'ctask_legacy_failed']) {
      assert.doesNotMatch(prompt, new RegExp(`id: ${excluded}`), `${excluded} must not wake the lead`);
    }
    assert.match(prompt, /Review: accepted/);
    assert.match(prompt, /Review: escalated · reject/);
    assert.match(prompt, /Outcome: failed/);
    assert.match(prompt, /still broken/);
    assert.match(prompt, /Workers: Ada, Quinn/);
  } finally {
    await cleanup(h);
  }
});
