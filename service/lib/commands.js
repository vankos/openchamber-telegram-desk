'use strict';

const {
  effectiveIds,
  isIdAllowed,
  isPrivateChat,
} = require('./allowlist');
const {
  formatStatus,
  formatSessions,
  formatDigest,
  formatHelp,
  formatStartHelp,
  formatPaired,
  formatAlreadyPaired,
  formatPairInvalid,
  formatSendSuccess,
  formatNewSession,
  formatLeadNewBlocked,
  formatLeadPaused,
  formatNoTarget,
  formatRemovedCommand,
  formatVoiceNoLead,
  formatVoiceEmpty,
  formatVoiceUnavailable,
  formatVoiceSent,
  formatPhotoNoLead,
  formatPhotoError,
  formatPhotoSent,
  formatInvalidCommand,
  formatError,
  clip,
} = require('./format');
const { normalizePairCode } = require('./ids');
const { safeError } = require('./log');
const { voiceFailureCause } = require('./voice');

const mapLimit = async (items, limit, fn) => {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
};

const parseCommand = (text) => {
  const value = String(text ?? '').trim();
  if (!value.startsWith('/')) return null;
  const [raw, ...rest] = value.split(/\s+/);
  const command = raw.toLowerCase().replace(/@[a-z0-9_]+$/i, '');
  return { command, args: rest, rest: value.slice(raw.length).trim() };
};

/**
 * A compact quoted-reply prefix. The quoted text is kept on one line and
 * capped at 200 characters; a media-only target falls back to its message id.
 */
const formatReplyContext = (replyQuote) => {
  const text = typeof replyQuote?.text === 'string'
    ? replyQuote.text.replace(/\s+/g, ' ').trim()
    : '';
  if (text) return `↪ В ответ на: ${clip(text, 200)}`;
  const messageId = Number(replyQuote?.messageId);
  return `↪ В ответ на сообщение #${Number.isSafeInteger(messageId) ? messageId : '?'}`;
};

const withReplyContext = (text, replyQuote) => {
  if (!replyQuote) return text;
  return `${formatReplyContext(replyQuote)}\n\n${String(text ?? '').trim()}`;
};

const START_ERRORS = {
  NO_DIRECTORY: 'Open a project in OpenChamber first, then try /new again.',
  NO_MODEL: 'No model is selected for new sessions. Pick one in OpenChamber settings, then try again.',
  NOT_GRANTED: 'Session control is not granted to Telegram Desk. Approve it in OpenChamber.',
  TOO_MANY_PROMPTS: 'OpenChamber limits a service to 60 prompts an hour. Try again later.',
  HOST_UNAVAILABLE: 'OpenChamber did not answer. Try again.',
};

const startErrorMessage = (error) => START_ERRORS[error?.code]
  ?? safeError(error).message
  ?? 'Could not start a session.';

