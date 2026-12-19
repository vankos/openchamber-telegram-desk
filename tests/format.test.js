'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  escapeHtml,
  clip,
  clipHtmlSafe,
  htmlToPlain,
  formatPermission,
  formatTurnFinished,
  formatTurnFailed,
  formatStatus,
  formatStartHelp,
  formatHelp,
  formatNewSession,
  formatTestMessage,
  formatNoSelection,
  formatSelectionRemoved,
} = require('../service/lib/format');
const { hasOpenUiBlocks } = require('../service/lib/openui-lang');

test('escapeHtml escapes the three dangerous characters', () => {
  assert.equal(escapeHtml('<b>A & B</b>'), '&lt;b&gt;A &amp; B&lt;/b&gt;');
});

test('clip counts code points and adds an ellipsis', () => {
  assert.equal(clip('abcdef', 6), 'abcdef');
  assert.equal(clip('abcdef', 4), 'abc…');
  assert.equal(clip('a\nb', 10), 'a\nb');
});

test('clipHtmlSafe never cuts an entity or a tag', () => {
  const text = `<b>${'&amp;'.repeat(100)}</b>`;
  const clipped = clipHtmlSafe(text, 30);
  assert.ok(clipped.length <= 31);
  assert.ok(!/&[a-z]*$/.test(clipped.replace(/…$/, '')), 'entity must stay intact');
  assert.ok(!/<[^>]*$/.test(clipped.replace(/…$/, '')), 'tag must stay intact');
});

test('htmlToPlain strips tags and decodes entities', () => {
  assert.equal(htmlToPlain('<b>A &amp; B</b>\n<code>x</code>'), 'A & B\nx');
});

test('formatPermission escapes text and caps resources', () => {
  const card = formatPermission({
    sessionTitle: '<script>alert(1)</script>',
    action: 'bash',
    resources: Array.from({ length: 9 }, (_, index) => `/path/${index}`),
    message: '<b>run it</b>',
  });
  assert.match(card.text, /&lt;script&gt;/);
  assert.ok(!card.text.includes('<script>'));
  assert.match(card.text, /\+3 more/);
  assert.ok(card.text.length < 4096);
});

test('formatTurnFinished sends the whole reply in parts under the limit', () => {
  const reply = Array.from({ length: 600 }, (_, index) => `line ${index} ${'x'.repeat(20)}`).join('\n');
  const card = formatTurnFinished({ sessionTitle: 'Fix', reply, replyTruncated: false });
  assert.ok(card.parts.length > 1);
  assert.match(card.parts[0].text, /finished/);
  assert.match(card.parts[0].text, /line 0 /);
  assert.match(card.parts.at(-1).text, /line 599 /);
  assert.doesNotMatch(card.parts.at(-1).text, /continue the session/);
  for (const part of card.parts) {
    assert.ok(part.text.length <= 3900, `part too long: ${part.text.length}`);
    assert.ok(part.plain.length <= 3900);
  }
  const plain = card.parts.map((part) => part.plain).join('\n');
  assert.ok(plain.includes('line 0 '));
  assert.ok(plain.includes('line 599 '));
  assert.ok(card.rich);
  assert.match(card.rich.markdown, /line 599 /);
  assert.match(card.rich.markdown, /finished/);
});

test('formatTurnFinished escapes each part and marks a truncated reply', () => {
  const reply = `${'a&<>\n'.repeat(2000)}END`;
  const card = formatTurnFinished({ sessionTitle: 'Fix', reply, replyTruncated: true });
  assert.ok(card.parts.length > 1);
  for (const part of card.parts) {
    const withoutTags = part.text.replace(/<\/?(b|i)>/g, '');
    assert.ok(!/[<>]/.test(withoutTags), 'reply text must stay escaped');
    assert.ok(!/&[a-z]*$/.test(part.text), 'entity must stay intact');
    assert.ok(part.text.length <= 3900);
  }
  assert.match(card.parts.at(-1).text, /truncated by OpenChamber/);
  assert.doesNotMatch(card.parts.at(-1).text, /continue the session/);

  const short = formatTurnFinished({ sessionTitle: 'Fix', reply: 'done', replyTruncated: false });
  assert.equal(short.parts.length, 1);
  assert.match(short.parts[0].text, /done/);
  assert.doesNotMatch(short.parts[0].text, /continue the session/);

  const empty = formatTurnFinished({ sessionTitle: 'Fix', reply: '', replyTruncated: false });
  assert.equal(empty.parts.length, 1);
  assert.match(empty.parts[0].text, /finished/);
  assert.equal(empty.rich, undefined);
});

test('formatTurnFinished keeps rich text inside the Bot API cap', () => {
  const huge = formatTurnFinished({ sessionTitle: 'Huge', reply: 'z'.repeat(40000), replyTruncated: false });
  assert.equal(huge.rich, undefined);
  assert.ok(huge.parts.length > 1);

  const title = formatTurnFinished({ sessionTitle: 'Fix *the* [parser]', reply: 'done', replyTruncated: false });
  assert.ok(title.rich);
  assert.match(title.rich.markdown, /Fix \\\*the\\\* \\\[parser\\\]/);
  assert.ok(title.rich.markdown.length <= 32000);
});

