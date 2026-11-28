'use strict';

const { safeError } = require('./log');
const { formatCrewTaskNotice } = require('./format');

const DEFAULT_INTERVAL_MS = 45_000;
const MIN_INTERVAL_MS = 5_000;
const MAX_PER_POLL = 10;
// A catch-up after a long outage should not resurrect week-old completions.
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Telegram notices for finished Crew tasks.
 *
 * Chamber Control owns the tasks; this poller reads done/failed tasks through
 * the existing CC client and enqueues one message per task into the normal
 * outbox, so retries, the allowlist and offtake stay in one place. The durable
 * watermark (`crewNotices.cursor` + `notified` ids) is seeded on the first
 * successful poll, which is why enabling the feature never spams the history.
 * A task that finished after the previous poll is caught up once, including
 * after a restart; a task finished while the toggle was off is not replayed.
 */
const createCrewNotices = ({
  store,
  cc,
  outbox,
  logger = null,
  clock = Date.now,
  intervalMs = DEFAULT_INTERVAL_MS,
  getChatId = () => null,
  formatTask = formatCrewTaskNotice,
  maxPerPoll = MAX_PER_POLL,
  maxAgeMs = MAX_AGE_MS,
} = {}) => {
  let timer = null;
  let active = null;

  const enabled = () => (typeof store.crewNoticesEnabled === 'function'
    ? store.crewNoticesEnabled()
    : store.state.crewNotices.enabled !== false);

  const chatId = () => {
    try {
      const value = getChatId();
      return Number.isSafeInteger(value) && value !== 0 ? value : null;
    } catch (error) {
      logger?.debug?.('Could not resolve the Crew notice chat', { code: error?.code });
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
        logger?.debug?.('Crew notices: Chamber Control is unavailable', { code: error?.code });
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
        logger?.info?.('Crew notices seeded', { tasks: eligible.length });
        return { ok: true, seeded: eligible.length };
      }

      const target = chatId();
      const fresh = eligible
        .filter((entry) => entry.finishedAt >= notices.cursor)
        .filter((entry) => !store.crewTaskNotified(entry.task.id))
        .filter((entry) => now - entry.finishedAt <= maxAgeMs)
        .sort((left, right) => left.finishedAt - right.finishedAt)
        .slice(0, Math.max(1, maxPerPoll));

      let sent = 0;
      if (target) {
        for (const entry of fresh) {
          const card = formatTask({ task: entry.task, now });
          outbox.enqueue({
            // The outbox addresses queued items by id; two notices in one poll
            // must not share the undefined id or the first delivery would clear
            // both.
            id: `crew:${entry.task.id}`,
            chatId: target,
            kind: 'crew',
            text: card.text,
            plain: card.plain,
            ...(Array.isArray(card.parts) && card.parts.length ? { parts: card.parts } : {}),
          });
          store.markCrewTaskNotified(entry.task.id, entry.finishedAt, now);
          sent += 1;
        }
        if (sent) await store.flush();
      }

      store.recordCrewNoticesPoll(now, null);
      logger?.debug?.('Crew notices poll', {
        tasks: eligible.length,
        fresh: fresh.length,
        sent,
        chat: target ? 'yes' : 'none',
      });
      return { ok: true, sent, pending: target ? 0 : fresh.length };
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
  DEFAULT_INTERVAL_MS,
  MIN_INTERVAL_MS,
  MAX_PER_POLL,
  MAX_AGE_MS,
};