const createCommands = ({
  store,
  host,
  opencode,
  sessionEvents,
  answerEngine,
  menu = null,
  transcribeVoice = null,
  sendPhotos = null,
  cc = null,
  logger,
  getSettings = () => ({}),
  clock = Date.now,
}) => {
  const chatWindows = new Map();
  const withinChatRate = (chatId, limit = 20, windowMs = 60_000) => {
    const now = clock();
    const key = String(chatId);
    const attempts = (chatWindows.get(key) ?? []).filter((at) => at > now - windowMs);
    if (attempts.length >= limit) {
      chatWindows.set(key, attempts);
      return false;
    }
    attempts.push(now);
    chatWindows.set(key, attempts);
    return true;
  };

  const currentAllowlist = () => {
    const settings = getSettings() ?? {};
    const pairedIds = store.state.pairedIds;
    const settingsIds = settings.settingsAllowlist ?? [];
    return {
      settingsIds,
      pairedIds,
      effective: effectiveIds(settingsIds, pairedIds),
    };
  };

  const isAllowed = ({ userId, chatId }) => isIdAllowed(currentAllowlist().effective, { userId, chatId });

  const mergeSessions = async () => {
    const map = new Map();
    if (opencode?.available) {
      try {
        for (const session of await opencode.listSessions()) map.set(session.id, session);
      } catch (error) {
        logger?.debug('Could not list OpenCode sessions', { code: error?.code, status: error?.status });
      }
    }
    for (const session of Object.values(store.state.sessionRegistry)) {
      if (!session?.sessionId || map.has(session.sessionId)) continue;
      map.set(session.sessionId, {
        id: session.sessionId,
        title: session.title ?? null,
        parentId: session.parentId ?? null,
        directory: session.directory ?? null,
        updatedAt: session.updatedAt ?? 0,
      });
    }
    return [...map.values()];
  };

  const listSessions = async ({ includeSubagents = false, withStatus = true, limit = 20 } = {}) => {
    const all = await mergeSessions();
    const filtered = all
      .filter((session) => includeSubagents || session.parentId == null)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, limit);
    if (!withStatus) return filtered;

    const pending = sessionEvents.pendingCounts();
    let active = null;
    if (opencode?.available && typeof opencode.listActiveSessionIds === 'function') {
      try {
        active = await opencode.listActiveSessionIds();
      } catch {
        active = null;
      }
    }
    const needHostStatus = active === null && host?.available;
    const statuses = await mapLimit(filtered, 5, async (session, index) => {
      if ((pending.bySession.get(session.id) ?? 0) > 0) return 'waiting';
      const registry = store.state.sessionRegistry[session.id];
      if (registry?.status === 'failed') return 'failed';
      if (active?.has(session.id)) return 'busy';
      if (needHostStatus && index < 8) {
        try {
          const result = await host.sessions.status(session.id);
          if (result?.status === 'waiting' || result?.status === 'busy' || result?.status === 'idle') return result.status;
        } catch {
          // fall back to the registry
        }
      }
      return registry?.status ?? 'idle';
    });
    return filtered.map((session, index) => ({
      ...session,
      status: statuses[index],
      pendingCount: pending.bySession.get(session.id) ?? 0,
    }));
  };

  const leadSession = () => store.leadSession();

  const leadEntry = async (knownSessions = null) => {
    const lead = leadSession();
    if (!lead.sessionId) return null;
    const sessions = knownSessions ?? await listSessions({ withStatus: true, limit: 100 });
    const found = sessions.find((session) => session.id === lead.sessionId);
    if (found) return found;
    const registry = store.state.sessionRegistry[lead.sessionId] ?? {};
    const pending = sessionEvents.pendingCounts(lead.sessionId).bySession.get(lead.sessionId) ?? 0;
    return {
      id: lead.sessionId,
      title: lead.title ?? registry.title ?? lead.sessionId,
      parentId: registry.parentId ?? null,
      directory: registry.directory ?? null,
      updatedAt: registry.updatedAt ?? 0,
      status: pending > 0 ? 'waiting' : (registry.status ?? 'idle'),
      pendingCount: pending,
    };
  };

  // Crew is optional: without it the work view still shows OpenChamber sessions.
  // `/workers` carries each worker's active task and last report; `/crew/tasks`
  // adds the titles of queued tasks. A failing tasks call keeps the workers.
  const crewSnapshot = async () => {
    if (!cc || typeof cc.workers !== 'function') return null;
    let data;
    try {
      data = await cc.workers();
    } catch (error) {
      logger?.debug('Could not read Crew workers', { code: error?.code, status: error?.status });
      return null;
    }
    const workers = Array.isArray(data?.workers) ? data.workers : [];
    let tasks = [];
    if (typeof cc.crewTasks === 'function') {
      try {
        const result = await cc.crewTasks({ status: 'running,queued', limit: 100 });
        tasks = Array.isArray(result?.tasks) ? result.tasks : [];
      } catch (error) {
        logger?.debug('Could not read Crew tasks', { code: error?.code, status: error?.status });
      }
    }
    return { workers, tasks, summary: data?.summary ?? null };
  };

  const workRank = { waiting: 0, busy: 1 };
  const isWorkSession = (session) => session?.status === 'busy' || session?.status === 'waiting';
  const sortWorkSessions = (a, b) => (workRank[a.status] ?? 9) - (workRank[b.status] ?? 9)
    || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);
  const otherWorkSessions = ({ lead, sessions }) => (sessions ?? [])
    .filter((session) => isWorkSession(session) && session.id !== lead?.id)
    .sort(sortWorkSessions);

  const workSnapshot = async () => {
    const [sessions, crew] = await Promise.all([
      listSessions({ withStatus: true, limit: 100 }),
      crewSnapshot(),
    ]);
    return {
      lead: await leadEntry(sessions),
      sessions,
      crew,
    };
  };

  const reply = (formatted) => ({ text: formatted.text, plain: formatted.plain });

  const deliver = async (sessionId, text, reason = 'Closed because a message arrived from Telegram.') => {
    await host.sessions.send(sessionId, text);
    store.watchSession(sessionId);
    await sessionEvents.closeFormsForSession(sessionId, reason);
  };

  const sendToSession = async (session, text) => {
    await deliver(session.id, text);
    return reply(formatSendSuccess(session.title ?? session.id));
  };

  const sendWithLead = async (lead, text) => {
    try {
      return await sendToSession({ id: lead.sessionId, title: lead.title }, text);
    } catch (error) {
      logger?.warn('sessions.send failed', { code: error?.code, status: error?.status });
      return reply(formatError(safeError(error).message ?? 'Could not send to OpenChamber.'));
    }
  };

  const handlePairing = ({ chatId, userId, isPrivate, code, botUsername }) => {
    if (!isPrivate) return null;
    if (!store.pairAttempt(chatId, 8, 10 * 60 * 1000)) return null;
    if (isAllowed({ userId, chatId })) return reply(formatAlreadyPaired({ botUsername }));
    if (!code) return reply(formatStartHelp({ configured: Boolean(getSettings()?.tokenPresent), botUsername }));
    const normalized = normalizePairCode(code);
    if (!store.consumePairCode(normalized)) return reply(formatPairInvalid());
    store.addPairedId(chatId);
    if (Number.isSafeInteger(userId) && userId !== chatId) store.addPairedId(userId);
    if (store.state.primaryChatId === null) store.setPrimaryChat(chatId);
    logger?.info('Telegram chat paired', { chatId, userId });
    return reply(formatPaired({ chatId, botUsername }));
  };

  const handleReply = async ({ chatId, userId, replyToMessageId, text, replyQuote = null }) => {
    const route = store.messageRoute(chatId, replyToMessageId);
    if (!route) return reply(formatNoTarget());
    const lead = leadSession();
    if (lead.sessionId) {
      if (route.formKey) {
        const form = store.state.forms[route.formKey];
        if (!form || form.sessionId !== lead.sessionId) {
          if (form && !form.closed) {
            await sessionEvents.closeForm(form, 'This question belongs to a session that is not the Telegram lead.');
          }
          return reply(formatError('That question belongs to a session that is not the Telegram lead. Send the text to the lead instead.'));
        }
        if (!form.closed) {
          const outcome = await answerEngine.answerWithText(form, text);
          if (outcome.ok) {
            return reply({
              text: outcome.updated
                ? '✅ Saved. Finish the remaining fields or press Submit.'
                : '✅ Answer sent to OpenChamber.',
              plain: outcome.updated
                ? 'Saved. Finish the remaining fields or press Submit.'
                : 'Answer sent to OpenChamber.',
            });
          }
          return reply(formatError(outcome.error));
        }
      }
      try {
        return await sendToSession(
          { id: lead.sessionId, title: lead.title },
          withReplyContext(text, replyQuote),
        );
      } catch (error) {
        logger?.warn('Could not send a reply to the lead', { code: error?.code, status: error?.status });
        return reply(formatError(safeError(error).message ?? 'Could not reach OpenChamber.'));
      }
    }
    if (route.formKey) {
      const form = store.state.forms[route.formKey];
      if (form && !form.closed) {
        const outcome = await answerEngine.answerWithText(form, text);
        if (outcome.ok) {
          return reply({
            text: outcome.updated
              ? '✅ Saved. Finish the remaining fields or press Submit.'
              : '✅ Answer sent to OpenChamber.',
            plain: outcome.updated
              ? 'Saved. Finish the remaining fields or press Submit.'
              : 'Answer sent to OpenChamber.',
          });
        }
        return reply(formatError(outcome.error));
      }
    }
    if (!route.sessionId) return reply(formatNoTarget());
    const session = { id: route.sessionId, title: route.sessionTitle };
    try {
      return await sendToSession(session, withReplyContext(text, replyQuote));
    } catch (error) {
      logger?.warn('Could not send a reply to a session', { code: error?.code, status: error?.status });
      return reply(formatError(safeError(error).message ?? 'Could not reach OpenChamber.'));
    }
  };

  const handleVoice = async ({ chatId, userId, voice }) => {
    if (!isAllowed({ userId, chatId })) return null;
    if (!withinChatRate(chatId)) return null;
    const lead = leadSession();
    if (!lead.sessionId) return reply(formatVoiceNoLead());
    if (typeof transcribeVoice !== 'function') {
      return reply(formatVoiceUnavailable('Voice notes are not configured in this Telegram Desk build.'));
    }
    let transcript;
    try {
      transcript = String(await transcribeVoice({ voice, chatId }) ?? '').trim();
    } catch (error) {
      logger?.warn('Voice transcription failed', {
        voiceCode: error?.code,
        ...voiceFailureCause(error),
      });
      return reply(formatVoiceUnavailable(error?.message || 'Could not transcribe the voice note.'));
    }
    if (!transcript) return reply(formatVoiceEmpty());
    try {
      await deliver(lead.sessionId, transcript, 'Closed because a voice note arrived from Telegram.');
    } catch (error) {
      logger?.warn('sessions.send failed for a voice note', { code: error?.code, status: error?.status });
      return reply(formatError(safeError(error).message ?? 'Could not send to OpenChamber.'));
    }
    return reply(formatVoiceSent({ title: lead.title, text: transcript }));
  };

  const handlePhoto = async ({ chatId, userId, media, caption = '', album = false }) => {
    if (!isAllowed({ userId, chatId })) return null;
    if (!withinChatRate(chatId)) return null;
    const lead = leadSession();
    if (!lead.sessionId) return reply(formatPhotoNoLead());
    if (typeof sendPhotos !== 'function') {
      return reply(formatPhotoError('Photo delivery is not configured in this Telegram Desk build.'));
    }
    try {
      await sendPhotos({
        sessionId: lead.sessionId,
        media,
        caption: String(caption ?? '').trim(),
        album: album === true,
      });
    } catch (error) {
      logger?.warn('Photo delivery failed', { code: error?.code, status: error?.status });
      return reply(formatPhotoError(error?.message || 'Could not attach the image.'));
    }
    return reply(formatPhotoSent({
      title: lead.title,
      album: album === true,
      document: media?.kind === 'document',
    }));
  };

  const handleCommand = async ({ chatId, userId, command, args, rest, messageId }) => {
    const lead = leadSession();
    if (lead.paused && ['/status', '/sessions', '/new', '/digest'].includes(command)) {
      return reply(formatLeadPaused());
    }
    switch (command) {
      case '/help':
        return reply(formatHelp());
      case '/status': {
        const snapshot = await workSnapshot();
        const notices = typeof store.crewNoticesStatus === 'function' ? store.crewNoticesStatus() : null;
        const noticeHint = notices
          ? `Crew task wakes: ${notices.enabled ? 'on — the Telegram lead is prompted' : 'off'} · toggle in the Telegram Desk panel.`
          : null;
        return reply(formatStatus({ ...snapshot, now: clock(), noticeHint }));
      }
      case '/sessions': {
        const snapshot = await workSnapshot();
        const listed = [snapshot.lead, ...otherWorkSessions(snapshot)].filter(Boolean);
        store.setLastSessionList(chatId, listed.map((session) => session.id));
        return reply(formatSessions({ ...snapshot, now: clock() }));
      }
      case '/new': {
        if (lead.sessionId) {
          return reply(formatLeadNewBlocked({ title: lead.title, sessionId: lead.sessionId }));
        }
        const task = String(rest ?? '').trim();
        if (!task) return reply(formatError('Usage: /new <task>'));
        if (typeof host?.sessions?.start !== 'function') {
          return reply(formatError('This OpenChamber version cannot start sessions. Update OpenChamber to 2.8 or newer.'));
        }
        try {
          // A service gets no context directory from the host, so use the project of
          // the most recently updated top-level session.
          const recent = await listSessions({ withStatus: false, limit: 1 });
          const directory = recent[0]?.directory;
          if (!directory) {
            return reply(formatError('No project is known yet. Open a project or a session in OpenChamber first.'));
          }
          const started = await host.sessions.start({ prompt: task, directory });
          const sessionId = typeof started?.sessionId === 'string' ? started.sessionId : '';
          if (!sessionId) return reply(formatError('OpenChamber did not return the new session.'));
          store.touchSession(sessionId, { status: 'busy', directory: started.directory ?? directory });
          store.watchSession(sessionId);
          return {
            ...reply(formatNewSession({ sessionId, directory: started.directory ?? directory })),
            sessionId,
            sessionTitle: store.state.sessionRegistry[sessionId]?.title ?? null,
          };
        } catch (error) {
          logger?.warn('sessions.start failed', { code: error?.code, status: error?.status });
          return reply(formatError(startErrorMessage(error)));
        }
      }
      case '/send':
      case '/stop':
        return reply(formatRemovedCommand(command));
      case '/cc':
      case '/questions': {
        if (!menu || typeof menu.open !== 'function') {
          return reply(formatError('The Chamber Control menu is not available. Install and enable Chamber Control in OpenChamber.'));
        }
        const opened = await menu.open({
          chatId,
          screen: command === '/questions' ? { name: 'questions' } : { name: 'main' },
        });
        if (!opened.ok) return reply(formatError(opened.error ?? 'Could not open the Chamber Control menu.'));
        return { quiet: true };
      }
      case '/digest': {
        const sessions = lead.sessionId
          ? [await leadEntry()].filter(Boolean)
          : await listSessions({ withStatus: true, limit: 25 });
        const pending = sessionEvents.pendingCounts(lead.sessionId ?? null);
        const recentEvents = lead.sessionId
          ? store.state.recentEvents.filter((event) => event.sessionId === lead.sessionId)
          : store.state.recentEvents;
        const since = store.lastDigest(chatId);
        store.setLastDigest(chatId, clock());
        return reply(formatDigest({
          sessions,
          pending,
          recentEvents,
          since,
          now: clock(),
        }));
      }
      case '/unpair': {
        const before = currentAllowlist().effective;
        store.removePairedId(chatId);
        if (Number.isSafeInteger(userId)) store.removePairedId(userId);
        const after = currentAllowlist().effective;
        const stillAllowed = isIdAllowed(after, { userId, chatId });
        return reply(formatError(stillAllowed
          ? 'This chat was removed from pairing but is still allowed by the extension settings.'
          : 'This chat is no longer paired.'));
      }
      default:
        return reply(formatInvalidCommand());
    }
  };

  const handleMessage = async ({
    chatId,
    userId,
    text,
    isPrivate,
    chatType,
    replyToMessageId = null,
    replyQuote = null,
    botUsername = null,
  }) => {
    const parsed = parseCommand(text);
    const command = parsed?.command ?? null;
    const privateChat = isPrivate ?? isPrivateChat({ type: chatType });
    if (command === '/start' || command === '/pair') {
      return handlePairing({
        chatId,
        userId,
        isPrivate: privateChat,
        code: parsed.rest || parsed.args[0] || '',
        botUsername,
      });
    }
    if (!isAllowed({ userId, chatId })) return null;
    if (!withinChatRate(chatId)) return null;
    if (command) {
      return handleCommand({
        chatId,
        userId,
        command,
        args: parsed.args,
        rest: parsed.rest,
        messageId: null,
      });
    }
    if (replyToMessageId) {
      return handleReply({ chatId, userId, replyToMessageId, text, replyQuote });
    }
    // Plain text is a message to the bound lead: the user already chose the one
    // session that speaks for the whole workspace. Without a lead there is no
    // route, so the old hint stays.
    const lead = leadSession();
    if (lead.sessionId) {
      const body = String(text ?? '').trim();
      if (body) return sendWithLead(lead, body);
    }
    return {
      ...reply(formatNoTarget()),
      quiet: false,
    };
  };

  return {
    handleMessage,
    handleReply,
    handleVoice,
    handlePhoto,
    handleCommand,
    listSessions,
    isAllowed,
    currentAllowlist,
  };
};

module.exports = {
  createCommands,
  parseCommand,
  mapLimit,
};
