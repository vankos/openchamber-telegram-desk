'use strict';

const { encodeCallback } = require('./callback-data');
const { randomRef } = require('./ids');
const { safeError } = require('./log');
const {
  escapeHtml,
  clip,
  clipHtmlSafe,
  htmlToPlain,
  formatRelative,
  sessionTitle,
  statusIcon,
  statusWord,
} = require('./format');

// One inline menu, one message: projects -> sessions -> a new session prompt.
// Callback data carries only an opaque ref; the screen and parameters live in
// state.menuRefs, so long project and session ids never hit Telegram's 64-byte
// callback limit.

const MENU_TTL_MS = 30 * 60 * 1000;
const PAGE_SIZE = 8;

const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

const shortTitle = (value, max = 34) => clip(oneLine(value) || 'Untitled', max);

const result = (lines) => {
  const html = clipHtmlSafe(lines.filter((line) => line !== null && line !== undefined && line !== '').join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const button = (label, target) => ({ label: clip(label, 58).trim() || 'Button', target });
const nav = (label, screen) => button(label, { type: 'screen', screen });
const action = (label, name, params, screen) => button(label, { type: 'action', name, params: params ?? {}, screen });

const closeRow = () => [nav('✖ Close', { name: 'closed' })];

const sessionLink = (appUrl, sessionId) => {
  const id = String(sessionId ?? '').trim();
  if (!appUrl || !id) return null;
  try {
    const base = new URL(String(appUrl));
    if (!['http:', 'https:'].includes(base.protocol)) return null;
    const prefix = `${base.origin}${base.pathname.replace(/\/+$/, '')}`;
    return `${prefix}/?session=${encodeURIComponent(id)}`;
  } catch {
    return null;
  }
};

const paginationRow = (screen, page, pages) => {
  const row = [];
  if (page > 0) row.push(nav('⬅ Prev', { ...screen, page: page - 1 }));
  if (page + 1 < pages) row.push(nav('Next ➡', { ...screen, page: page + 1 }));
  return row.length ? [row] : [];
};

const selectionLine = (selection) => (selection?.sessionId
  ? `🎯 <b>Current:</b> ${escapeHtml(sessionTitle(selection.title, selection.sessionId))} — <code>${escapeHtml(selection.sessionId)}</code>`
  : '🎯 <b>Current:</b> <i>none</i> · use a project below');

const renderProjects = ({ projects = [], selection = null, page = 0, notice = null } = {}) => {
  const pages = Math.max(1, Math.ceil(projects.length / PAGE_SIZE));
  const current = Math.min(Math.max(0, page), pages - 1);
  const slice = projects.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE);
  const lines = [
    '🗂 <b>Telegram Desk projects</b>',
    selectionLine(selection),
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    '',
    `${projects.length} project${projects.length === 1 ? '' : 's'}${pages > 1 ? ` · page ${current + 1}/${pages}` : ''}`,
  ];
  if (!projects.length) {
    lines.push('No projects are known yet. Open a project in OpenChamber, or create a session there first.');
  }
  for (const project of slice) {
    lines.push(`• <b>${escapeHtml(shortTitle(project.name, 60))}</b>`
      + (project.sessionCount ? ` · ${project.sessionCount} session${project.sessionCount === 1 ? '' : 's'}` : '')
      + (project.directory ? ` · <i>${escapeHtml(clip(project.directory, 80))}</i>` : ''));
  }
  const rows = slice.map((project) => [
    nav(`🗂 ${shortTitle(project.name, 44)}${project.sessionCount ? ` · ${project.sessionCount}` : ''}`, {
      name: 'project',
      projectId: project.id,
      page: 0,
      sessionPage: 0,
    }),
  ]);
  rows.push(...paginationRow({ name: 'projects' }, current, pages));
  if (selection?.sessionId) {
    rows.push([action('✖ Clear selection', 'session.clear', {}, { name: 'projects' })]);
  }
  rows.push([nav('🔄 Refresh', { name: 'projects', page: current })], closeRow());
  return { ...result(lines), buttons: rows };
};

const renderProject = ({
  project,
  sessions = [],
  selection = null,
  sessionPage = 0,
  notice = null,
  appUrl = null,
} = {}) => {
  if (!project) {
    return renderError({
      title: 'Project not found',
      message: 'This project is no longer registered. Go back to the project list.',
      retryScreen: { name: 'projects' },
      back: { name: 'projects' },
    });
  }
  const pages = Math.max(1, Math.ceil(sessions.length / PAGE_SIZE));
  const current = Math.min(Math.max(0, sessionPage), pages - 1);
  const slice = sessions.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE);
  const lines = [
    `🗂 <b>${escapeHtml(shortTitle(project.name, 120))}</b>`,
    project.directory ? `<i>${escapeHtml(clip(project.directory, 160))}</i>` : null,
    selectionLine(selection),
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    '',
    `<b>Sessions</b> · ${sessions.length}${pages > 1 ? ` · page ${current + 1}/${pages}` : ''}`,
  ];
  if (!sessions.length) {
    lines.push('No sessions in this project yet. Use <b>New session</b> to start one.');
  }
  for (const session of slice) {
    const selected = selection?.sessionId === session.id ? ' ✅' : '';
    const pending = session.pendingCount > 0 ? ` · ${session.pendingCount} open` : '';
    const updated = session.updatedAt ? ` · ${formatRelative(session.updatedAt)}` : '';
    lines.push(`${statusIcon(session.status)} <b>${escapeHtml(sessionTitle(session.title, session.id))}</b>${selected}`
      + ` — ${escapeHtml(statusWord(session.status))}${pending}${updated}`);
  }
  const rows = slice.map((session) => [
    action(`${statusIcon(session.status)} ${shortTitle(session.title, 38)}`
      + (selection?.sessionId === session.id ? ' ✅' : ''), 'session.select', {
      sessionId: session.id,
      projectId: project.id,
      sessionPage: current,
    }, { name: 'project', projectId: project.id, sessionPage: current }),
  ]);
  if (pages > 1) {
    const paging = [];
    if (current > 0) paging.push(nav('⬅ Prev', { name: 'project', projectId: project.id, sessionPage: current - 1 }));
    if (current + 1 < pages) paging.push(nav('Next ➡', { name: 'project', projectId: project.id, sessionPage: current + 1 }));
    rows.push(paging);
  }
  rows.push([nav('➕ New session', {
    name: 'prompt',
    title: 'New session',
    text: `Reply to this message with the first message for the new session in ${shortTitle(project.name, 80)}. The next reply creates the session and selects it.`,
    prompt: { name: 'session.create', params: { projectId: project.id, projectName: project.name, directory: project.directory } },
    back: { name: 'project', projectId: project.id, sessionPage: current },
  })]);
  if (selection?.sessionId) {
    const link = sessionLink(appUrl, selection.sessionId);
    if (link) rows.push([button('↗ Open current', { type: 'url', url: link })]);
    rows.push([action('✖ Clear selection', 'session.clear', {}, { name: 'project', projectId: project.id })]);
  }
  rows.push([nav('⬅ Projects', { name: 'projects' }), nav('🔄 Refresh', {
    name: 'project',
    projectId: project.id,
    sessionPage: current,
  })], closeRow());
  return { ...result(lines), buttons: rows };
};

