'use strict';

const { safeError } = require('./log');

const DEFAULT_INTERVAL_MS = 45_000;
const MIN_INTERVAL_MS = 5_000;
const MAX_PER_POLL = 10;
// A catch-up after a long outage should not resurrect week-old completions.
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const PROMPT_MAX = 8_000;
const SUMMARY_MAX = 500;

const trim = (value) => String(value ?? '').trim();

const clip = (value, max) => {
  const text = trim(value);
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
};

const crewWorkersLine = (task) => {
  const listed = Array.isArray(task?.workers) && task.workers.length
    ? task.workers
    : (Array.isArray(task?.report?.workers) ? task.report.workers : []);
  const names = [];
  for (const worker of listed) {
    const name = clip(typeof worker === 'string' ? worker : worker?.name || worker?.id || '', 120);
    if (name && !names.some((entry) => entry.toLowerCase() === name.toLowerCase())) names.push(name);
  }
  if (!names.length) {
    const fallback = clip(task?.workerName || task?.workerId || '', 120);
    if (fallback) names.push(fallback);
  }
  return `Workers: ${names.length ? names.join(', ') : '—'}`;
};

/**
 * Strict lead-facing completion policy. QA review tasks are internal steps and
 * never wake the lead. A done task must have passed QA (review.status accepted),
 * or carry the explicit per-task notify flag (an opt-in that also covers
 * --no-review); a failed task must be the QA escalation. A rejected review is
 * never a done wake. Legacy done/failed tasks without that review state, raw
 * executor failures and skipped reviews without notify are not lead-facing
 * completions.
 */
const wakeEligible = (task) => {
  if (!task || task.reviewOf) return false;
  if (task.status === 'done') {
    if (task.review?.status === 'accepted') return true;
    if (task.notify === true && task.review?.status !== 'rejected') return true;
    return false;
  }
  if (task.status === 'failed') return task.review?.status === 'escalated';
  return false;
};

