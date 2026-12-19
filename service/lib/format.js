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

const workSessionOrder = (a, b) => ((a.status === 'waiting' ? 0 : a.status === 'busy' ? 1 : 9)
  - (b.status === 'waiting' ? 0 : b.status === 'busy' ? 1 : 9))
  || (b.updatedAt ?? 0) - (a.updatedAt ?? 0);

const selectionLines = ({ selection = null, project = null, session = null } = {}) => {
  if (!selection?.sessionId) {
    return ['🎯 <b>Current session:</b> <i>none</i>', '<i>Use /menu to choose a project and a session, or create a new one.</i>'];
  }
  const title = selection.title || session?.title || selection.sessionId;
  const status = session?.status ?? 'unknown';
  const projectName = project?.name || selection.projectName || directoryName(project?.directory || selection.directory);
  const pending = Number(session?.pendingCount) > 0 ? ` · ${session.pendingCount} open` : '';
  return [
    `🎯 <b>Current session:</b> ${statusIcon(status)} <b>${escapeHtml(sessionTitle(title, selection.sessionId))}</b>`,
    `   ${code(selection.sessionId)} · ${escapeHtml(statusWord(status))}${pending}`,
    ...(projectName ? [`   Project: ${escapeHtml(clip(projectName, 120))}`] : []),
  ];
};

const formatStatus = ({
  selection = null,
  project = null,
  session = null,
  sessions = [],
  now = Date.now(),
  noticeHint = null,
} = {}) => {
  const counts = { busy: 0, waiting: 0 };
  for (const entry of sessions) {
    if (entry.status === 'busy') counts.busy += 1;
    else if (entry.status === 'waiting') counts.waiting += 1;
  }
  const lines = [
    '📊 <b>Work now</b>',
    ...selectionLines({ selection, project, session }),
    '',
    `${counts.busy} busy · ${counts.waiting} waiting in this project`,
  ];
  const others = sessions
    .filter((entry) => (entry.status === 'busy' || entry.status === 'waiting') && entry.id !== selection?.sessionId)
    .sort(workSessionOrder);
  if (others.length) {
    lines.push('', '<b>Other work</b>');
    for (const entry of others.slice(0, 8)) {
      const pending = entry.pendingCount > 0 ? ` · ${entry.pendingCount} open` : '';
      const updated = entry.updatedAt ? ` · ${formatRelative(entry.updatedAt, now)}` : '';
      lines.push(`${statusIcon(entry.status)} <b>${escapeHtml(sessionTitle(entry.title, entry.id))}</b>`
        + ` — ${code(entry.id)}${pending}${updated}`);
    }
    if (others.length > 8) lines.push(`<i>+${others.length - 8} more.</i>`);
  }
  if (noticeHint) lines.push('', `<i>${escapeHtml(noticeHint)}</i>`);
  lines.push('', '<i>Send a plain message to the selected session, reply to a bot message, or use /menu.</i>');
  const html = clipHtmlSafe(lines.join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};


const formatHelp = () => {
  const html = [
    '🤖 <b>Telegram Desk</b>',
    '/menu — choose a project, then a session or a new one',
    '/status — the current session and work in this project',
    '/sessions — open the session picker for the current project',
    '/new &lt;task&gt; — create a session in the current project and send the task',
    '/help — this list',
    '/unpair — remove this chat from the paired list',
    '',
    '<i>Send a plain message to the selected session, or reply to any bot message.</i>',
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
    'Send /menu to choose a project and a session.',
    '/status · /sessions · /new · /help',
  ].join('\n');
  return { text: clipHtmlSafe(html), plain: htmlToPlain(html) };
};

const formatAlreadyPaired = ({ botUsername }) => {
  const html = [
    '✅ This chat is already paired.',
    botUsername ? `<i>Bot: @${escapeHtml(botUsername)}</i>` : '',
    '',
    'Send /menu to choose a project and a session.',
    '/status · /sessions · /new · /help',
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

const formatNewSession = ({ sessionId, directory, projectName = null }) => {
  const project = projectName || directoryName(directory);
  const html = clipHtmlSafe([
    '🆕 <b>New session started</b>',
    `${code(sessionId)}${project ? ` · ${escapeHtml(clip(project, 120))}` : ''}`,
    '<i>The task was sent. This session is now the current one.</i>',
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatSelectionRemoved = ({ title, sessionId, reason = 'deleted', offline = false }) => {
  const what = reason === 'archived' ? 'archived'
    : reason === 'missing' ? 'deleted or archived'
      : 'deleted';
  const when = offline ? ' while the service was offline' : ' in OpenChamber';
  const html = clipHtmlSafe([
    '🛑 <b>Selected session removed</b>',
    `The session ${bold(sessionTitle(title || sessionId))} was ${what}${when}.`,
    '<i>Use /menu to choose a project and a session, or create a new one.</i>',
  ].join('\n'));
  return { text: html, plain: htmlToPlain(html) };
};

const formatNoSelection = () => {
  const html = [
    '🎯 <b>No session selected</b>',
    'Use /menu to choose a project, then a session or a new one.',
  ].join('\n');
  return { text: html, plain: htmlToPlain(html) };
};

const formatReplySent = (title) => formatSendSuccess(title);

const formatNoTarget = () => formatNoSelection();

const formatPhotoNoSelection = () => {
  const html = [
    '📷 <b>No session selected</b>',
    'Use /menu to choose a project and a session, then send the photo again.',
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
      'Stop a running turn from OpenChamber.',
    ].join('\n')
    : [
      '⛔ <b>/send was removed.</b>',
      'Send a plain message to the selected session, or reply to a bot message.',
    ].join('\n');
  return { text: html, plain: htmlToPlain(html) };
};

const formatVoiceNoSelection = () => {
  const html = [
    '🎤 <b>No session selected</b>',
    'Use /menu to choose a project and a session, then send the voice note again.',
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
  formatQuestionUnavailable,
  formatPageQuestion,
  formatStatus,
  formatHelp,
  formatStartHelp,
  formatPaired,
  formatAlreadyPaired,
  formatPairInvalid,
  formatSendSuccess,
  formatNewSession,
  formatSelectionRemoved,
  formatNoSelection,
  formatReplySent,
  formatNoTarget,
  formatPhotoNoSelection,
  formatPhotoError,
  formatPhotoSent,
  formatRemovedCommand,
  formatVoiceNoSelection,
  formatVoiceEmpty,
  formatVoiceUnavailable,
  formatVoiceSent,
  formatTestMessage,
  formatInvalidCommand,
  formatError,
};