const renderPrompt = ({ title, text, back } = {}) => ({
  ...result([
    `⌨️ <b>${escapeHtml(title || 'Input needed')}</b>`,
    escapeHtml(text || 'Reply to this message with the text to use.'),
    '<i>The next reply is used once.</i>',
  ]),
  buttons: [[nav('↩ Cancel', back ?? { name: 'projects' })], closeRow()],
});

const renderError = ({ title = 'Telegram Desk', message = 'Something went wrong.', retryScreen = { name: 'projects' }, back = { name: 'projects' } } = {}) => ({
  ...result([
    `⚠️ <b>${escapeHtml(title)}</b>`,
    escapeHtml(message),
    '<i>Refresh to check the current state.</i>',
  ]),
  buttons: [[nav('🔄 Retry', retryScreen), nav('⬅ Back', back)], closeRow()],
});

const renderClosed = () => result([
  '🗂 <b>Telegram Desk</b>',
  '<i>Menu closed. Use /menu to open it again.</i>',
]);

const createSessionMenu = ({
  store,
  telegram,
  workspace,
  host,
  sessionEvents = null,
  logger = null,
  clock = Date.now,
  appUrl = null,
  ttlMs = MENU_TTL_MS,
} = {}) => {
  const log = logger ?? { debug() {}, info() {}, warn() {}, error() {} };
  const ttlFor = () => clock() + ttlMs;

  const storeRef = (ref, payload) => {
    store.addMenuRef(ref, { ...payload, expiresAt: ttlFor(), status: 'pending' });
  };

  const registerButtons = (buttons, { chatId, messageId, label }) => {
    const rows = [];
    for (const row of buttons ?? []) {
      const built = [];
      for (const item of row) {
        if (!item?.target) continue;
        if (item.target.type === 'url') {
          if (item.target.url) built.push({ text: item.label, url: item.target.url });
          continue;
        }
        if (item.target.type === 'copy') {
          const value = String(item.target.text ?? '').slice(0, 256);
          if (value) built.push({ text: item.label, copy_text: { text: value } });
          continue;
        }
        let ref = randomRef(10);
        while (store.getMenuRef(ref)) ref = randomRef(10);
        storeRef(ref, {
          kind: 'menu',
          chatId,
          messageId,
          label: label ?? null,
          screen: item.target.screen ?? null,
          action: item.target.type === 'action' ? { name: item.target.name, params: item.target.params ?? {} } : null,
          prompt: item.target.prompt ?? null,
        });
        built.push({ text: item.label, callback_data: encodeCallback('m', ref) });
      }
      if (built.length) rows.push(built);
    }
    return rows;
  };

  const collectRefs = (keyboard) => {
    const refs = [];
    for (const row of keyboard) {
      for (const item of row) {
        if (!item.callback_data) continue;
        const match = /^td1:m:([a-z0-9]{6,16})$/.exec(item.callback_data);
        if (match) refs.push(match[1]);
      }
    }
    return refs;
  };

  const setPrompt = (chatId, messageId, screen) => {
    if (!screen?.prompt?.name) return;
    store.addMenuPrompt(chatId, messageId, {
      chatId,
      messageId,
      name: screen.prompt.name,
      params: screen.prompt.params ?? {},
      back: screen.back ?? { name: 'projects' },
      expiresAt: ttlFor(),
    });
  };

  const clearPrompt = (chatId, messageId) => {
    if (Number.isSafeInteger(messageId)) store.deleteMenuPrompt(chatId, messageId);
  };

  const projectById = async (projectId) => {
    const projects = await workspace.listProjects();
    return projects.find((project) => project.id === projectId) ?? null;
  };

  const loadScreen = async (screen, notice = null) => {
    const name = screen?.name ?? 'projects';
    if (name === 'projects') {
      const page = Number.isFinite(Number(screen?.page)) ? Number(screen.page) : 0;
      const projects = await workspace.listProjects();
      return {
        render: renderProjects({ projects, selection: store.selection(), page, notice }),
        screen: { name: 'projects', page },
      };
    }
    if (name === 'project') {
      const project = await projectById(screen.projectId);
      if (!project) {
        return {
          render: renderError({
            title: 'Project not found',
            message: 'This project is no longer registered.',
            retryScreen: { name: 'projects' },
            back: { name: 'projects' },
          }),
          screen: { name: 'projects', page: 0 },
        };
      }
      const sessions = await workspace.listSessions({ project, limit: 200 });
      store.setLastProject({ id: project.id, name: project.name, directory: project.directory });
      const sessionPage = Number.isFinite(Number(screen.sessionPage)) ? Number(screen.sessionPage) : 0;
      return {
        render: renderProject({
          project,
          sessions,
          selection: store.selection(),
          sessionPage,
          notice,
          appUrl,
        }),
        screen: { name: 'project', projectId: project.id, sessionPage },
      };
    }
    if (name === 'prompt') {
      return {
        render: renderPrompt({ title: screen.title, text: screen.text, back: screen.back }),
        screen: {
          name: 'prompt',
          title: screen.title,
          text: screen.text,
          prompt: screen.prompt,
          back: screen.back,
        },
        prompt: { ...screen.prompt, back: screen.back },
      };
    }
    if (name === 'closed') {
      return { render: renderClosed(), screen: { name: 'closed' } };
    }
    return {
      render: renderError({ title: 'Unknown menu view', message: 'Open /menu again.' }),
      screen: { name: 'projects', page: 0 },
    };
  };

  const editOrSend = async ({ chatId, messageId, render, screen }) => {
    const keyboard = registerButtons(render.buttons ?? [], { chatId, messageId, label: screen?.name ?? null });
    if (Number.isSafeInteger(messageId)) {
      clearPrompt(chatId, messageId);
      await telegram.editMessageText({
        chatId,
        messageId,
        text: render.text,
        plain: render.plain,
        keyboard,
      });
      if (screen?.name === 'prompt') setPrompt(chatId, messageId, screen);
      return { messageId, keyboard };
    }
    const message = await telegram.sendMessage({
      chatId,
      text: render.text,
      plain: render.plain,
      keyboard,
    });
    const sentId = message?.message_id;
    if (Number.isSafeInteger(sentId)) {
      for (const ref of collectRefs(keyboard)) store.updateMenuRef(ref, { messageId: sentId });
      if (screen?.name === 'prompt') setPrompt(chatId, sentId, screen);
    }
    return { messageId: sentId, keyboard };
  };

  const show = async (screen, { chatId, messageId = null, notice = null } = {}) => {
    let loaded;
    try {
      loaded = await loadScreen(screen, notice);
    } catch (error) {
      log.warn('Telegram menu load failed', { view: screen?.name ?? 'projects', code: error?.code, status: error?.status });
      loaded = {
        render: renderError({
          title: 'The menu is unavailable',
          message: error?.message ?? 'The request failed.',
          retryScreen: screen ?? { name: 'projects' },
        }),
        screen: { name: 'projects', page: 0 },
      };
    }
    return editOrSend({ chatId, messageId, render: loaded.render, screen: loaded.screen });
  };

  const selectSession = async ({ sessionId, chatId, projectId = null, sessionPage = 0 }) => {
    const session = await workspace.sessionById(sessionId);
    if (!session) {
      return {
        screen: { name: 'projects', page: 0 },
        notice: 'That session no longer exists. Choose another one.',
        ok: false,
      };
    }
    if (session.parentId) {
      return {
        screen: { name: 'project', projectId, sessionPage },
        notice: 'Choose a top-level session, not a subagent session.',
        ok: false,
      };
    }
    const project = await workspace.projectForSession(session);
    store.setSelection({
      sessionId: session.id,
      title: session.title,
      projectId: project?.id ?? session.projectId ?? null,
      projectName: project?.name ?? null,
      directory: session.directory ?? project?.directory ?? null,
      chatId,
    });
    if (session.directory) store.touchSession(session.id, { directory: session.directory });
    if (project?.id && project?.name) store.setLastProject({ id: project.id, name: project.name, directory: project.directory });
    if (sessionEvents && typeof sessionEvents.enforceSelection === 'function') {
      await sessionEvents.enforceSelection({ closeCards: true });
    }
    const targetProjectId = project?.id ?? projectId ?? null;
    return {
      screen: targetProjectId
        ? { name: 'project', projectId: targetProjectId, sessionPage }
        : { name: 'projects', page: 0 },
      notice: `Selected ${session.title || session.id}. Questions, permissions and replies now use this session.`,
      ok: true,
    };
  };

  const runAction = async (pending, { chatId, screen = { name: 'projects' } }) => {
    const name = pending?.name;
    const params = pending?.params ?? {};
    if (name === 'session.select') {
      return selectSession({
        sessionId: params.sessionId,
        chatId,
        projectId: params.projectId,
        sessionPage: params.sessionPage,
      });
    }
    if (name === 'session.clear') {
      store.clearSelection();
      if (sessionEvents && typeof sessionEvents.enforceSelection === 'function') {
        await sessionEvents.enforceSelection({ closeCards: true });
      }
      return {
        screen: screen.name === 'project'
          ? { name: 'project', projectId: screen.projectId, sessionPage: screen.sessionPage ?? 0 }
          : { name: 'projects', page: 0 },
        notice: 'Selection cleared. Choose a project and a session.',
        ok: true,
      };
    }
    return { screen: screen ?? { name: 'projects' }, notice: null, ok: true };
  };

  const handleCallback = async ({ callbackQueryId, chatId, messageId, ref }) => {
    const entry = store.getMenuRef(ref);
    if (!entry || entry.kind !== 'menu' || entry.chatId !== chatId) {
      await telegram.answerCallbackQuery({ callbackQueryId, text: 'This menu has expired.' }).catch(() => {});
      return { ok: false, expired: true };
    }
    if (!Number.isFinite(entry.expiresAt) || entry.expiresAt <= clock()) {
      store.deleteMenuRef(ref);
      await telegram.answerCallbackQuery({ callbackQueryId, text: 'This menu has expired.' }).catch(() => {});
      return { ok: false, expired: true };
    }
    if (entry.status !== 'pending') {
      await telegram.answerCallbackQuery({ callbackQueryId, text: 'Already handled.' }).catch(() => {});
      return { ok: false, done: true };
    }
    await telegram.answerCallbackQuery({ callbackQueryId, text: '' }).catch(() => {});

    if (!entry.action) {
      try {
        await show(entry.screen ?? { name: 'projects' }, { chatId, messageId });
        return { ok: true };
      } catch (error) {
        log.warn('Telegram menu view failed', { code: error?.code });
        return { ok: false };
      }
    }

    const pending = entry.action;
    // Mark the ref before the call. A crash or a retried press must not run a
    // selection twice.
    store.updateMenuRef(ref, { status: 'started', startedAt: clock() });
    await store.flush();
    let outcome;
    try {
      outcome = await runAction(pending, { chatId, messageId, screen: entry.screen ?? { name: 'projects' } });
    } catch (error) {
      store.updateMenuRef(ref, { status: 'done', finishedAt: clock(), outcome: 'error' });
      log.warn('Telegram menu action failed', { action: pending?.name, code: error?.code, status: error?.status });
      const failure = safeError(error);
      try {
        await editOrSend({
          chatId,
          messageId,
          render: renderError({
            title: 'Action failed',
            message: failure.message ?? 'The action failed.',
            retryScreen: entry.screen ?? { name: 'projects' },
          }),
          screen: { name: 'projects', page: 0 },
        });
      } catch (editError) {
        log.debug('Could not show the menu error card', { code: editError?.code });
      }
      await store.flush();
      return { ok: false, error: failure.message };
    }
    store.updateMenuRef(ref, { status: 'done', finishedAt: clock(), outcome: 'ok' });
    await show(outcome.screen ?? entry.screen ?? { name: 'projects' }, {
      chatId,
      messageId,
      notice: outcome.notice ?? null,
    });
    await store.flush();
    return { ok: true };
  };

  const createSession = async ({ chatId, messageId, text, prompt }) => {
    const params = prompt?.params ?? {};
    const directory = params.directory;
    const projectName = params.projectName ?? workspace.directoryName(directory);
    if (!directory) {
      await show({ name: 'projects' }, { chatId, messageId, notice: 'Choose a project first.' });
      return { ok: false };
    }
    if (typeof host?.sessions?.start !== 'function') {
      await show({ name: 'projects' }, {
        chatId,
        messageId,
        notice: 'This OpenChamber version cannot start sessions. Update OpenChamber to 2.8 or newer.',
      });
      return { ok: false };
    }
    const title = clip(oneLine(text), 80);
    const projectId = typeof params.projectId === 'string' && !params.projectId.startsWith('dir:')
      ? params.projectId
      : null;
    try {
      const started = await host.sessions.start({
        prompt: text,
        ...(projectId ? { projectId } : {}),
        directory,
        title,
      });
      const sessionId = typeof started?.sessionId === 'string' ? started.sessionId : '';
      if (!sessionId) {
        await show({ name: 'prompt', ...promptScreen(params) }, {
          chatId,
          messageId,
          notice: 'OpenChamber did not return the new session. Try again.',
        });
        return { ok: false };
      }
      store.touchSession(sessionId, {
        title,
        projectId: projectId ?? params.projectId ?? null,
        directory: started.directory ?? directory,
        status: 'busy',
      });
      store.watchSession(sessionId);
      store.setSelection({
        sessionId,
        title,
        projectId: params.projectId ?? null,
        projectName,
        directory: started.directory ?? directory,
        chatId,
      });
      store.setLastProject({ id: params.projectId ?? null, name: projectName, directory });
      if (sessionEvents && typeof sessionEvents.enforceSelection === 'function') {
        await sessionEvents.enforceSelection({ closeCards: true });
      }
      const back = params.projectId
        ? { name: 'project', projectId: params.projectId, sessionPage: 0 }
        : { name: 'projects', page: 0 };
      await show(back, {
        chatId,
        messageId,
        notice: `🆕 New session started: ${title || sessionId}. It is now the current session.`,
      });
      return { ok: true, sessionId };
    } catch (error) {
      log.warn('sessions.start failed from the menu', { code: error?.code, status: error?.status });
      const message = error?.code === 'NO_DIRECTORY'
        ? 'OpenChamber did not accept the project directory. Choose the project again.'
        : error?.code === 'NO_MODEL'
          ? 'No model is selected for new sessions. Pick one in OpenChamber settings, then try again.'
          : error?.code === 'NOT_GRANTED'
            ? 'Session control is not granted to Telegram Desk. Approve it in OpenChamber.'
            : error?.code === 'TOO_MANY_PROMPTS'
              ? 'OpenChamber limits a service to 60 prompts an hour. Try again later.'
              : error?.message || 'Could not start a session.';
      await show({ name: 'prompt', ...promptScreen(params) }, {
        chatId,
        messageId,
        notice: message,
      });
      return { ok: false, error: message };
    }
  };

  const promptScreen = (params) => ({
    title: 'New session',
    text: `Reply to this message with the first message for the new session in ${shortTitle(params.projectName, 80)}. The next reply creates the session and selects it.`,
    prompt: { name: 'session.create', params },
    back: params.projectId
      ? { name: 'project', projectId: params.projectId, sessionPage: 0 }
      : { name: 'projects', page: 0 },
  });

  const handleText = async ({ chatId, messageId, text }) => {
    const entry = store.getMenuPrompt(chatId, messageId);
    if (!entry) return false;
    if (entry.expiresAt <= clock()) {
      store.deleteMenuPrompt(chatId, messageId);
      try {
        await editOrSend({
          chatId,
          messageId,
          render: renderError({
            title: 'Prompt expired',
            message: 'Open /menu again and press New session.',
            retryScreen: { name: 'projects' },
          }),
          screen: { name: 'projects', page: 0 },
        });
      } catch (error) {
        log.debug('Could not show an expired prompt', { code: error?.code });
      }
      return true;
    }
    const value = String(text ?? '').trim();
    if (!value) {
      try {
        await editOrSend({
          chatId,
          messageId,
          render: renderPrompt({ ...promptScreen(entry.params ?? {}), title: 'New session' }),
          screen: { name: 'prompt', ...promptScreen(entry.params ?? {}) },
        });
      } catch (error) {
        log.debug('Could not show an empty prompt', { code: error?.code });
      }
      return true;
    }
    store.deleteMenuPrompt(chatId, messageId);
    try {
      if (entry.name === 'session.create') {
        await createSession({ chatId, messageId, text: value, prompt: entry });
        return true;
      }
      await show(entry.back ?? { name: 'projects' }, { chatId, messageId });
      return true;
    } catch (error) {
      log.warn('Telegram menu prompt failed', { prompt: entry.name, code: error?.code, status: error?.status });
      const failure = safeError(error);
      try {
        await editOrSend({
          chatId,
          messageId,
          render: renderError({
            title: 'Action failed',
            message: failure.message ?? 'The request failed.',
            retryScreen: entry.back ?? { name: 'projects' },
          }),
          screen: { name: 'projects', page: 0 },
        });
      } catch (editError) {
        log.debug('Could not show a prompt error card', { code: editError?.code });
      }
      return true;
    }
  };

  const open = async ({ chatId, screen = { name: 'projects', page: 0 } }) => {
    try {
      const shown = await show(screen, { chatId });
      return { ok: true, messageId: shown.messageId };
    } catch (error) {
      log.warn('Could not open the Telegram menu', { code: error?.code });
      return { ok: false, error: safeError(error).message ?? 'Could not open the menu.' };
    }
  };

  return {
    open,
    handleCallback,
    handleText,
    renderProjects,
    renderProject,
    renderScreen: loadScreen,
    ttlMs,
    pageSize: PAGE_SIZE,
    promptKey: (chatId, messageId) => store.menuPromptKey(chatId, messageId),
  };
};

module.exports = {
  MENU_TTL_MS,
  PAGE_SIZE,
  createSessionMenu,
  renderProjects,
  renderProject,
  renderPrompt,
  renderError,
  renderClosed,
  sessionLink,
};
