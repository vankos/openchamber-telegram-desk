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
  formatCrewTaskNotice,
  formatStatus,
  formatSessions,
  formatDigest,
  formatStartHelp,
  formatHelp,
  formatNewSession,
  formatTestMessage,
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

test('formatCrewTaskNotice names all workers, outcome, duration and a bounded summary', () => {
  const workers = [
    { id: 'wrk_a', name: 'Ada' },
    { id: 'wrk_b', name: 'Bea' },
  ];
  const card = formatCrewTaskNotice({
    task: {
      id: 'ctask_1',
      title: 'Ship the card',
      status: 'done',
      outcome: 'done',
      workers,
      startedAt: 10_000,
      finishedAt: 70_000,
      report: { outcome: 'done', summary: 'The card ships.', workers },
    },
    now: 70_000,
  });
  assert.match(card.text, /Crew task done/);
  assert.match(card.text, /Ship the card/);
  assert.match(card.text, /Workers: Ada, Bea/);
  assert.match(card.text, /Outcome: done · 1m/);
  assert.match(card.text, /The card ships/);
  assert.doesNotMatch(card.plain, /Reply to this message/i, 'no continue footer');
  assert.doesNotMatch(card.plain, /continue the session/i);
});

test('formatCrewTaskNotice handles a failed task and clips the summary', () => {
  const long = 'x'.repeat(900);
  const card = formatCrewTaskNotice({
    task: {
      id: 'ctask_2',
      title: 'Break it',
      status: 'failed',
      workers: [{ id: 'wrk_a', name: 'Ada' }],
      startedAt: 10_000,
      finishedAt: 40_000,
      error: 'exit 1',
      report: { outcome: 'failed', summary: long },
    },
    now: 40_000,
  });
  assert.match(card.text, /Crew task failed/);
  assert.match(card.text, /Workers: Ada/);
  assert.match(card.text, /Outcome: failed · 30s/);
  assert.match(card.plain, /…/);
  assert.ok(card.plain.length < 1000, 'the summary is bounded');
  assert.doesNotMatch(card.plain, /Reply to this message/i);
});

test('formatStatus shows work counts and escapes busy session titles', () => {
  const card = formatStatus({
    sessions: [
      { id: 'ses_a', title: '<b>A</b>', status: 'waiting', pendingCount: 2, directory: '/repo/a' },
      { id: 'ses_b', title: 'B', status: 'busy', pendingCount: 0, directory: '/repo/b' },
      { id: 'ses_c', title: 'C', status: 'idle', pendingCount: 0, directory: null },
    ],
    now: 1000,
  });
  assert.match(card.text, /1 busy · 1 waiting/);
  assert.match(card.text, /&lt;b&gt;A&lt;\/b&gt;/);
  assert.ok(card.text.indexOf('&lt;b&gt;A') < card.text.indexOf('<b>B</b>'));
  assert.doesNotMatch(card.text, /<b>C<\/b>/);
});

test('formatSessions numbers busy sessions and keeps readable IDs', () => {
  const card = formatSessions({
    sessions: [{ id: 'ses_1234567890', title: 'Title', status: 'busy', directory: '/repo/x', updatedAt: 0 }],
    now: 1000,
  });
  assert.match(card.text, /1\./);
  assert.match(card.text, /ses_1234567890/);
});

test('formatSessions shows crew work, queued tasks and one lead line', () => {
  const card = formatSessions({
    lead: { id: 'ses_lead', title: 'Lead project', status: 'busy' },
    sessions: [
      { id: 'ses_lead', title: 'Lead project', status: 'busy', updatedAt: 900 },
      { id: 'ses_other', title: 'Other project', status: 'busy', updatedAt: 800 },
      { id: 'ses_idle', title: 'Idle project', status: 'idle', updatedAt: 700 },
    ],
    crew: {
      workers: [
        { id: 'w1', name: 'Forge', profession: 'Extension developer', status: 'busy' },
        { id: 'w2', name: 'Voice', profession: 'STT engineer', status: 'idle', lastTask: { title: 'STT test', at: 500 } },
      ],
      tasks: [
        { id: 't1', workerId: 'w1', title: 'Telegram: work view', status: 'running', startedAt: 900 },
        { id: 't2', workerId: 'w1', title: 'CC Now: stale questions', status: 'queued', queuedAt: 950 },
      ],
    },
    now: 1000,
  });
  assert.match(card.text, /Crew<\/b> · 2 workers · 1 busy · 1 idle/);
  assert.match(card.text, /Forge/);
  assert.match(card.text, /▶ <b>Telegram: work view<\/b>/);
  assert.match(card.text, /⏳ <b>CC Now: stale questions<\/b> · queued/);
  assert.match(card.text, /last: STT test/);
  assert.match(card.text, /Other project/);
  assert.doesNotMatch(card.text, /Idle project/);
  assert.equal((card.text.match(/Lead project/g) ?? []).length, 1);
});

test('formatStatus explains when Chamber Control is absent', () => {
  const card = formatStatus({
    sessions: [{ id: 'ses_busy', title: 'Busy project', status: 'waiting', updatedAt: 900 }],
    crew: null,
    now: 1000,
  });
  assert.match(card.text, /Crew unavailable/);
  assert.match(card.text, /Chamber Control is not answering/);
  assert.match(card.text, /Busy project/);
  assert.match(card.text, /Lead: <i>none/);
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

test('formatDigest reports counts and pending answers', () => {
  const card = formatDigest({
    sessions: [
      { id: 'ses_a', title: 'A', status: 'waiting' },
      { id: 'ses_b', title: 'B', status: 'busy' },
    ],
    pending: { questions: 1, permissions: 2 },
    recentEvents: [
      { type: 'turn-finished', sessionId: 'ses_a', sessionTitle: 'A', at: 900, delivery: 'sent' },
      { type: 'turn-failed', sessionId: 'ses_b', sessionTitle: 'B', at: 950, delivery: 'failed' },
    ],
    since: 0,
    now: 1000,
  });
  assert.match(card.text, /1 busy/);
  assert.match(card.text, /1 question/);
  assert.match(card.text, /2 permissions/);
  assert.match(card.text, /not delivered/);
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
  const crew = {
    workers: Array.from({ length: 40 }, (_, i) => ({
      id: `w_${i}`, name: `Worker ${i}`, profession: 'P'.repeat(120), status: 'busy', lastTask: { title: 'L'.repeat(200), at: 1 },
    })),
    tasks: Array.from({ length: 40 }, (_, i) => ({
      id: `t_${i}`, workerId: `w_${i}`, title: 'Q'.repeat(200), status: i % 2 ? 'running' : 'queued', startedAt: 1, queuedAt: 1,
    })),
  };
  const cards = [
    formatHelp(),
    formatTestMessage({ now: 0 }),
    formatStatus({ sessions, crew, now: 1000 }),
    formatSessions({ sessions, crew, now: 1000 }),
  ];
  for (const card of cards) {
    assert.ok(card.text.length <= 4096, `message too long: ${card.text.length}`);
    assert.ok(card.plain.length <= 4096);
  }
});