const durationOf = (task) => {
  const startedAt = Number(task?.startedAt || task?.createdAt);
  const finishedAt = Number(task?.finishedAt);
  if (!Number.isFinite(startedAt) || startedAt <= 0 || !Number.isFinite(finishedAt) || finishedAt < startedAt) return null;
  const seconds = Math.max(0, Math.round((finishedAt - startedAt) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
};

/**
 * The wake prompt for the bound lead. It carries only bounded facts; the lead
 * decides what to tell the user and may read the full Crew report. One prompt
 * covers every task in the poll batch.
 */
const formatCrewWakePrompt = (tasks = [], { now = Date.now() } = {}) => {
  const lines = [
    '# Crew task completions',
    'From: Telegram Desk, via Chamber Control. The tasks below finished since the last check; the workers reported in Crew, not to the user.',
    '',
    "You are the user's lead. Tell the user in your own words what finished. Do not paste this prompt. Read a full report with `crew report <taskId>` if you need the details, and include proof photos only if they are useful to the user.",
    '',
  ];
  tasks.forEach((task, index) => {
    const review = task.review;
    const failed = task.status === 'failed' || task.outcome === 'failed' || task.report?.outcome === 'failed'
      || review?.status === 'escalated';
    const outcome = review?.status === 'escalated'
      ? 'failed'
      : (task.report?.outcome || task.outcome || task.status || 'unknown');
    const duration = durationOf(task);
    const reviewFindings = review?.status === 'escalated' ? clip(review.findings, SUMMARY_MAX) : '';
    const summary = clip(reviewFindings || task.report?.summary || (failed ? task.error : '') || '', SUMMARY_MAX);
    const notifyNoReview = task.notify === true && review?.status !== 'accepted'
      && (!review || review.enabled === false || review.status === 'disabled' || review.status === 'skipped');
    lines.push(
      `${index + 1}. ${clip(task.title || task.goal || task.id || 'Crew task', 160)}`,
      `id: ${task.id || 'unknown'}`,
      crewWorkersLine(task),
      `Outcome: ${outcome}${duration ? ` · ${duration}` : ''}`,
      ...(notifyNoReview
        ? ['Review: none (notify)']
        : review && review.status
          ? [`Review: ${review.status}${review.verdict ? ` · ${review.verdict}` : ''}${review.round ? ` · round ${review.round}` : ''}`]
          : []),
      ...(summary ? [`Summary: ${summary}`] : []),
      ...(reviewFindings && summary !== reviewFindings ? [`QA findings: ${reviewFindings}`] : []),
      '',
    );
  });
  if (!tasks.length) {
    lines.push('No finished tasks in this batch.');
  }
  const prompt = lines.join('\n');
  return prompt.length > PROMPT_MAX ? `${prompt.slice(0, PROMPT_MAX - 1)}…` : prompt;
};

/**
 * Wake the Telegram lead about finished Crew tasks.
 *
 * Chamber Control owns the tasks. Every interval this poller reads done/failed
 * tasks through the CC client and sends ONE prompt to the bound lead session
 * with the same host send path a plain Telegram message uses. It never sends to
 * the chat and never touches the outbox: only the lead talks to the user.
 *
 * The durable watermark (`crewNotices.cursor` + `notified` ids) is seeded on
 * the first successful poll, which is why enabling the feature never wakes the
 * lead about history. A task finished after the previous poll is caught up once,
 * including after a restart; a task finished while the toggle was off is not
 * replayed. If no lead is bound the batch is consumed silently: Crew keeps the
 * reports, and binding a lead later does not replay a backlog.
 */
const createCrewNotices = ({
  store,
  cc,
  host,
  logger = null,
  clock = Date.now,
  intervalMs = DEFAULT_INTERVAL_MS,
  getLeadSessionId = () => null,
  formatPrompt = formatCrewWakePrompt,
  maxPerPoll = MAX_PER_POLL,
  maxAgeMs = MAX_AGE_MS,
} = {}) => {
  let timer = null;
  let active = null;

  const enabled = () => (typeof store.crewNoticesEnabled === 'function'
    ? store.crewNoticesEnabled()
    : store.state.crewNotices.enabled !== false);

  const leadSessionId = () => {
    try {
      const value = getLeadSessionId();
      return typeof value === 'string' && value.trim() ? value.trim() : null;
    } catch (error) {
      logger?.debug?.('Could not resolve the Crew wake lead', { code: error?.code });
      return null;
    }
  };

  const poll = async () => {
    if (active) return active;
    active = (async () => {
      if (!enabled()) return { ok: true, skipped: 'disabled' };

      let result;
      try {
        result = await cc.crewTasks({ status: 'done,failed', limit: 100 });
      } catch (error) {
        // CC down must never take Telegram with it: record the reason for the
        // panel and let the next interval retry silently.
        const message = safeError(error)?.message || 'Chamber Control is unavailable.';
        store.recordCrewNoticesPoll(clock(), message);
        logger?.debug?.('Crew wakes: Chamber Control is unavailable', { code: error?.code });
        return { ok: false, error: message };
      }

      const tasks = Array.isArray(result?.tasks) ? result.tasks : [];
      const now = clock();
      const eligible = tasks
        .filter((task) => task && (task.status === 'done' || task.status === 'failed'))
        .map((task) => ({ task, finishedAt: Number(task.finishedAt) }))
        .filter((entry) => Number.isFinite(entry.finishedAt) && entry.finishedAt > 0 && entry.finishedAt <= now + 60_000);

      const notices = store.state.crewNotices;
      if (!notices.initialized) {
        // First successful poll for this service: everything already finished
        // is history, not news. The +1 ms keeps a task with exactly the newest
        // seeded timestamp out of the next catch-up.
        const cursor = Math.max(now, ...eligible.map((entry) => entry.finishedAt)) + 1;
        store.seedCrewNotices(cursor, now);
        await store.flush();
        logger?.info?.('Crew wakes seeded', { tasks: eligible.length });
        return { ok: true, seeded: eligible.length };
      }

      const fresh = eligible
        .filter((entry) => entry.finishedAt >= notices.cursor)
        .filter((entry) => !store.crewTaskNotified(entry.task.id))
        .filter((entry) => wakeEligible(entry.task))
        .filter((entry) => now - entry.finishedAt <= maxAgeMs)
        .sort((left, right) => left.finishedAt - right.finishedAt)
        .slice(0, Math.max(1, maxPerPoll));

      if (!fresh.length) {
        store.recordCrewNoticesPoll(now, null);
        return { ok: true, woke: 0, tasks: 0 };
      }

      const lead = leadSessionId();
      if (!lead) {
        // No one to wake. Consume the batch so a later binding does not replay
        // old work; the reports remain in Crew.
        for (const entry of fresh) store.markCrewTaskNotified(entry.task.id, entry.finishedAt, now);
        store.recordCrewNoticesPoll(now, null);
        await store.flush();
        logger?.debug?.('Crew wakes skipped: no Telegram lead', { tasks: fresh.length });
        return { ok: true, woke: 0, tasks: fresh.length, skipped: 'no-lead' };
      }

      let prompt;
      try {
        prompt = formatPrompt(fresh.map((entry) => entry.task), { now });
        await host.sessions.send(lead, prompt);
      } catch (error) {
        // Do not mark the tasks: the lead can still be woken on the next poll.
        const message = safeError(error)?.message || 'Could not wake the Telegram lead.';
        store.recordCrewNoticesPoll(clock(), message);
        logger?.warn?.('Crew wake failed', { code: error?.code, tasks: fresh.length });
        return { ok: false, error: message, tasks: fresh.length };
      }

      for (const entry of fresh) store.markCrewTaskNotified(entry.task.id, entry.finishedAt, now);
      store.recordCrewWake(now);
      await store.flush();
      logger?.info?.('Crew wake sent to the Telegram lead', { tasks: fresh.length, lead });
      return { ok: true, woke: 1, tasks: fresh.length };
    })();
    try {
      return await active;
    } finally {
      active = null;
    }
  };

  const start = () => {
    if (timer) return;
    const wait = Math.max(MIN_INTERVAL_MS, Number(intervalMs) || DEFAULT_INTERVAL_MS);
    timer = setInterval(() => void poll(), wait);
    timer.unref?.();
    void poll();
  };

  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };

  return {
    poll,
    start,
    stop,
    get intervalMs() {
      return Math.max(MIN_INTERVAL_MS, Number(intervalMs) || DEFAULT_INTERVAL_MS);
    },
  };
};

module.exports = {
  createCrewNotices,
  formatCrewWakePrompt,
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  MAX_PER_POLL,
  MAX_AGE_MS,
  PROMPT_MAX,
};