test('formatTurnFinished keeps a long openui-lang program atomic at the part boundary', () => {
  const program = `root = Text("${'x'.repeat(4000)}")`;
  const fence = `\`\`\`openui-lang\n${program}\n\`\`\``;
  const reply = `${'a'.repeat(3800)}\n${fence}\nAfter`;
  const card = formatTurnFinished({ sessionTitle: 'Boundary', reply, replyTruncated: false });
  const holders = card.parts.filter((part) => part.plain.includes('openui-lang'));
  assert.equal(holders.length, 1, 'the fence is not split between parts');
  const part = holders[0];
  assert.equal(hasOpenUiBlocks(part.plain), true);
  assert.ok(part.plain.includes('```openui-lang'));
  assert.ok(part.plain.includes('```', part.plain.indexOf('```openui-lang') + 3), 'the closing fence stays in the part');
  assert.ok(part.plain.includes('x'.repeat(4000)), 'the whole program is in one part');
  assert.ok(part.plain.length > 3900, 'an atomic fence may exceed the normal part limit');
  for (const other of card.parts) {
    if (other === part) continue;
    assert.doesNotMatch(other.plain, /root = Text/);
    assert.doesNotMatch(other.plain, /```openui-lang/);
  }
});

test('formatTurnFinished keeps an unterminated openui-lang fence with the text', () => {
  const reply = `Before\n\`\`\`openui-lang\nroot = Text("${'y'.repeat(400)}")`;
  const card = formatTurnFinished({ sessionTitle: 'Unclosed', reply, replyTruncated: false });
  const part = card.parts.find((entry) => entry.plain.includes('openui-lang'));
  assert.ok(part, 'the unterminated fence is still part of the message');
  assert.equal(hasOpenUiBlocks(part.plain), true);
});

test('formatTurnFailed includes the error type', () => {
  const card = formatTurnFailed({ sessionTitle: 'Fix', error: { type: 'api_error', message: 'rate limited' } });
  assert.match(card.text, /api_error/);
  assert.match(card.text, /rate limited/);
});

test('formatStatus names the selected session and lists other work', () => {
  const card = formatStatus({
    selection: { sessionId: 'ses_a', title: '<b>A</b>', projectName: 'Repo' },
    project: { name: 'Repo', directory: '/repo' },
    session: { id: 'ses_a', title: '<b>A</b>', status: 'waiting', pendingCount: 2 },
    sessions: [
      { id: 'ses_a', title: '<b>A</b>', status: 'waiting', pendingCount: 2, directory: '/repo/a' },
      { id: 'ses_b', title: 'B', status: 'busy', pendingCount: 0, directory: '/repo/b' },
      { id: 'ses_c', title: 'C', status: 'idle', pendingCount: 0, directory: null },
    ],
    now: 1000,
  });
  assert.match(card.text, /Current session/);
  assert.match(card.text, /&lt;b&gt;A&lt;\/b&gt;/);
  assert.match(card.text, /1 busy · 1 waiting/);
  assert.match(card.text, /<b>B<\/b>/);
  assert.doesNotMatch(card.text, /<b>C<\/b>/);
});

test('formatStatus explains how to choose when nothing is selected', () => {
  const card = formatStatus({ selection: null });
  assert.match(card.text, /Current session.*none/);
  assert.match(card.text, /\/menu/);
});

test('formatNoSelection points at the menu', () => {
  const card = formatNoSelection();
  assert.match(card.text, /No session selected/);
  assert.match(card.text, /\/menu/);
});

test('formatSelectionRemoved says how to choose another session', () => {
  const card = formatSelectionRemoved({ title: 'Gone', sessionId: 'ses_gone', reason: 'archived' });
  assert.match(card.text, /archived/);
  assert.match(card.text, /\/menu/);
  assert.match(card.plain, /Gone/);
});


test('formatNewSession shows the id and project and escapes them', () => {
  const card = formatNewSession({ sessionId: 'ses_<1>', directory: '/repo/My & Co' });
  assert.match(card.text, /ses_&lt;1&gt;/);
  assert.match(card.text, /My &amp; Co/);
  assert.match(card.plain, /ses_<1>/);
  assert.match(card.plain, /The task was sent\./);
  assert.doesNotMatch(card.plain, /continue the session/);
  assert.doesNotMatch(card.plain, /Reply to this message/);
});

test('outgoing turn and new-session messages have no continue footer', () => {
  const finished = formatTurnFinished({ sessionTitle: 'Fix', reply: 'the actual reply', replyTruncated: false });
  const plain = finished.parts.map((part) => part.plain).join('\n');
  assert.match(plain, /the actual reply/);
  assert.doesNotMatch(plain, /continue the session/);
  assert.doesNotMatch(plain, /Reply to this message/);
  assert.ok(finished.rich);
  assert.match(finished.rich.markdown, /the actual reply/);
  assert.doesNotMatch(finished.rich.markdown, /continue the session/);
  assert.doesNotMatch(finished.rich.markdown, /Reply to this message/);

  const created = formatNewSession({ sessionId: 'ses_1', directory: '/repo' });
  assert.match(created.plain, /New session started/);
  assert.match(created.plain, /The task was sent\./);
  assert.doesNotMatch(created.plain, /continue the session/);
});

test('formatStartHelp explains the vestigial API token field', () => {
  const card = formatStartHelp({ configured: false, botUsername: null });
  assert.match(card.plain, /Bot token/);
  assert.match(card.plain, /Integrations/);
});

test('all formatters stay under Telegram\'s message limit', () => {
  const sessions = Array.from({ length: 40 }, (_, i) => ({
    id: `ses_${i}`, title: 'T'.repeat(200), status: 'busy', pendingCount: 2, directory: '/repo/x', updatedAt: 0,
  }));
  const cards = [
    formatHelp(),
    formatTestMessage({ now: 0 }),
    formatStatus({ sessions, now: 1000 }),
    formatNoSelection(),
    formatSelectionRemoved({ sessionId: 'ses_x', reason: 'deleted' }),
  ];
  for (const card of cards) {
    assert.ok(card.text.length <= 4096, `message too long: ${card.text.length}`);
    assert.ok(card.plain.length <= 4096);
  }
});
