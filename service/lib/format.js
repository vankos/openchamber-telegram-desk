'use strict';

const { splitOpenUiSegments } = require('./openui-lang');

const MAX_MESSAGE = 4096;
const SAFE_MESSAGE = 3900;
const RICH_LIMIT = 32000;

const escapeHtml = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;');

const escapeAttr = (value) => escapeHtml(value).replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const stripControls = (value) => String(value ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');

const clip = (value, max, suffix = '…') => {
  const text = stripControls(value);
  if (!Number.isFinite(max) || max <= 0) return '';
  const points = Array.from(text);
  if (points.length <= max) return text;
  return `${points.slice(0, Math.max(0, max - 1)).join('')}${suffix}`;
};

/**
 * Cut an HTML fragment without splitting an entity or a tag. The fragments we build
 * contain only our own tags; dynamic text is escaped before insertion.
 */
const clipHtmlSafe = (html, max = SAFE_MESSAGE) => {
  const text = String(html ?? '');
  if (text.length <= max) return text;
  let cut = Math.max(0, max - 1);
  const lastAmp = text.lastIndexOf('&', cut - 1);
  if (lastAmp !== -1) {
    const semicolon = text.indexOf(';', lastAmp);
    if (semicolon === -1 || semicolon >= cut) cut = lastAmp;
  }
  const lastLt = text.lastIndexOf('<', cut - 1);
  if (lastLt !== -1) {
    const gt = text.indexOf('>', lastLt);
    if (gt === -1 || gt >= cut) cut = lastLt;
  }
  return `${text.slice(0, Math.max(0, cut))}…`;
};

/**
 * Split raw text into escaped HTML chunks, each within max characters after escaping.
 * Line breaks are preferred; a single longer line is cut between code points. An
 * openui-lang fence stays one unit even when it exceeds max, because the outbound
 * wrapper turns it into a screenshot instead of sending its text. Escaping happens
 * per chunk, so an entity or a tag is never torn in the middle.
 */
const splitEscapedText = (value, max) => {
  const text = String(value ?? '').replace(/\r\n?/g, '\n').replace(/^\n+|\n+$/g, '');
  if (!text || !Number.isFinite(max) || max <= 0) return [];

  const units = [];
  const pushOutside = (raw) => {
    for (const line of raw.split('\n')) {
      if (escapeHtml(line).length <= max) {
        units.push(line);
        continue;
      }
      const points = Array.from(line);
      let at = 0;
      while (at < points.length) {
        let low = 1;
        let high = points.length - at;
        let best = 0;
        while (low <= high) {
          const middle = Math.floor((low + high) / 2);
          if (escapeHtml(points.slice(at, at + middle).join('')).length <= max) {
            best = middle;
            low = middle + 1;
          } else {
            high = middle - 1;
          }
        }
        if (best <= 0) best = 1;
        units.push(points.slice(at, at + best).join(''));
        at += best;
      }
    }
  };

  // A program is one unit, even when it is longer than a Telegram message. The
  // Telegram wrapper extracts it and sends the screenshot, so the part is never
  // sent as raw text; cutting it here is what leaked `root = ...` to Telegram.
  for (const segment of splitOpenUiSegments(text)) {
    if (segment.block) units.push(segment.text);
    else pushOutside(segment.text);
  }

  const chunks = [];
  let current = '';
  let length = 0;
  for (const unit of units) {
    const escapedLength = escapeHtml(unit).length;
    const grown = current ? length + 1 + escapedLength : escapedLength;
    if (current && grown > max) {
      chunks.push(escapeHtml(current));
      current = unit;
      length = escapedLength;
    } else {
      current = current ? `${current}\n${unit}` : unit;
      length = grown;
    }
  }
  if (current) chunks.push(escapeHtml(current));
  return chunks;
};

const htmlToPlain = (html) => String(html ?? '')
  .replace(/<br\s*\/?>/gi, '\n')
  .replace(/<\/(p|div|blockquote|pre)>/gi, '\n')
  .replace(/<[^>]+>/g, '')
  .replace(/&lt;/g, '<')
  .replace(/&gt;/g, '>')
  .replace(/&quot;/g, '"')
  .replace(/&#39;/g, "'")
  .replace(/&amp;/g, '&');

const code = (value) => `<code>${escapeHtml(clip(value, 500))}</code>`;
const bold = (value) => `<b>${escapeHtml(clip(value, 300))}</b>`;
const italic = (value) => `<i>${escapeHtml(clip(value, 500))}</i>`;

const formatRelative = (timestamp, now = Date.now()) => {
  const at = Number(timestamp);
  if (!Number.isFinite(at) || at <= 0) return 'unknown time';
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  return `${days}d ago`;
};

const formatDuration = (ms) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
};

const statusIcon = (status) => ({
  busy: '🟡',
  waiting: '🔵',
  idle: '🟢',
  paused: '⏸',
  failed: '❌',
  unknown: '⚪',
}[status] ?? '⚪');

const statusWord = (status) => ({
  busy: 'busy',
  waiting: 'waiting',
  idle: 'idle',
  paused: 'paused',
  failed: 'failed',
}[status] ?? 'unknown');

const sessionTitle = (title, id) => clip(title?.trim() || id || 'Untitled session', 90);

const escapeMarkdown = (value) => String(value ?? '').replace(/([\\`*_\[\]<>#$~=|])/g, '\\$1');

const directoryName = (directory) => {
  if (!directory) return '';
  const parts = String(directory).split(/[\\/]+/).filter(Boolean);
  return clip(parts[parts.length - 1] ?? '', 40);
};

const formatPermission = ({ sessionTitle: title, action, resources, message }) => {
  const lines = [
    '🔐 <b>Permission request</b>',
    `<b>${escapeHtml(sessionTitle(title))}</b>`,
    `Action: ${code(action || 'unknown')}`,
  ];
  if (message) lines.push(`Message: ${escapeHtml(clip(message, 600))}`);
  const list = Array.isArray(resources) ? resources.filter(Boolean) : [];
  if (list.length) {
    lines.push('<b>Resources</b>');
    for (const resource of list.slice(0, 6)) lines.push(`• ${code(resource)}`);
    if (list.length > 6) lines.push(`• +${list.length - 6} more`);
  }
  lines.push('<i>Allow once or deny. “Always allow” stays in OpenChamber.</i>');
  const html = clipHtmlSafe(lines.join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatTurnFinished = ({ sessionTitle: title, reply, replyTruncated }) => {
  const head = `✅ <b>${escapeHtml(sessionTitle(title))}</b> finished.`;
  const note = replyTruncated ? '<i>The reply was truncated by OpenChamber.</i>' : '';
  const body = stripControls(String(reply ?? '')).replace(/\r\n?/g, '\n').trim();
  const build = () => {
    if (!body) return null;
    // Every part keeps room for the heading and the truncation note, so a part can be first or last.
    const room = SAFE_MESSAGE - head.length - note.length - 6;
    const chunks = splitEscapedText(body, Math.max(1, room));
    if (!chunks.length) return null;
    return chunks.map((chunk, index) => {
      const pieces = [];
      if (index === 0) pieces.push(head);
      pieces.push(chunk);
      if (index === chunks.length - 1 && note) pieces.push(note);
      const text = pieces.join('\n\n');
      return { text, plain: htmlToPlain(text) };
    });
  };
  const empty = [head, note].filter(Boolean).join('\n\n');
  const parts = build() ?? [{ text: empty, plain: htmlToPlain(empty) }];
  // Telegram rich text carries the agent's Markdown as-is; an over-long or refused one falls back to parts.
  let rich = null;
  if (body && body.length + 1000 <= RICH_LIMIT) {
    const heading = `**✅ ${escapeMarkdown(sessionTitle(title).replace(/\s+/g, ' '))} finished.**`;
    const richNote = replyTruncated ? '_The reply was truncated by OpenChamber._' : '';
    const markdown = [heading, body, richNote]
      .filter(Boolean)
      .join('\n\n');
    if (markdown.length <= RICH_LIMIT) rich = { markdown };
  }
  return rich ? { parts, rich } : { parts };
};

const formatTurnFailed = ({ sessionTitle: title, error }) => {
  const lines = [`❌ <b>${escapeHtml(sessionTitle(title))}</b> failed.`];
  const type = error?.type ? clip(error.type, 80) : 'error';
  const message = error?.message ? clip(error.message, 700) : '';
  lines.push(code(type));
  if (message) lines.push(`<blockquote>${escapeHtml(message)}</blockquote>`);
  lines.push('<i>Reply to this message to send a new instruction.</i>');
  const html = clipHtmlSafe(lines.join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

// Crew credit is a list of { id, name }; a task from an older CC may only carry
// workerName. The line is canonical across Crew and Telegram: "Workers: A, B".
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
 * A Crew task completion card for Telegram. It deliberately has no
 * continue-session footer: the notice is a status update, not a reply prompt.
 */
const formatCrewTaskNotice = ({ task = {}, now = Date.now() } = {}) => {
  const failed = task.status === 'failed'
    || task.outcome === 'failed'
    || task.report?.outcome === 'failed';
  const title = clip(task.title || task.goal || task.id || 'Crew task', 160);
  const outcome = clip(task.outcome || task.report?.outcome || task.status || 'unknown', 40);
  const startedAt = Number(task.startedAt || task.createdAt);
  const finishedAt = Number(task.finishedAt || now);
  const duration = Number.isFinite(startedAt) && startedAt > 0 && finishedAt >= startedAt
    ? formatDuration(finishedAt - startedAt)
    : null;
  const summary = clip(task.report?.summary || (failed ? task.error : '') || '', 500);
  const lines = [
    `${failed ? '❌' : '✅'} <b>Crew task ${failed ? 'failed' : 'done'}</b>`,
    `<b>${escapeHtml(title)}</b>`,
    escapeHtml(crewWorkersLine(task)),
    `Outcome: ${escapeHtml(outcome)}${duration ? ` · ${escapeHtml(duration)}` : ''}`,
  ];
  if (summary) lines.push(`<blockquote>${escapeHtml(summary)}</blockquote>`);
  const html = clipHtmlSafe(lines.join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatQuestionUnavailable = ({ sessionTitle: title }) => {
  const html = clipHtmlSafe([
    `❓ <b>${escapeHtml(sessionTitle(title))}</b> asked a question.`,
    '<i>The question content was not delivered (the transcript permission is missing). Answer in OpenChamber, or reply to this message to send text to the session.</i>',
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatPageQuestion = ({ sessionTitle: title, pageTitle }) => {
  const html = clipHtmlSafe([
    `📄 <b>${escapeHtml(sessionTitle(title))}</b> opened a page.`,
    `<b>${escapeHtml(clip(pageTitle || 'Agent page', 200))}</b>`,
    '<i>Pages cannot be answered from a service. Answer in OpenChamber, or reply to this message to send text to the session instead.</i>',
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const WORK_SESSION_ORDER = { waiting: 0, busy: 1 };

const workSessionOrder = (a, b) => (WORK_SESSION_ORDER[a.status] ?? 9) - (WORK_SESSION_ORDER[b.status] ?? 9)
  || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);

const workTaskAt = (task) => {
  const history = Array.isArray(task?.statusHistory) ? task.statusHistory : [];
  const last = history[history.length - 1];
  const at = Number(last?.at ?? task?.turnStartedAt ?? task?.startedAt ?? task?.queuedAt ?? task?.createdAt);
  return Number.isFinite(at) && at > 0 ? at : 0;
};

const workTaskTitle = (task) => clip(task?.title || task?.goal || task?.id || 'Task', 100);

const crewLines = ({ crew = null, now = Date.now(), workerLimit = 8, queuedLimit = 1 } = {}) => {
  if (!crew) {
    return ['👥 <i>Crew unavailable — Chamber Control is not answering. Showing OpenChamber sessions only.</i>'];
  }
  const workers = Array.isArray(crew.workers) ? crew.workers : [];
  if (!workers.length) return ['👥 <b>Crew</b> · no workers yet'];

  const tasks = Array.isArray(crew.tasks) ? crew.tasks : [];
  const byWorker = new Map();
  for (const task of tasks) {
    if (!task?.workerId || (task.status !== 'running' && task.status !== 'queued')) continue;
    const list = byWorker.get(task.workerId) ?? [];
    list.push(task);
    byWorker.set(task.workerId, list);
  }

  const busy = workers.filter((worker) => worker.status === 'busy').length;
  const paused = workers.filter((worker) => worker.status === 'paused').length;
  const idle = workers.filter((worker) => worker.status === 'idle').length;
  const lines = [
    `👥 <b>Crew</b> · ${workers.length} worker${workers.length === 1 ? '' : 's'} · ${busy} busy · ${idle} idle`
      + (paused ? ` · ${paused} paused` : ''),
  ];
  const order = { busy: 0, paused: 1, idle: 2 };
  const ordered = [...workers].sort((a, b) => (order[a.status] ?? 3) - (order[b.status] ?? 3)
    || String(a.name ?? a.id ?? '').localeCompare(String(b.name ?? b.id ?? '')));

  for (const worker of ordered.slice(0, workerLimit)) {
    const name = escapeHtml(clip(worker.name || worker.id || 'Worker', 60));
    const profession = worker.profession ? ` · ${escapeHtml(clip(worker.profession, 80))}` : '';
    lines.push(`${statusIcon(worker.status)} <b>${name}</b>${profession} — ${escapeHtml(worker.status || 'idle')}`);

    const own = (byWorker.get(worker.id) ?? []).sort((a, b) => (
      (a.status === 'running' ? 0 : 1) - (b.status === 'running' ? 0 : 1)
      || workTaskAt(a) - workTaskAt(b)
    ));
    const running = own.filter((task) => task.status === 'running');
    const queued = own.filter((task) => task.status === 'queued');

    for (const task of running.slice(0, 1)) {
      const at = workTaskAt(task);
      lines.push(`   ▶ <b>${escapeHtml(workTaskTitle(task))}</b>${at ? ` · ${formatRelative(at, now)}` : ''}`);
    }
    if (queued.length) {
      queued.slice(0, queuedLimit).forEach((task, index) => {
        const at = workTaskAt(task);
        const more = index === 0 && queued.length > queuedLimit ? ` · +${queued.length - queuedLimit} more` : '';
        lines.push(`   ⏳ <b>${escapeHtml(workTaskTitle(task))}</b>${at ? ` · queued ${formatRelative(at, now)}` : ''}${more}`);
      });
    }
    if (!running.length && !queued.length) {
      const last = worker.lastTask;
      if (last?.title) {
        const at = Number(last.at) > 0 ? Number(last.at) : 0;
        const current = worker.status === 'busy' && last.status === 'running';
        lines.push(current
          ? `   ▶ <b>${escapeHtml(clip(last.title, 100))}</b>${at ? ` · ${formatRelative(at, now)}` : ''}`
          : `   last: ${escapeHtml(clip(last.title, 100))}${at ? ` · ${formatRelative(at, now)}` : ''}`);
      } else if (worker.onboarding) {
        lines.push('   onboarding');
      } else {
        lines.push('   no task yet');
      }
    }
  }
  if (ordered.length > workerLimit) lines.push(`   +${ordered.length - workerLimit} more workers`);
  return lines;
};

const formatWorkView = ({
  title,
  lead = null,
  sessions = [],
  crew = null,
  now = Date.now(),
  numbered = false,
  sessionLimit = 15,
  workerLimit = 8,
  queuedLimit = 1,
  noticeHint = null,
}) => {
  const counts = { busy: 0, waiting: 0 };
  for (const session of sessions) {
    if (session.status === 'busy') counts.busy += 1;
    else if (session.status === 'waiting') counts.waiting += 1;
  }
  const lines = [
    `${title} · sessions: ${counts.busy} busy · ${counts.waiting} waiting`,
    lead
      ? `Lead: ${statusIcon(lead.status)} <b>${escapeHtml(sessionTitle(lead.title, lead.id))}</b> — ${code(lead.id)}`
      : 'Lead: <i>none — choose one in the Telegram Desk panel.</i>',
    ...crewLines({ crew, now, workerLimit, queuedLimit }),
  ];

  const others = sessions
    .filter((session) => (session.status === 'busy' || session.status === 'waiting') && session.id !== lead?.id)
    .sort(workSessionOrder);
  lines.push('', `<b>Busy / waiting sessions</b>${others.length ? ` · ${others.length}` : ''}`);
  if (!others.length) {
    lines.push('No busy or waiting sessions.');
  } else {
    others.slice(0, sessionLimit).forEach((session, index) => {
      const pending = session.pendingCount > 0 ? ` · ${session.pendingCount} open` : '';
      const project = directoryName(session.directory);
      const updated = session.updatedAt ? ` · ${formatRelative(session.updatedAt, now)}` : '';
      const prefix = numbered ? `${index + 1}. ` : '';
      lines.push(`${prefix}${statusIcon(session.status)} <b>${escapeHtml(sessionTitle(session.title, session.id))}</b>`
        + ` — ${code(session.id)}${pending}${project ? ` · ${escapeHtml(project)}` : ''}${updated}`);
    });
    if (others.length > sessionLimit) lines.push(`<i>+${others.length - sessionLimit} more.</i>`);
  }

  if (noticeHint) lines.push('', `<i>${escapeHtml(noticeHint)}</i>`);
  lines.push('', lead
    ? '<i>Send a plain message to the Telegram lead, or reply to a bot message.</i>'
    : '<i>Choose a lead in the Telegram Desk panel to send messages from Telegram.</i>');
  const html = clipHtmlSafe(lines.join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatStatus = ({ lead = null, sessions = [], crew = null, now = Date.now(), noticeHint = null } = {}) => formatWorkView({
  title: '📊 <b>Work now</b>',
  lead,
  sessions,
  crew,
  now,
  noticeHint,
  sessionLimit: 8,
  workerLimit: 6,
  queuedLimit: 1,
});

const formatSessions = ({ lead = null, sessions = [], crew = null, now = Date.now() } = {}) => formatWorkView({
  title: '🗂 <b>Work now</b>',
  lead,
  sessions,
  crew,
  now,
  numbered: true,
  sessionLimit: 15,
  workerLimit: 8,
  queuedLimit: 3,
});

const formatDigest = ({
  sessions = [],
  pending = { questions: 0, permissions: 0 },
  recentEvents = [],
  since = 0,
  now = Date.now(),
}) => {
  const counts = { busy: 0, waiting: 0, idle: 0, failed: 0, unknown: 0 };
  for (const session of sessions) counts[session.status] = (counts[session.status] ?? 0) + 1;
  const sinceEvents = recentEvents.filter((event) => (event.at ?? 0) >= since);
  const finished = sinceEvents.filter((event) => event.type === 'turn-finished').length;
  const failed = sinceEvents.filter((event) => event.type === 'turn-failed').length;
  const lines = [
    '📬 <b>Telegram Desk digest</b>',
    `${counts.busy} busy · ${counts.waiting} waiting · ${counts.idle} idle` + (counts.failed ? ` · ${counts.failed} failed` : ''),
    `Pending answers: ${pending.questions} question${pending.questions === 1 ? '' : 's'}, ${pending.permissions} permission${pending.permissions === 1 ? '' : 's'}`,
  ];
  if (since) {
    lines.push(`Since the last digest (${formatDuration(Math.max(0, now - since))}): ${finished} finished, ${failed} failed`);
  } else {
    lines.push('No earlier digest in this chat.');
  }
  const waiting = sessions.filter((session) => session.status === 'waiting');
  if (waiting.length) {
    lines.push('', '<b>Waiting on you</b>');
    for (const session of waiting.slice(0, 6)) {
      lines.push(`🔵 ${escapeHtml(sessionTitle(session.title, session.id))} — ${code(session.id)}`);
    }
  }
  const recent = recentEvents
    .filter((event) => event.type === 'turn-finished' || event.type === 'turn-failed')
    .slice(-6)
    .reverse();
  if (recent.length) {
    lines.push('', '<b>Recent turns</b>');
    for (const event of recent) {
      const icon = event.type === 'turn-finished' ? '✅' : '❌';
      const delivery = event.delivery === 'failed' ? ' · not delivered' : '';
      lines.push(`${icon} ${escapeHtml(sessionTitle(event.sessionTitle, event.sessionId))} · ${formatRelative(event.at, now)}${delivery}`);
    }
  }
  const html = clipHtmlSafe(lines.join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatHelp = () => {
  const html = [
    '🤖 <b>Telegram Desk</b>',
    '/status — work in progress: crew tasks, busy sessions, lead',
    '/sessions — work view with session IDs and queued crew tasks',
    '/new &lt;task&gt; — start a new session with a task',
    '/digest — summary since the last digest',
    '/questions — pending questions from the lead',
    '/cc — Chamber Control menu: now, questions, crew, pulse',
    '/help — this list',
    '',
    '<i>Send a plain message to the Telegram lead, or reply to any bot message.</i>',
  ].join('\n');
  return { text: clipHtmlSafe(html), plain: htmlToPlain(html) };
};

const formatStartHelp = ({ configured, botUsername }) => {
  const lines = ['🤖 <b>Telegram Desk</b>'];
  if (!configured) {
    lines.push('The bot has no token yet.');
    lines.push('Add it in <b>Settings → Integrations → Telegram Desk → Bot token</b>, then try again.');
  } else {
    lines.push('This chat is not allowed yet.');
    lines.push('Open the <b>Telegram Desk</b> panel in OpenChamber, create a pairing code, then send:');
    lines.push('<code>/start CODE</code>');
    lines.push('<i>The code expires in 10 minutes and works once.</i>');
  }
  if (botUsername) lines.push(`<i>Bot: @${escapeHtml(botUsername)}</i>`);
  const html = clipHtmlSafe(lines.join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatPaired = ({ chatId, botUsername }) => {
  const html = [
    '✅ <b>Paired.</b>',
    'This chat can now receive questions, permission requests and turn notifications.',
    `Chat ID: ${code(chatId)}`,
    '',
    '/status · /sessions · /new · /digest · /questions · /cc · /help',
  ].join('\n');
  return { text: clipHtmlSafe(html), plain: htmlToPlain(html) };
};

const formatAlreadyPaired = ({ botUsername }) => {
  const html = [
    '✅ This chat is already paired.',
    botUsername ? `<i>Bot: @${escapeHtml(botUsername)}</i>` : '',
    '',
    '/status · /sessions · /new · /digest · /questions · /cc · /help',
  ].filter(Boolean).join('\n');
  return { text: clipHtmlSafe(html), plain: htmlToPlain(html) };
};

const formatPairInvalid = () => ({
  text: '❌ That pairing code is invalid or expired. Create a new code in the Telegram Desk panel.',
  plain: 'That pairing code is invalid or expired. Create a new code in the Telegram Desk panel.',
});

const formatSendSuccess = (title) => {
  const html = `✅ Sent to <b>${escapeHtml(sessionTitle(title))}</b>.`;
  return { text: html, plain: htmlToPlain(html) };
};

const formatNewSession = ({ sessionId, directory }) => {
  const project = directoryName(directory);
  const html = clipHtmlSafe([
    '🆕 <b>New session started</b>',
    `${code(sessionId)}${project ? ` · ${escapeHtml(project)}` : ''}`,
    '<i>The task was sent.</i>',
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatLeadRemoved = ({ title, sessionId, reason = 'deleted', offline = false }) => {
  const what = reason === 'archived' ? 'archived'
    : reason === 'missing' ? 'deleted or archived'
      : 'deleted';
  const when = offline ? ' while the service was offline' : ' in OpenChamber';
  const html = clipHtmlSafe([
    '🛑 <b>Telegram lead removed</b>',
    `The lead session ${bold(sessionTitle(title || sessionId))} was ${what}${when}.`,
    '<i>Choose a new lead in the Telegram Desk panel. Until then, events from other sessions are not sent to Telegram.</i>',
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatLeadPaused = () => {
  const html = [
    '⚠️ <b>No Telegram lead</b>',
    'The previous lead was removed, so delivery is paused. Choose a new lead in the Telegram Desk panel.',
  ].join('\n');
  return { text: html, plain: htmlToPlain(html) };
};

const formatLeadNewBlocked = ({ title, sessionId }) => {
  const html = clipHtmlSafe([
    `⚠️ A Telegram lead is set: ${bold(sessionTitle(title || sessionId))}.`,
    '<i>Work goes through the lead: send the task as a plain message or reply to one of its messages.</i>',
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatReplySent = (title) => {
  const html = `✅ Sent to <b>${escapeHtml(sessionTitle(title))}</b>.`;
  return { text: html, plain: htmlToPlain(html) };
};

const formatNoTarget = () => ({
  text: 'Send a plain message to the Telegram lead, or reply to a bot message.',
  plain: 'Send a plain message to the Telegram lead, or reply to a bot message.',
});

const formatPhotoNoLead = () => {
  const html = [
    '📷 <b>No Telegram lead</b>',
    'Choose a lead in the Telegram Desk panel, then send the photo again.',
  ].join('\n');
  return { text: html, plain: htmlToPlain(html) };
};

const formatPhotoError = (message) => {
  const html = clipHtmlSafe([
    '📷 <b>Photo not sent</b>',
    escapeHtml(message || 'OpenChamber could not attach the image.'),
    '<i>Try again, or attach the image in OpenChamber.</i>',
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatPhotoSent = ({ title, album = false, document = false } = {}) => {
  const what = document ? '🖼 Image' : '📷 Photo';
  const note = album ? ' from an album' : '';
  const html = `${what}${note} sent to <b>${escapeHtml(sessionTitle(title))}</b>.`;
  return { text: html, plain: htmlToPlain(html) };
};

const formatRemovedCommand = (command) => {
  const html = command === '/stop'
    ? [
      '⛔ <b>/stop was removed.</b>',
      'Stop a running turn from OpenChamber or from the Chamber Control menu (Pulse).',
    ].join('\n')
    : [
      '⛔ <b>/send was removed.</b>',
      'Send a plain message to the Telegram lead, or reply to a bot message.',
    ].join('\n');
  return { text: html, plain: htmlToPlain(html) };
};

const formatVoiceNoLead = () => {
  const html = [
    '🎤 <b>No Telegram lead</b>',
    'Choose a lead in the Telegram Desk panel, then send the voice note again.',
  ].join('\n');
  return { text: html, plain: htmlToPlain(html) };
};

const formatVoiceEmpty = () => ({
  text: '🎤 No speech was recognized in that voice note.',
  plain: 'No speech was recognized in that voice note.',
});

const formatVoiceUnavailable = (message) => {
  const html = clipHtmlSafe([
    '🎤 <b>Voice note not sent</b>',
    escapeHtml(message || 'Local dictation is not available.'),
    '<i>You can type the message instead.</i>',
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatVoiceSent = ({ title, text }) => {
  const html = clipHtmlSafe([
    `🎤 Transcribed: “${escapeHtml(clip(text, 300))}”`,
    `✅ Sent to <b>${escapeHtml(sessionTitle(title))}</b>.`,
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatTestMessage = ({ now = Date.now() } = {}) => {
  const html = [
    '✅ <b>Telegram Desk test</b>',
    `The service reached Telegram at ${escapeHtml(new Date(now).toISOString())}.`,
    '<i>Questions, permission requests and turn notifications will arrive here.</i>',
  ].join('\n');
  return { text: clipHtmlSafe(html), plain: htmlToPlain(html) };
};

const formatInvalidCommand = () => ({
  text: 'Unknown command. Try /help.',
  plain: 'Unknown command. Try /help.',
});

const formatError = (message) => {
  const html = `⚠️ ${escapeHtml(clip(message, 800))}`;
  return { text: html, plain: htmlToPlain(html) };
};

module.exports = {
  MAX_MESSAGE,
  SAFE_MESSAGE,
  escapeHtml,
  escapeAttr,
  clip,
  clipHtmlSafe,
  htmlToPlain,
  code,
  bold,
  italic,
  formatRelative,
  formatDuration,
  statusIcon,
  statusWord,
  sessionTitle,
  directoryName,
  formatPermission,
  formatTurnFinished,
  formatTurnFailed,
  formatCrewTaskNotice,
  formatQuestionUnavailable,
  formatPageQuestion,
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
  formatLeadRemoved,
  formatLeadPaused,
  formatLeadNewBlocked,
  formatReplySent,
  formatNoTarget,
  formatPhotoNoLead,
  formatPhotoError,
  formatPhotoSent,
  formatRemovedCommand,
  formatVoiceNoLead,
  formatVoiceEmpty,
  formatVoiceUnavailable,
  formatVoiceSent,
  formatTestMessage,
  formatInvalidCommand,
  formatError,
};
