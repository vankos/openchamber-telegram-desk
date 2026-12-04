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
} = require('./format');
const { sanitizeField } = require('./forms');

const MENU_TTL_MS = 30 * 60 * 1000;
const PAGE_SIZE = 8;
const NOW_LIMIT = 6;
const QUESTIONS_LIMIT = 8;
const QUEUE_LIMIT = 6;
const CREW_LIMIT = 6;
const PULSE_LIMIT = 6;
const POLICY_LIMIT = 12;

const number = (value) => (Number.isFinite(Number(value)) ? Number(value) : 0);

const result = (lines) => {
  const html = clipHtmlSafe(lines.filter((line) => line !== null && line !== undefined && line !== '').join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const button = (label, target) => ({ label: clip(label, 58).trim() || 'Button', target });

const nav = (label, screen) => button(label, { type: 'screen', screen });
const action = (label, name, params, screen) => button(label, { type: 'action', name, params: params ?? {}, screen });
const confirm = (label, { title, text, confirmLabel, name, params, screen }) => nav(label, {
  name: 'confirm',
  title,
  text,
  confirmLabel,
  action: { name, params: params ?? {} },
  screen,
});
const prompt = (label, promptName, screen, back, params = {}) => nav(label, {
  name: 'prompt',
  title: label,
  text: 'Reply to this message with the text to use. The next reply is used once.',
  prompt: { name: promptName, params },
  back: back ?? screen,
});
const url = (label, href) => button(label, { type: 'url', url: href });
const copy = (label, text) => button(label, { type: 'copy', text });

// OpenChamber opens a chat with ?session=<id>. Only an http(s) address is a
// real link; without one the button copies the id instead of pointing at a
// dead URL.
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

const workerSessionActions = (worker, appUrl) => {
  if (!worker?.sessionId || worker.sessionState === 'deleted') return [];
  const link = sessionLink(appUrl, worker.sessionId);
  return [
    ...(link ? [url('↗ Open', link)] : []),
    copy('🆔 Copy id', worker.sessionId),
  ];
};

const closeRow = () => [nav('✖ Close', { name: 'closed' })];
const backRow = (screen = { name: 'main' }) => [nav('⬅ Back', screen), nav('🔄 Refresh', screen)];
const baseRows = (screen = { name: 'main' }) => [backRow(screen), closeRow()];

const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

const shortTitle = (value, max = 30) => clip(oneLine(value) || 'Untitled', max);

const statusIcon = (status) => ({
  idle: '⚪',
  busy: '🟢',
  running: '🟢',
  paused: '⏸',
  failed: '🔴',
  error: '🔴',
  done: '✅',
  queued: '🕒',
  'waiting-approval': '🟠',
  starting: '🟡',
  cancelled: '⚫',
}[status] ?? '⚪');

const questionFields = (ask) => {
  const raw = Array.isArray(ask?.fields) ? ask.fields : [];
  return raw.slice(0, 20).map((field, index) => {
    if (!field || typeof field !== 'object') return null;
    const options = Array.isArray(field.options)
      ? field.options.map((option) => (typeof option === 'string' ? { value: option, label: option } : option))
      : [];
    return sanitizeField({ ...field, options }, index);
  }).filter(Boolean);
};

const simpleQuestion = (ask) => {
  const fields = questionFields(ask);
  if (fields.length !== 1) return null;
  const field = fields[0];
  if (field.type === 'external' || field.type === 'multiselect') return null;
  if (field.type === 'boolean') {
    return {
      field,
      options: [{ value: true, label: 'Yes' }, { value: false, label: 'No' }],
    };
  }
  if (!field.options.length) return null;
  return { field, options: field.options };
};

const askText = (ask) => [ask?.text, ask?.message, ask?.description]
  .filter((value) => typeof value === 'string' && value.trim())
  .map((value) => oneLine(value))
  .join(' ');

const renderMain = ({ status = null, error = null } = {}) => {
  const lines = ['🚪 <b>Chamber Control</b>'];
  if (error) {
    lines.push(`<i>${escapeHtml(error.message || 'Chamber Control is not available.')}</i>`);
    lines.push('Install and enable Chamber Control in OpenChamber, then press Refresh.');
  } else if (status) {
    const inbox = status.inbox ?? {};
    const crew = status.crew ?? {};
    const pulse = status.pulse ?? {};
    lines.push(
      `Now: <b>${number(inbox.open)}</b> open · Questions: <b>${number(inbox.questions)}</b> pending`,
      `Crew: <b>${number(crew.workers)}</b> · Pulse: <b>${number(pulse.open)}</b> · CC v${escapeHtml(oneLine(status.version) || '?')}`,
    );
  } else {
    lines.push('<i>Loading Chamber Control…</i>');
  }
  return {
    ...result(lines),
    buttons: [
      [nav('📥 Now', { name: 'now' }), nav('❓ Questions', { name: 'questions' })],
      [nav('👥 Crew', { name: 'crew' }), nav('📡 Pulse', { name: 'pulse' })],
      [nav('🎯 Lead', { name: 'lead' })],
      [nav('🔄 Refresh', { name: 'main' }), ...closeRow()],
    ],
  };
};

const renderNow = ({ items = [], notice = null } = {}) => {
  const open = items.filter((item) => item?.status === 'open');
  const questions = open.filter((item) => item.kind === 'question').length;
  const permissions = open.filter((item) => item.kind === 'permission').length;
  const lines = [
    '📥 <b>Now</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `${open.length} open · ${questions} question${questions === 1 ? '' : 's'} · ${permissions} permission${permissions === 1 ? '' : 's'}`,
  ];
  if (!open.length) lines.push('Nothing is waiting for you.');
  for (const item of open.slice(0, NOW_LIMIT)) {
    const icon = item.kind === 'permission' ? '🔐' : '❓';
    lines.push(`${icon} <b>${escapeHtml(shortTitle(item.title || item.ask?.title || 'Question', 80))}</b>`);
    if (item.sessionTitle) lines.push(`   <i>${escapeHtml(sessionTitle(item.sessionTitle, item.sessionId))}</i>`);
  }
  if (open.length > NOW_LIMIT) lines.push(`<i>${open.length - NOW_LIMIT} more in OpenChamber.</i>`);
  const rows = open.slice(0, NOW_LIMIT).map((item) => [
    nav(`${item.kind === 'permission' ? '🔐' : '❓'} ${shortTitle(item.title || item.ask?.title || 'Question')}`, {
      name: 'item',
      id: item.id,
    }),
  ]);
  rows.push(backRow({ name: 'main' }), closeRow());
  return { ...result(lines), buttons: rows };
};

const renderQuestions = ({ items = [], notice = null } = {}) => {
  const open = items.filter((item) => item?.status === 'open' && item.kind === 'question');
  const lines = [
    '❓ <b>Questions</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `${open.length} pending question${open.length === 1 ? '' : 's'}`,
  ];
  if (!open.length) lines.push('No pending questions. Questions escalated by the lead session appear here.');
  for (const item of open.slice(0, QUESTIONS_LIMIT)) {
    lines.push(`❓ <b>${escapeHtml(shortTitle(item.title || item.ask?.title || 'Question', 80))}</b>`);
    if (item.sessionTitle) lines.push(`   <i>${escapeHtml(sessionTitle(item.sessionTitle, item.sessionId))}</i>`);
  }
  if (open.length > QUESTIONS_LIMIT) lines.push(`<i>${open.length - QUESTIONS_LIMIT} more in OpenChamber.</i>`);
  const rows = open.slice(0, QUESTIONS_LIMIT).map((item) => [
    nav(`❓ ${shortTitle(item.title || item.ask?.title || 'Question')}`, { name: 'question', id: item.id }),
  ]);
  rows.push(backRow({ name: 'main' }), closeRow());
  return { ...result(lines), buttons: rows };
};

const renderItem = ({ item, appUrl = null, notice = null, back = { name: 'now' }, screen = null } = {}) => {
  const detailScreen = screen ?? { name: 'item', id: item?.id };
  if (!item) {
    return renderError({
      title: 'Item not found',
      message: 'This item is no longer open or was handled elsewhere.',
      retryScreen: back,
      back,
    });
  }
  const lines = [];
  const rows = [];
  const isPermission = item.kind === 'permission';
  if (isPermission) {
    lines.push('🔐 <b>Permission request</b>');
    lines.push(notice ? `<i>${escapeHtml(notice)}</i>` : null);
    if (item.sessionTitle) lines.push(`<i>${escapeHtml(sessionTitle(item.sessionTitle, item.sessionId))}</i>`);
    lines.push(`Action: <b>${escapeHtml(item.action || 'unknown')}</b>`);
    if (item.resources?.length) lines.push(`Resources: ${escapeHtml(item.resources.slice(0, 5).join(', '))}`);
    if (item.message) lines.push(`<i>${escapeHtml(clip(item.message, 1200))}</i>`);
    rows.push([
      action('✅ Allow once', 'inbox.answer', { id: item.id, decision: 'allow' }, back),
      action('⛔ Deny', 'inbox.answer', { id: item.id, decision: 'deny' }, back),
    ]);
    rows.push([action('💤 Snooze 15m', 'inbox.snooze', { id: item.id }, back)]);
  } else {
    const ask = item.ask ?? {};
    const page = ask.kind === 'page' || item.formId === null;
    const simple = page ? null : simpleQuestion(ask);
    lines.push(page ? '❓ <b>Page question</b>' : '❓ <b>Question</b>');
    lines.push(notice ? `<i>${escapeHtml(notice)}</i>` : null);
    if (item.sessionTitle) lines.push(`<i>${escapeHtml(sessionTitle(item.sessionTitle, item.sessionId))}</i>`);
    lines.push(`<b>${escapeHtml(shortTitle(ask.title || item.title || 'Question', 300))}</b>`);
    const questionText = askText(ask);
    if (questionText) lines.push(escapeHtml(clip(questionText, 1500)));
    if (page) {
      lines.push('<i>Answer with a text reply, or open it in OpenChamber.</i>');
    } else {
      const fields = questionFields(ask);
      if (fields.length) {
        for (const field of fields.slice(0, 12)) {
          const options = field.type === 'boolean'
            ? 'Yes / No'
            : field.options.length
              ? field.options.slice(0, 8).map((option) => option.label).join(' / ')
              : 'text';
          lines.push(`• <b>${escapeHtml(shortTitle(field.title, 120))}</b>: <i>${escapeHtml(clip(options, 240))}</i>`);
        }
      }
      if (simple) {
        lines.push('', '<i>Choose an answer below.</i>');
        for (const option of simple.options.slice(0, 10)) {
          rows.push([
            action(`✅ ${shortTitle(option.label, 48)}`, 'inbox.answer', {
              id: item.id,
              values: { [simple.field.key]: option.value },
            }, back),
          ]);
        }
      } else {
        lines.push('<i>This form has several fields or free text. Complete it in OpenChamber.</i>');
      }
    }
    if (page) {
      rows.push([
        prompt('✍️ Answer with text', 'inbox.text', back, detailScreen, { id: item.id, returnTo: back }),
      ]);
    }
    if (appUrl) rows.push([url('↗ Open OpenChamber', appUrl)]);
    else rows.push([nav('↗ Where to answer', { name: 'open', back: detailScreen })]);
    rows.push([action('💤 Snooze 15m', 'inbox.snooze', { id: item.id }, back)]);
  }
  rows.push([nav('⬅ Back', back), nav('🔄 Refresh', detailScreen)], closeRow());
  return { ...result(lines), buttons: rows };
};

const renderOpenHelp = ({ back = null } = {}) => {
  const lines = [
    '↗ <b>Open OpenChamber</b>',
    'Open Chamber Control in OpenChamber on the machine running Telegram Desk to answer this one.',
    '<i>The menu could not discover the local OpenChamber address from the service.</i>',
  ];
  return {
    ...result(lines),
    buttons: [[nav('⬅ Back', back ?? { name: 'main' })], closeRow()],
  };
};

const renderQueue = ({ tasks = [], queue = {}, notice = null } = {}) => {
  const lines = [
    '🧵 <b>Queue</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `${queue.paused ? '⏸ Paused' : '▶️ Running'} · max ${number(queue.maxActive)} active`,
    `${number(queue.active)} active · ${number(queue.queued)} queued · ${number(queue.waitingApproval)} waiting approval`,
    `${number(queue.done)} done · ${number(queue.failed)} failed`,
  ];
  if (!tasks.length) lines.push('The task queue is empty.');
  for (const task of tasks.slice(0, QUEUE_LIMIT)) {
    lines.push(`${statusIcon(task.status)} <b>${escapeHtml(shortTitle(task.title, 90))}</b> · ${escapeHtml(task.status || 'queued')}`);
    if (task.priority) lines.push(`   priority ${number(task.priority)}`);
  }
  if (tasks.length > QUEUE_LIMIT) lines.push(`<i>${tasks.length - QUEUE_LIMIT} more in OpenChamber.</i>`);
  const rows = tasks.slice(0, QUEUE_LIMIT).map((task) => [
    nav(`${statusIcon(task.status)} ${shortTitle(task.title)} · ${task.status || 'queued'}`, { name: 'task', id: task.id }),
  ]);
  rows.push([
    action(queue.paused ? '▶️ Resume' : '⏸ Pause', queue.paused ? 'queue.resume' : 'queue.pause', {}, { name: 'queue' }),
  ]);
  rows.push(backRow({ name: 'main' }), closeRow());
  return { ...result(lines), buttons: rows };
};

const renderTask = ({ task, notice = null } = {}) => {
  if (!task) {
    return renderError({
      title: 'Task not found',
      message: 'This task is no longer in the queue.',
      retryScreen: { name: 'queue' },
    });
  }
  const lines = [
    '🧵 <b>Task</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `<b>${escapeHtml(shortTitle(task.title, 300))}</b>`,
    `Status: <b>${escapeHtml(task.status || 'queued')}</b> · priority ${number(task.priority)} · attempts ${number(task.attempts)}`,
  ];
  if (task.risk === 'high') lines.push('Risk: <b>high</b>');
  if (task.directory) lines.push(`Directory: ${escapeHtml(clip(task.directory, 300))}`);
  if (task.prompt) lines.push('', `<i>${escapeHtml(clip(task.prompt, 700))}</i>`);
  if (task.error) lines.push('', `⚠️ ${escapeHtml(clip(task.error, 500))}`);
  if (task.result) lines.push('', `✅ ${escapeHtml(clip(task.result, 500))}`);
  const rows = [];
  const status = task.status;
  if (status === 'waiting-approval') {
    rows.push([action('✅ Approve', 'task.approve', { id: task.id }, { name: 'queue' })]);
  }
  if (['failed', 'cancelled', 'done'].includes(status)) {
    rows.push([action('🔁 Retry', 'task.retry', { id: task.id }, { name: 'queue' })]);
  }
  if (['queued', 'running', 'starting', 'waiting-approval'].includes(status)) {
    rows.push([
      confirm('⛔ Cancel task', {
        title: 'Cancel this task?',
        text: `Cancelling stops the task${status === 'running' ? ' and its running turn' : ''}. This cannot be undone from Telegram.`,
        confirmLabel: '⛔ Cancel task',
        name: 'task.cancel',
        params: { id: task.id },
        screen: { name: 'queue' },
      }),
    ]);
  }
  rows.push([nav('⬅ Back', { name: 'queue' }), nav('🔄 Refresh', { name: 'task', id: task.id })], closeRow());
  return { ...result(lines), buttons: rows };
};

const renderCrew = ({ workers = [], summary = {}, notice = null, appUrl = null } = {}) => {
  const lines = [
    '👥 <b>Crew</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `${number(summary.workers ?? workers.length)} workers · ${number(summary.busy)} busy · ${number(summary.idle)} idle · ${number(summary.paused)} paused`,
  ];
  if (!workers.length) lines.push('No crew workers yet.');
  for (const worker of workers.slice(0, CREW_LIMIT)) {
    lines.push(`${statusIcon(worker.status)} <b>${escapeHtml(shortTitle(worker.name || worker.id, 60))}</b> · ${escapeHtml(worker.profession || worker.status || 'worker')}`);
    const load = worker.load ?? {};
    lines.push(`   ${number(load.active)} active · ${number(load.queued)} queued · ${number(load.done)} done`);
  }
  if (workers.length > CREW_LIMIT) lines.push(`<i>${workers.length - CREW_LIMIT} more in OpenChamber.</i>`);
  const rows = workers.slice(0, CREW_LIMIT).map((worker) => {
    const [open] = workerSessionActions(worker, appUrl);
    const name = nav(`${statusIcon(worker.status)} ${shortTitle(worker.name || worker.id)} · ${worker.status || 'idle'}`, {
      name: 'worker',
      id: worker.id,
    });
    return open ? [name, open] : [name];
  });
  rows.push(backRow({ name: 'main' }), closeRow());
  return { ...result(lines), buttons: rows };
};

const renderWorker = ({ worker, notice = null, appUrl = null } = {}) => {
  if (!worker) {
    return renderError({
      title: 'Worker not found',
      message: 'This worker is no longer in the crew registry.',
      retryScreen: { name: 'crew' },
    });
  }
  const load = worker.load ?? {};
  const lines = [
    '👤 <b>Crew worker</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `<b>${escapeHtml(shortTitle(worker.name || worker.id, 120))}</b>`,
    `${escapeHtml(worker.profession || 'Worker')} · ${statusIcon(worker.status)} <b>${escapeHtml(worker.status || 'idle')}</b>`,
    `Load: ${number(load.active)} active · ${number(load.queued)} queued · ${number(load.done)} done · ${number(load.failed)} failed`,
  ];
  if (worker.sessionId) lines.push(`Session: <code>${escapeHtml(worker.sessionId)}</code>`);
  if (worker.model) lines.push(`Model: ${escapeHtml(worker.model)}`);
  if (worker.directory) lines.push(`Directory: ${escapeHtml(clip(worker.directory, 300))}`);
  if (worker.paused && worker.pausedReason) lines.push(`Paused: <i>${escapeHtml(clip(worker.pausedReason, 300))}</i>`);
  const report = worker.lastReport;
  if (report?.summary || report?.text) {
    lines.push('', '<b>Last report</b>', escapeHtml(clip(report.summary || report.text, 600)));
  } else {
    lines.push('', '<i>No report yet.</i>');
  }
  const rows = [
    [action(worker.paused ? '▶️ Resume' : '⏸ Pause', worker.paused ? 'worker.resume' : 'worker.pause', { id: worker.id }, {
      name: 'worker',
      id: worker.id,
    })],
  ];
  if (worker.sessionState === 'deleted') {
    lines.push('', '<i>This worker session was deleted. Pause and resume are not available.</i>');
    rows.length = 0;
  }
  const sessionActions = workerSessionActions(worker, appUrl);
  if (sessionActions.length) rows.unshift(sessionActions);
  if (report) rows.push([nav('📄 Report', { name: 'report', id: worker.id })]);
  const busy = number(load.active) + number(load.queued) > 0;
  rows.push([
    confirm('🗑 Remove', {
      title: 'Remove this worker?',
      text: 'This removes the worker from the Crew registry only. Its OpenChamber session, brief and notes stay. It never deletes a session.',
      confirmLabel: '🗑 Remove worker',
      name: 'worker.remove',
      params: { id: worker.id },
      screen: { name: 'crew' },
    }),
  ]);
  if (busy) {
    rows.push([
      confirm('🗑 Remove (force)', {
        title: 'Force-remove this worker?',
        text: 'This removes the worker from the registry and cancels its running and queued crew tasks. Its OpenChamber session, brief and notes stay; the session is not stopped or deleted.',
        confirmLabel: '🗑 Force remove',
        name: 'worker.remove',
        params: { id: worker.id, force: true },
        screen: { name: 'crew' },
      }),
    ]);
  }
  rows.push([nav('⬅ Back', { name: 'crew' }), nav('🔄 Refresh', { name: 'worker', id: worker.id })], closeRow());
  return { ...result(lines), buttons: rows };
};

const renderReport = ({ worker } = {}) => {
  if (!worker) {
    return renderError({
      title: 'Report not found',
      message: 'This worker is no longer in the crew registry.',
      retryScreen: { name: 'crew' },
    });
  }
  const report = worker.lastReport;
  const lines = [
    '📄 <b>Worker report</b>',
    `<b>${escapeHtml(shortTitle(worker.name || worker.id, 120))}</b>`,
  ];
  if (report) {
    if (report.title) lines.push(`Task: ${escapeHtml(clip(report.title, 200))}`);
    if (report.outcome) lines.push(`Outcome: <b>${escapeHtml(report.outcome)}</b>`);
    lines.push('', escapeHtml(clip(report.text || report.summary || 'No report text.', 2800)));
  } else {
    lines.push('', '<i>No report yet.</i>');
  }
  return {
    ...result(lines),
    buttons: [
      [nav('⬅ Back', { name: 'worker', id: worker.id }), nav('🔄 Refresh', { name: 'report', id: worker.id })],
      closeRow(),
    ],
  };
};

const LEAD_LIMIT = 6;
const LEAD_TEXT = 300;

const leadDigestSection = (lines, title, items, empty) => {
  lines.push('', `<b>${escapeHtml(title)}</b>`);
  if (!items.length) {
    lines.push(`<i>${escapeHtml(empty)}</i>`);
    return;
  }
  for (const item of items.slice(0, LEAD_LIMIT)) lines.push(`• ${escapeHtml(clip(item, LEAD_TEXT))}`);
  if (items.length > LEAD_LIMIT) lines.push(`<i>${items.length - LEAD_LIMIT} more in OpenChamber.</i>`);
};

const renderLead = ({ lead = null, leads = [], appUrl = null, notice = null } = {}) => {
  const lines = ['🎯 <b>Lead Desk</b>', notice ? `<i>${escapeHtml(notice)}</i>` : null];
  if (!lead) {
    lines.push('', 'No lead digest found yet. Open a lead session and write its digest from the header menu.');
  } else {
    lines.push(
      `<b>${escapeHtml(shortTitle(lead.title, 120))}</b>${lead.isMain ? ' · main lead' : ''}`,
      `<i>${escapeHtml(lead.sessionId)}${lead.digest?.updatedAt ? ` · digest ${escapeHtml(formatRelative(lead.digest.updatedAt))}` : ''}</i>`,
    );
    const digest = lead.digest || {};
    if (Array.isArray(digest.needsYou) && digest.needsYou.length) {
      leadDigestSection(lines, 'Needs you', digest.needsYou, '');
    }
    leadDigestSection(lines, 'Suggestions', Array.isArray(digest.suggestions) ? digest.suggestions : [], 'No suggestions right now.');
    leadDigestSection(lines, 'New since your last message', Array.isArray(digest.news) ? digest.news : [], 'Nothing new since your last message.');
    leadDigestSection(lines, 'Now', Array.isArray(digest.now) ? digest.now : [], 'The lead has not written a now list yet.');
  }
  const rows = [];
  if (lead) {
    const link = sessionLink(appUrl, lead.sessionId);
    const openAction = link ? url('↗ Open lead', link) : copy('🆔 Copy id', lead.sessionId);
    rows.push([openAction, nav('🔄 Refresh', { name: 'lead' })]);
  } else {
    rows.push([nav('🔄 Refresh', { name: 'lead' })]);
  }
  const others = leads
    .filter((entry) => entry && !entry.selected && entry.sessionId !== lead?.sessionId)
    .slice(0, 3);
  for (const other of others) {
    rows.push([
      action(`Use: ${shortTitle(other.title, 28)}`, 'lead.select', { sessionId: other.sessionId }, { name: 'lead' }),
    ]);
  }
  rows.push([nav('⬅ Back', { name: 'main' })], closeRow());
  return { ...result(lines), buttons: rows };
};

const renderPulse = ({ alerts = [], notice = null } = {}) => {
  const open = alerts.filter((alert) => alert?.status === 'open' || alert?.status === 'snoozed');
  const lines = [
    '📡 <b>Pulse</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `${open.length} open alert${open.length === 1 ? '' : 's'}`,
  ];
  if (!open.length) lines.push('No alerts. The watchdog is quiet.');
  for (const alert of open.slice(0, PULSE_LIMIT)) {
    lines.push(`${statusIcon(alert.status)} <b>${escapeHtml(shortTitle(alert.kind || 'alert', 40))}</b> · ${escapeHtml(shortTitle(alert.sessionTitle || alert.sessionId, 60))}`);
    if (alert.reason) lines.push(`   <i>${escapeHtml(clip(alert.reason, 240))}</i>`);
  }
  if (open.length > PULSE_LIMIT) lines.push(`<i>${open.length - PULSE_LIMIT} more in OpenChamber.</i>`);
  const rows = open.slice(0, PULSE_LIMIT).map((alert) => [
    nav(`${statusIcon(alert.status)} ${shortTitle(alert.kind || 'alert')} · ${shortTitle(alert.sessionTitle || alert.sessionId)}`, {
      name: 'alert',
      id: alert.id,
    }),
  ]);
  rows.push(backRow({ name: 'main' }), closeRow());
  return { ...result(lines), buttons: rows };
};

const renderAlert = ({ alert, notice = null } = {}) => {
  if (!alert) {
    return renderError({
      title: 'Alert not found',
      message: 'This alert was already resolved.',
      retryScreen: { name: 'pulse' },
    });
  }
  const lines = [
    '📡 <b>Pulse alert</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `<b>${escapeHtml(shortTitle(alert.kind || 'alert', 120))}</b> · ${escapeHtml(alert.status || 'open')}`,
    `Session: <i>${escapeHtml(sessionTitle(alert.sessionTitle, alert.sessionId))}</i>`,
  ];
  if (alert.reason) lines.push(`Reason: ${escapeHtml(clip(alert.reason, 800))}`);
  if (alert.advice) lines.push(`Advice: <i>${escapeHtml(clip(alert.advice, 800))}</i>`);
  const rows = [];
  if (alert.sessionId) {
    rows.push([
      confirm('⛔ Stop', {
        title: 'Stop this turn?',
        text: `This stops the running turn in ${sessionTitle(alert.sessionTitle, alert.sessionId)}. It does not undo changes.`,
        confirmLabel: '⛔ Stop turn',
        name: 'pulse.stop',
        params: { sessionId: alert.sessionId },
        screen: { name: 'pulse' },
      }),
      action('🔁 Retry', 'pulse.retry', { sessionId: alert.sessionId }, { name: 'pulse' }),
    ]);
    rows.push([prompt('✉️ Send', 'pulse.send', { name: 'alert', id: alert.id }, { name: 'alert', id: alert.id }, {
      alertId: alert.id,
      sessionId: alert.sessionId,
    })]);
  }
  rows.push([
    action('💤 Snooze 15m', 'pulse.snooze', { id: alert.id }, { name: 'pulse' }),
    action('✅ Resolve', 'pulse.resolve', { id: alert.id }, { name: 'pulse' }),
  ]);
  rows.push([nav('⬅ Back', { name: 'pulse' }), nav('🔄 Refresh', { name: 'alert', id: alert.id })], closeRow());
  return { ...result(lines), buttons: rows };
};

const renderLedger = ({ items = [], page = 0, q = '', notice = null } = {}) => {
  const pages = Math.max(1, Math.ceil(items.length / PAGE_SIZE));
  const current = Math.min(Math.max(0, page), pages - 1);
  const slice = items.slice(current * PAGE_SIZE, current * PAGE_SIZE + PAGE_SIZE);
  const lines = [
    '📜 <b>Ledger</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    q ? `Query: <i>${escapeHtml(clip(q, 200))}</i>` : 'Recent events',
    `Page ${current + 1}/${pages} · ${items.length} event${items.length === 1 ? '' : 's'}`,
  ];
  if (!slice.length) lines.push('No events found.');
  for (const event of slice) {
    lines.push(`${escapeHtml(formatRelative(event.at))} · <b>${escapeHtml(shortTitle(event.type || 'event', 60))}</b>`);
    if (event.sessionTitle || event.sessionId) lines.push(`   <i>${escapeHtml(sessionTitle(event.sessionTitle, event.sessionId))}</i>`);
    if (event.summary) lines.push(`   ${escapeHtml(clip(event.summary, 220))}`);
  }
  const rows = [];
  const paging = [];
  if (current > 0) paging.push(nav('⬅ Previous', { name: 'ledger', page: current - 1, q }));
  if (current + 1 < pages) paging.push(nav('Next ➡', { name: 'ledger', page: current + 1, q }));
  if (paging.length) rows.push(paging);
  rows.push([
    prompt('🔎 Search', 'ledger.search', { name: 'ledger', page: 0, q }, { name: 'ledger', page: 0, q }),
    ...(q ? [nav('Clear search', { name: 'ledger', page: 0, q: '' })] : []),
  ]);
  rows.push([
    nav('⬅ Back', { name: 'main' }),
    nav('🔄 Refresh', { name: 'ledger', page: current, q }),
  ], closeRow());
  return { ...result(lines), buttons: rows };
};

const FIND_LIMIT = 5;

const findTerms = (query) => String(query ?? '').toLowerCase().split(/\s+/).filter(Boolean);

const findScore = (text, terms) => {
  const haystack = String(text ?? '').toLowerCase();
  return terms.reduce((score, term) => score + (haystack.includes(term) ? 1 : 0), 0);
};

const loadFindGroups = async (cc, q) => {
  const terms = findTerms(q);
  const localRank = (items, textOf, atOf) => items
    .map((item) => ({ item, score: findScore(textOf(item), terms), at: number(atOf(item)) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || right.at - left.at)
    .slice(0, FIND_LIMIT)
    .map((entry) => entry.item);
  const group = async (source, label, icon, read, normalize) => {
    try {
      const data = await read();
      return { source, label, icon, ok: true, items: normalize(data).slice(0, FIND_LIMIT), error: null };
    } catch (error) {
      return {
        source,
        label,
        icon,
        ok: false,
        items: [],
        error: safeError(error).message ?? 'source unavailable',
      };
    }
  };

  return Promise.all([
    group('sessions', 'Sessions', '🧭', () => cc.search(q, 10), (data) => (data?.sessions ?? []).map((entry) => ({
      title: entry.sessionTitle || entry.title || entry.sessionId,
      meta: `score ${number(entry.score)}`,
      detail: entry.matches?.[0]?.summary || entry.snippet,
    }))),
    group('inbox', 'Inbox', '📥', () => cc.inbox({ all: true }), (data) => localRank(
      data?.items ?? [],
      (item) => [
        item.title,
        item.sessionTitle,
        item.message,
        item.action,
        item.ask?.title,
        Array.isArray(item.resources) ? item.resources.join(' ') : '',
      ].filter(Boolean).join(' '),
      (item) => item.createdAt,
    ).map((item) => ({
      title: item.title || item.ask?.title || item.action || 'Inbox item',
      meta: `${item.kind || 'item'} · ${item.status || 'open'}`,
      detail: item.sessionTitle,
    }))),
    group('tasks', 'Tasks', '🧵', () => cc.tasks(), (data) => localRank(
      data?.tasks ?? [],
      (task) => [task.title, task.prompt, task.error, task.result, task.directory, task.status].filter(Boolean).join(' '),
      (task) => task.finishedAt || task.startedAt || task.createdAt,
    ).map((task) => ({
      title: task.title || task.id,
      meta: `${task.status || 'queued'}${task.priority ? ` · priority ${number(task.priority)}` : ''}`,
      detail: task.error || task.result,
    }))),
    group('ledger', 'Ledger', '📜', () => cc.ledger({ q, limit: 20 }), (data) => (data?.items ?? []).slice(0, FIND_LIMIT).map((item) => ({
      title: item.summary || item.type || 'event',
      meta: `${formatRelative(item.at)} · ${item.type || 'event'}`,
      detail: item.sessionTitle || item.sessionId,
    }))),
  ]);
};

const renderFind = ({ q = '', groups = null, results = [], notice = null } = {}) => {
  const lines = [
    '🔎 <b>Find</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    q ? `Query: <i>${escapeHtml(clip(q, 240))}</i>` : 'Search sessions, inbox, tasks and the ledger.',
  ];
  if (!q) {
    lines.push('', 'Press Search and reply to the prompt with a query. The next reply is used once.');
  } else {
    const list = groups ?? [{
      source: 'sessions',
      label: 'Sessions',
      icon: '🧭',
      ok: true,
      items: results.map((entry) => ({
        title: entry.sessionTitle || entry.title || entry.sessionId,
        meta: `score ${number(entry.score)}`,
        detail: entry.matches?.[0]?.summary || entry.snippet,
      })),
      error: null,
    }];
    const found = list.reduce((sum, entry) => sum + entry.items.length, 0);
    const unavailable = list.filter((entry) => !entry.ok);
    if (!found && !unavailable.length) {
      lines.push('', 'No matches across sessions, inbox, tasks or the ledger.');
    } else if (!found) {
      lines.push('', '<i>No results from the available sources.</i>');
    }
    if (unavailable.length) {
      lines.push(`<i>${unavailable.length} source${unavailable.length === 1 ? '' : 's'} unavailable; showing the rest.</i>`);
    }
    for (const entry of list) {
      lines.push('', `<b>${entry.icon} ${escapeHtml(entry.label)}</b>`);
      if (!entry.ok) {
        lines.push(`⚠️ <i>${escapeHtml(entry.label)} unavailable: ${escapeHtml(clip(entry.error || 'source unavailable', 180))}</i>`);
        continue;
      }
      if (!entry.items.length) {
        lines.push(`<i>No matches in ${escapeHtml(entry.label.toLowerCase())}.</i>`);
        continue;
      }
      for (const item of entry.items) {
        lines.push(`• <b>${escapeHtml(shortTitle(item.title, 90))}</b> · ${escapeHtml(clip(item.meta || '', 60))}`);
        if (item.detail) lines.push(`   ${escapeHtml(clip(item.detail, 220))}`);
      }
    }
  }
  const rows = [];
  if (q) {
    rows.push([
      prompt('🔎 New search', 'find.search', { name: 'find' }, { name: 'find' }),
      nav('🔄 Refresh', { name: 'find', q }),
    ]);
  } else {
    rows.push([nav('🔄 Refresh', { name: 'find' }), prompt('🔎 Search', 'find.search', { name: 'find' }, { name: 'find' })]);
  }
  rows.push([nav('⬅ Back', { name: 'main' })], closeRow());
  return { ...result(lines), buttons: rows };
};

const renderAway = ({ away = {}, notice = null } = {}) => {
  const lines = [
    '🌙 <b>Away</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `Away mode: <b>${away.away ? 'on' : 'off'}</b>`,
  ];
  if (away.since) lines.push(`Since: ${escapeHtml(formatRelative(away.since))}`);
  if (away.until) {
    const until = new Date(Number(away.until));
    if (!Number.isNaN(until.getTime())) lines.push(`Until: ${escapeHtml(until.toISOString())}`);
  }
  if (away.note) lines.push(`Note: <i>${escapeHtml(clip(away.note, 500))}</i>`);
  lines.push(
    `Open: <b>${number(away.open)}</b> · questions ${number(away.questions)} · permissions ${number(away.permissions)} · alerts ${number(away.alerts)}`,
  );
  const rows = [
    away.away
      ? [action('☀️ Back', 'away.back', {}, { name: 'away' })]
      : [action('🌙 Go away', 'away.go', {}, { name: 'away' })],
  ];
  rows.push([nav('🔄 Refresh', { name: 'away' }), nav('⬅ Back', { name: 'main' })], closeRow());
  return { ...result(lines), buttons: rows };
};

const renderPolicy = ({ rules = [], notice = null } = {}) => {
  const lines = [
    '🛡 <b>Policy</b>',
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    `${rules.length} rule${rules.length === 1 ? '' : 's'} · read-only here`,
  ];
  if (!rules.length) lines.push('No policy rules. Every permission request asks.');
  for (const rule of rules.slice(0, POLICY_LIMIT)) {
    lines.push(
      `${rule.enabled === false ? '⚫' : '•'} <b>${escapeHtml(rule.decision || 'ask')}</b> · ${escapeHtml(shortTitle(rule.name || rule.action || 'rule', 80))}`,
    );
    const detail = [rule.action, rule.resource, rule.directory ? `dir ${rule.directory}` : ''].filter(Boolean).join(' · ');
    if (detail) lines.push(`   <i>${escapeHtml(clip(detail, 240))}</i>`);
  }
  if (rules.length > POLICY_LIMIT) lines.push(`<i>${rules.length - POLICY_LIMIT} more in OpenChamber.</i>`);
  return {
    ...result(lines),
    buttons: [
      [nav('🔄 Refresh', { name: 'policy' }), nav('⬅ Back', { name: 'main' })],
      closeRow(),
    ],
  };
};

const renderPrompt = ({ title, text, back, notice = null } = {}) => {
  const lines = [
    `⌨️ <b>${escapeHtml(title || 'Input needed')}</b>`,
    notice ? `<i>${escapeHtml(notice)}</i>` : null,
    escapeHtml(text || 'Reply to this message with the text to use.'),
    '<i>The next reply is used once.</i>',
  ];
  return {
    ...result(lines),
    buttons: [[nav('↩ Cancel', back ?? { name: 'main' })], closeRow()],
  };
};

const renderConfirm = ({ title, text, confirmLabel, action: pending, screen } = {}) => {
  const lines = [
    '⚠️ <b>Confirm</b>',
    `<b>${escapeHtml(title || 'Do this?')}</b>`,
    escapeHtml(text || 'This action needs a confirmation.'),
  ];
  return {
    ...result(lines),
    buttons: [
      [
        action(confirmLabel || '✅ Confirm', pending?.name || 'noop', pending?.params ?? {}, screen ?? { name: 'main' }),
        nav('↩ Keep it', screen ?? { name: 'main' }),
      ],
      closeRow(),
    ],
  };
};

const renderError = ({ title = 'Chamber Control', message = 'Something went wrong.', retryScreen = { name: 'main' }, back = { name: 'main' } } = {}) => {
  return {
    ...result([
      '⚠️ <b>' + escapeHtml(title) + '</b>',
      escapeHtml(message),
      '<i>Refresh the section to check the current state.</i>',
    ]),
    buttons: [
      [nav('🔄 Retry', retryScreen), nav('⬅ Back', back)],
      closeRow(),
    ],
  };
};

const renderClosed = () => result(['🚪 <b>Chamber Control</b>', '<i>Menu closed. Use /cc to open it again.</i>']);

const createChamberMenu = ({
  store,
  telegram,
  cc,
  logger = null,
  clock = Date.now,
  appUrl = null,
  ttlMs = MENU_TTL_MS,
  pageSize = PAGE_SIZE,
} = {}) => {
  const log = logger ?? { debug() {}, info() {}, warn() {}, error() {} };
  const ttlFor = () => clock() + ttlMs;

  const storeRef = (ref, payload) => {
    store.addMenuRef(ref, {
      ...payload,
      expiresAt: ttlFor(),
      status: 'pending',
    });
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
      back: screen.back ?? { name: 'main' },
      expiresAt: ttlFor(),
    });
  };

  const clearPrompt = (chatId, messageId) => {
    if (Number.isSafeInteger(messageId)) store.deleteMenuPrompt(chatId, messageId);
  };

  const loadScreen = async (screen, notice = null) => {
    const name = screen?.name ?? 'main';
    if (name === 'main') {
      let status = null;
      let error = null;
      try {
        status = await cc.status();
      } catch (failure) {
        error = safeError(failure);
      }
      return { render: renderMain({ status, error }), screen: { name: 'main' } };
    }
    if (name === 'now') {
      const data = await cc.inbox();
      return { render: renderNow({ items: data?.items ?? [], notice }), screen: { name: 'now' } };
    }
    if (name === 'questions') {
      const data = await cc.inbox({ all: true });
      const items = (data?.items ?? []).filter((entry) => entry?.status === 'open' && entry.kind === 'question');
      return { render: renderQuestions({ items, notice }), screen: { name: 'questions' } };
    }
    if (name === 'item') {
      const data = await cc.inbox({ all: true });
      const item = (data?.items ?? []).find((entry) => entry.id === screen.id);
      const detailScreen = { name: 'item', id: screen.id };
      return {
        render: renderItem({ item, appUrl, notice, back: { name: 'now' }, screen: detailScreen }),
        screen: detailScreen,
      };
    }
    if (name === 'question') {
      const data = await cc.inbox({ all: true });
      const item = (data?.items ?? []).find((entry) => (
        entry.id === screen.id && entry.kind === 'question' && entry.status === 'open'
      ));
      const detailScreen = { name: 'question', id: screen.id };
      return {
        render: renderItem({ item, appUrl, notice, back: { name: 'questions' }, screen: detailScreen }),
        screen: detailScreen,
      };
    }
    if (name === 'queue') {
      const data = await cc.tasks();
      return { render: renderQueue({ tasks: data?.tasks ?? [], queue: data?.queue ?? {}, notice }), screen: { name: 'queue' } };
    }
    if (name === 'task') {
      const data = await cc.tasks();
      const task = (data?.tasks ?? []).find((entry) => entry.id === screen.id);
      return { render: renderTask({ task, notice }), screen: { name: 'task', id: screen.id } };
    }
    if (name === 'crew') {
      const data = await cc.workers();
      return {
        render: renderCrew({ workers: data?.workers ?? [], summary: data?.summary ?? {}, notice, appUrl }),
        screen: { name: 'crew' },
      };
    }
    if (name === 'worker') {
      const data = await cc.worker(screen.id);
      return {
        render: renderWorker({ worker: data?.worker, notice, appUrl }),
        screen: { name: 'worker', id: screen.id },
      };
    }
    if (name === 'report') {
      const data = await cc.worker(screen.id);
      return { render: renderReport({ worker: data?.worker }), screen: { name: 'report', id: screen.id } };
    }
    if (name === 'lead') {
      const data = await cc.lead();
      return {
        render: renderLead({ lead: data?.lead ?? null, leads: data?.leads ?? [], appUrl, notice }),
        screen: { name: 'lead' },
      };
    }
    if (name === 'pulse') {
      const data = await cc.pulse();
      return { render: renderPulse({ alerts: data?.alerts ?? [], notice }), screen: { name: 'pulse' } };
    }
    if (name === 'alert') {
      const data = await cc.pulse();
      const alert = (data?.alerts ?? []).find((entry) => entry.id === screen.id);
      return { render: renderAlert({ alert, notice }), screen: { name: 'alert', id: screen.id } };
    }
    if (name === 'ledger') {
      const data = await cc.ledger({ q: screen.q ?? '', limit: 100 });
      return {
        render: renderLedger({ items: data?.items ?? [], page: screen.page ?? 0, q: screen.q ?? '', notice }),
        screen: { name: 'ledger', page: screen.page ?? 0, q: screen.q ?? '' },
      };
    }
    if (name === 'find') {
      if (!screen.q) {
        return {
          render: renderFind({ q: '' }),
          screen: { name: 'find' },
        };
      }
      const groups = await loadFindGroups(cc, screen.q);
      return {
        render: renderFind({ q: screen.q, groups, notice }),
        screen: { name: 'find', q: screen.q },
      };
    }
    if (name === 'away') {
      const data = await cc.away();
      return { render: renderAway({ away: data?.away ?? {}, notice }), screen: { name: 'away' } };
    }
    if (name === 'policy') {
      const data = await cc.policy();
      return { render: renderPolicy({ rules: data?.rules ?? [], notice }), screen: { name: 'policy' } };
    }
    if (name === 'open') {
      return { render: renderOpenHelp({ back: screen.back }), screen: { name: 'open', back: screen.back } };
    }
    if (name === 'prompt') {
      return {
        render: renderPrompt({ title: screen.title, text: screen.text, back: screen.back }),
        screen: { name: 'prompt', title: screen.title, text: screen.text, prompt: screen.prompt, back: screen.back },
        prompt: { ...screen.prompt, back: screen.back },
      };
    }
    if (name === 'confirm') {
      return {
        render: renderConfirm(screen),
        screen: {
          name: 'confirm',
          title: screen.title,
          text: screen.text,
          confirmLabel: screen.confirmLabel,
          action: screen.action,
          screen: screen.screen,
        },
      };
    }
    if (name === 'closed') {
      return { render: renderClosed(), screen: { name: 'closed' } };
    }
    return {
      render: renderError({ title: 'Unknown menu view', message: 'Open /cc again.', retryScreen: { name: 'main' } }),
      screen: { name: 'main' },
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
      for (const ref of collectRefs(keyboard)) {
        store.updateMenuRef(ref, { messageId: sentId });
      }
      if (screen?.name === 'prompt') setPrompt(chatId, sentId, screen);
    }
    return { messageId: sentId, keyboard };
  };

  const show = async (screen, { chatId, messageId = null, notice = null } = {}) => {
    let loaded;
    try {
      loaded = await loadScreen(screen, notice);
    } catch (error) {
      log.warn('Chamber Control menu load failed', { view: screen?.name ?? 'main', code: error?.code, status: error?.status });
      loaded = {
        render: renderError({
          title: 'Chamber Control is unavailable',
          message: error?.message ?? 'The request failed.',
          retryScreen: screen ?? { name: 'main' },
        }),
        screen: { name: 'main' },
      };
    }
    return editOrSend({ chatId, messageId, render: loaded.render, screen: loaded.screen });
  };

  const runAction = async (pending, { chatId, messageId, screen = { name: 'now' } }) => {
    const name = pending?.name;
    const params = pending?.params ?? {};
    if (name === 'inbox.answer') {
      await cc.answerInbox(params.id, {
        ...(params.decision ? { decision: params.decision } : {}),
        ...(params.values ? { values: params.values } : {}),
      });
      return {
        screen,
        notice: params.decision === 'allow'
          ? 'Allowed once. The agent continues.'
          : params.decision === 'deny'
            ? 'Denied.'
            : 'Answer sent.',
      };
    }
    if (name === 'inbox.snooze') {
      await cc.snoozeInbox(params.id, 15);
      return { screen, notice: 'Snoozed for 15 minutes.' };
    }
    if (name === 'inbox.text') {
      await cc.answerInbox(params.id, { text: params.text });
      return { screen: { name: 'now' }, notice: 'Answer sent.' };
    }
    if (name === 'queue.pause') {
      await cc.queuePause('Paused from Telegram');
      return { screen: { name: 'queue' }, notice: 'Queue paused.' };
    }
    if (name === 'queue.resume') {
      await cc.queueResume();
      return { screen: { name: 'queue' }, notice: 'Queue resumed.' };
    }
    if (name === 'task.approve') {
      await cc.approveTask(params.id);
      return { screen: { name: 'queue' }, notice: 'Task approved.' };
    }
    if (name === 'task.retry') {
      await cc.retryTask(params.id);
      return { screen: { name: 'queue' }, notice: 'Task requeued.' };
    }
    if (name === 'task.cancel') {
      await cc.cancelTask(params.id);
      return { screen: { name: 'queue' }, notice: 'Task cancelled.' };
    }
    if (name === 'worker.pause') {
      await cc.pauseWorker(params.id, 'Paused from Telegram');
      return { screen: { name: 'worker', id: params.id }, notice: 'Worker paused for new tasks.' };
    }
    if (name === 'worker.resume') {
      await cc.resumeWorker(params.id);
      return { screen: { name: 'worker', id: params.id }, notice: 'Worker resumed.' };
    }
    if (name === 'worker.remove') {
      await cc.removeWorker(params.id, params.force === true);
      return { screen: { name: 'crew' }, notice: 'Worker removed from the registry. Its session was kept.' };
    }
    if (name === 'lead.select') {
      const data = await cc.setLead(params.sessionId);
      return {
        screen: { name: 'lead' },
        notice: `Lead switched to ${data?.lead?.title || params.sessionId}.`,
      };
    }
    if (name === 'pulse.stop') {
      await cc.pulseAction({ action: 'stop', sessionId: params.sessionId });
      return { screen: { name: 'pulse' }, notice: 'Stop sent to the session.' };
    }
    if (name === 'pulse.retry') {
      await cc.pulseAction({ action: 'retry', sessionId: params.sessionId });
      return { screen: { name: 'pulse' }, notice: 'Retry sent to the session.' };
    }
    if (name === 'pulse.snooze') {
      const data = await cc.snoozeAlert(params.id, 15);
      return { screen: { name: 'pulse' }, notice: data?.alert ? 'Alert snoozed for 15 minutes.' : 'Alert was already handled.' };
    }
    if (name === 'pulse.resolve') {
      const data = await cc.resolveAlert(params.id);
      return { screen: { name: 'pulse' }, notice: data?.alert ? 'Alert resolved.' : 'Alert was already handled.' };
    }
    if (name === 'away.go') {
      await cc.goAway('');
      return { screen: { name: 'away' }, notice: 'Away mode is on. Decisions are held.' };
    }
    if (name === 'away.back') {
      const data = await cc.comeBack();
      const summary = data?.summary ?? {};
      return {
        screen: { name: 'away' },
        notice: `Welcome back. ${number(summary.open)} open item${number(summary.open) === 1 ? '' : 's'}, ${number(summary.alerts)} alert${number(summary.alerts) === 1 ? '' : 's'}.`,
      };
    }
    return { screen: { name: 'main' }, notice: 'Nothing to do.' };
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
        await show(entry.screen ?? { name: 'main' }, { chatId, messageId });
        return { ok: true };
      } catch (error) {
        log.warn('Chamber Control menu view failed', { code: error?.code });
        return { ok: false };
      }
    }

    const pending = entry.action;
    // Mark the ref before the network call. A crash or a retried press must not
    // fire a terminal action twice; the user can refresh the section for state.
    store.updateMenuRef(ref, { status: 'started', startedAt: clock() });
    await store.flush();
    let outcome;
    try {
      outcome = await runAction(pending, { chatId, messageId, screen: entry.screen ?? { name: 'now' } });
    } catch (error) {
      store.updateMenuRef(ref, { status: 'done', finishedAt: clock(), outcome: 'error' });
      log.warn('Chamber Control menu action failed', { action: pending?.name, code: error?.code, status: error?.status });
      const failure = safeError(error);
      try {
        await editOrSend({
          chatId,
          messageId,
          render: renderError({
            title: 'Action failed',
            message: failure.message ?? 'The action failed.',
            retryScreen: entry.screen ?? { name: 'main' },
          }),
          screen: { name: 'main' },
        });
      } catch (editError) {
        log.debug('Could not show the menu error card', { code: editError?.code });
      }
      await store.flush();
      return { ok: false, error: failure.message };
    }
    store.updateMenuRef(ref, { status: 'done', finishedAt: clock(), outcome: 'ok' });
    await show(outcome.screen ?? entry.screen ?? { name: 'main' }, { chatId, messageId, notice: outcome.notice });
    await store.flush();
    return { ok: true };
  };

  const open = async ({ chatId, screen = { name: 'main' } }) => {
    try {
      const shown = await show(screen, { chatId });
      return { ok: true, messageId: shown.messageId };
    } catch (error) {
      log.warn('Could not open the Chamber Control menu', { code: error?.code });
      return { ok: false, error: safeError(error).message ?? 'Could not open the menu.' };
    }
  };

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
            message: 'Open the menu again and start a new prompt.',
            retryScreen: { name: 'main' },
          }),
          screen: { name: 'main' },
        });
      } catch (error) {
        log.debug('Could not show an expired prompt', { code: error?.code });
      }
      return true;
    }
    store.deleteMenuPrompt(chatId, messageId);
    const query = String(text ?? '').trim();
    if (!query) {
      try {
        await editOrSend({
          chatId,
          messageId,
          render: renderError({
            title: 'Empty input',
            message: 'Reply with some text to use.',
            retryScreen: entry.back ?? { name: 'main' },
          }),
          screen: entry.back ?? { name: 'main' },
        });
      } catch (error) {
        log.debug('Could not show an empty prompt', { code: error?.code });
      }
      return true;
    }
    try {
      if (entry.name === 'find.search') {
        await show({ name: 'find', q: query }, { chatId, messageId });
        return true;
      }
      if (entry.name === 'ledger.search') {
        await show({ name: 'ledger', page: 0, q: query }, { chatId, messageId });
        return true;
      }
      if (entry.name === 'inbox.text') {
        await cc.answerInbox(entry.params?.id, { text: query });
        const returnTo = entry.params?.returnTo && typeof entry.params.returnTo === 'object'
          ? entry.params.returnTo
          : { name: 'now' };
        await show(returnTo, { chatId, messageId, notice: 'Answer sent.' });
        return true;
      }
      if (entry.name === 'pulse.send') {
        const params = entry.params ?? {};
        await cc.pulseAction({ action: 'send', sessionId: params.sessionId, text: query });
        await show({ name: 'alert', id: params.alertId }, { chatId, messageId, notice: 'Message sent.' });
        return true;
      }
      await show(entry.back ?? { name: 'main' }, { chatId, messageId });
      return true;
    } catch (error) {
      log.warn('Chamber Control prompt action failed', { prompt: entry.name, code: error?.code, status: error?.status });
      const failure = safeError(error);
      try {
        await editOrSend({
          chatId,
          messageId,
          render: renderError({
            title: 'Action failed',
            message: failure.message ?? 'The request failed.',
            retryScreen: entry.back ?? { name: 'main' },
          }),
          screen: { name: 'main' },
        });
      } catch (editError) {
        log.debug('Could not show a prompt error card', { code: editError?.code });
      }
      return true;
    }
  };

  return {
    open,
    handleCallback,
    handleText,
    renderMain,
    renderScreen: loadScreen,
    ttlMs,
    pageSize,
    promptKey: (chatId, messageId) => store.menuPromptKey(chatId, messageId),
  };
};

module.exports = {
  MENU_TTL_MS,
  PAGE_SIZE,
  createChamberMenu,
  questionFields,
  simpleQuestion,
  renderMain,
  renderNow,
  renderQuestions,
  renderItem,
  renderQueue,
  renderTask,
  renderCrew,
  renderWorker,
  renderReport,
  renderLead,
  renderPulse,
  renderAlert,
  renderLedger,
  renderFind,
  renderAway,
  renderPolicy,
  renderPrompt,
  renderConfirm,
  renderError,
  renderClosed,
};
