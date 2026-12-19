'use strict';

const {
  effectiveIds,
  isIdAllowed,
  isPrivateChat,
} = require('./allowlist');
const {
  formatStatus,
  formatHelp,
  formatStartHelp,
  formatPaired,
  formatAlreadyPaired,
  formatPairInvalid,
  formatSendSuccess,
  formatNewSession,
  formatNoTarget,
  formatRemovedCommand,
  formatVoiceNoSelection,
  formatVoiceEmpty,
  formatVoiceUnavailable,
  formatVoiceSent,
  formatPhotoNoSelection,
  formatPhotoError,
  formatPhotoSent,
  formatInvalidCommand,
  formatError,
  clip,
} = require('./format');
const { normalizePairCode } = require('./ids');
const { safeError } = require('./log');
const { voiceFailureCause } = require('./voice');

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
  workspace,
  sessionEvents,
  answerEngine,
  menu = null,
  transcribeVoice = null,
  sendPhotos = null,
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

  const selection = () => store.selection();

  const selectionEntry = async () => {
    const current = selection();
    if (!current?.sessionId) return null;
    const session = await workspace.sessionById(current.sessionId);
    if (session) return session;
    return {
      id: current.sessionId,
      title: current.title,
      parentId: null,
      projectId: current.projectId,
      directory: current.directory,
      updatedAt: 0,
      status: 'unknown',
      pendingCount: 0,
    };
  };

  const selectionProject = async () => {
    const current = selection();
    if (!current) return null;
    if (current.directory || current.projectId) {
      return {
        id: current.projectId,
        name: current.projectName || workspace.directoryName(current.directory),
        directory: current.directory,
        synthetic: !current.projectId,
      };
    }
    return workspace.projectForSession(current.sessionId);
  };

  const projectForNewSession = async () => {
    const project = await selectionProject();
    if (project?.directory) return project;
    const last = store.lastProject();
    if (last?.directory) {
      return {
        id: last.id,
        name: last.name || workspace.directoryName(last.directory),
        directory: last.directory,
        synthetic: !last.id,
      };
    }
    return null;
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
    const current = selection();
    if (!current?.sessionId) return reply(formatVoiceNoSelection());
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
      await deliver(current.sessionId, transcript, 'Closed because a voice note arrived from Telegram.');
    } catch (error) {
      logger?.warn('sessions.send failed for a voice note', { code: error?.code, status: error?.status });
      return reply(formatError(safeError(error).message ?? 'Could not send to OpenChamber.'));
    }
    return reply(formatVoiceSent({ title: current.title, text: transcript }));
  };

  const handlePhoto = async ({ chatId, userId, media, caption = '', album = false }) => {
    if (!isAllowed({ userId, chatId })) return null;
    if (!withinChatRate(chatId)) return null;
    const current = selection();
    if (!current?.sessionId) return reply(formatPhotoNoSelection());
    if (typeof sendPhotos !== 'function') {
      return reply(formatPhotoError('Photo delivery is not configured in this Telegram Desk build.'));
    }
    try {
      await sendPhotos({
        sessionId: current.sessionId,
        media,
        caption: String(caption ?? '').trim(),
        album: album === true,
      });
    } catch (error) {
      logger?.warn('Photo delivery failed', { code: error?.code, status: error?.status });
      return reply(formatPhotoError(error?.message || 'Could not attach the image.'));
    }
    return reply(formatPhotoSent({
      title: current.title,
      album: album === true,
      document: media?.kind === 'document',
    }));
  };

  const openMenu = async ({ chatId, screen }) => {
    if (!menu || typeof menu.open !== 'function') {
      return reply(formatError('The Telegram menu is not available in this build.'));
    }
    const opened = await menu.open({ chatId, screen });
    if (!opened.ok) return reply(formatError(opened.error ?? 'Could not open the menu.'));
    return { quiet: true };
  };

  const handleCommand = async ({ chatId, userId, command, args, rest }) => {
    switch (command) {
      case '/help':
        return reply(formatHelp());
      case '/menu':
      case '/projects': {
        return openMenu({ chatId, screen: { name: 'projects', page: 0 } });
      }
      case '/sessions': {
        const current = selection();
        let screen = { name: 'projects', page: 0 };
        if (current?.sessionId) {
          const project = await selectionProject();
          if (project?.id) screen = { name: 'project', projectId: project.id, sessionPage: 0 };
        }
        return openMenu({ chatId, screen });
      }
      case '/status': {
        const current = selection();
        if (!current?.sessionId) {
          return reply(formatStatus({ selection: null }));
        }
        const [session, project] = await Promise.all([selectionEntry(), selectionProject()]);
        const sessions = project
          ? await workspace.listSessions({ project, limit: 100, withStatus: true })
          : [session];
        const pending = sessionEvents.pendingCounts(current.sessionId);
        const withPending = session
          ? { ...session, pendingCount: pending.questions + pending.permissions }
          : session;
        return reply(formatStatus({
          selection: current,
          project,
          session: withPending,
          sessions,
          now: clock(),
        }));
      }
      case '/new': {
        const task = String(rest ?? '').trim();
        if (!task) return reply(formatError('Usage: /new <task>'));
        if (typeof host?.sessions?.start !== 'function') {
          return reply(formatError('This OpenChamber version cannot start sessions. Update OpenChamber to 2.8 or newer.'));
        }
        const project = await projectForNewSession();
        if (!project?.directory) {
          return reply(formatError('Choose a project with /menu first, then try /new again.'));
        }
        try {
          const projectId = typeof project.id === 'string' && !project.id.startsWith('dir:') ? project.id : null;
          const started = await host.sessions.start({
            prompt: task,
            ...(projectId ? { projectId } : {}),
            directory: project.directory,
            title: clip(task.replace(/\s+/g, ' ').trim(), 80),
          });
          const sessionId = typeof started?.sessionId === 'string' ? started.sessionId : '';
          if (!sessionId) return reply(formatError('OpenChamber did not return the new session.'));
          const title = clip(task.replace(/\s+/g, ' ').trim(), 80);
          store.touchSession(sessionId, {
            title,
            projectId: projectId ?? project.id ?? null,
            status: 'busy',
            directory: started.directory ?? project.directory,
          });
          store.watchSession(sessionId);
          store.setSelection({
            sessionId,
            title,
            projectId: projectId ?? project.id ?? null,
            projectName: project.name ?? null,
            directory: started.directory ?? project.directory,
            chatId,
          });
          if (sessionEvents && typeof sessionEvents.enforceSelection === 'function') {
            await sessionEvents.enforceSelection({ closeCards: true });
          }
          return {
            ...reply(formatNewSession({
              sessionId,
              directory: started.directory ?? project.directory,
              projectName: project.name ?? null,
            })),
            sessionId,
            sessionTitle: title,
          };
        } catch (error) {
          logger?.warn('sessions.start failed', { code: error?.code, status: error?.status });
          return reply(formatError(startErrorMessage(error)));
        }
      }
      case '/send':
      case '/stop':
        return reply(formatRemovedCommand(command));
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
    const current = selection();
    if (current?.sessionId) {
      const body = String(text ?? '').trim();
      if (body) {
        try {
          return await sendToSession({ id: current.sessionId, title: current.title }, body);
        } catch (error) {
          logger?.warn('Could not send a plain message', { code: error?.code, status: error?.status });
          return reply(formatError(safeError(error).message ?? 'Could not reach OpenChamber.'));
        }
      }
    }
    return {
      ...reply(formatNoTarget()),
      quiet: false,
    };
  };

  const listSessions = (options = {}) => workspace.listSessions(options);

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
  formatReplyContext,
  withReplyContext,
};
