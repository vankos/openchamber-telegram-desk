'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('../service/lib/store');

const makeStore = async (clock = () => 1_000) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-store-'));
  const store = new Store({ dir, clock });
  await store.load();
  return { dir, store };
};

test('persists offset, message routes, refs, callbacks and pair state', async () => {
  const { dir, store } = await makeStore();
  store.setOffset(42);
  store.recordMessage(100, 7, { sessionId: 'ses_1', sessionTitle: 'Fix', kind: 'form', formKey: 'ses_1:frm_1' });
  store.addRef('ab12cd34ef', { kind: 'question', sessionId: 'ses_1', formId: 'frm_1', fieldKey: 'choice', value: 'yes' });
  store.markCallback('cb1', 'answered');
  store.markEventSeen('evt1');
  store.markUpdateSeen(99);
  store.addPairedId(100);
  await store.flush();

  const reloaded = new Store({ dir, clock: () => 2_000 });
  await reloaded.load();
  assert.equal(reloaded.state.offset, 42);
  assert.deepEqual(reloaded.messageRoute(100, 7), {
    sessionId: 'ses_1',
    sessionTitle: 'Fix',
    kind: 'form',
    formKey: 'ses_1:frm_1',
    at: 1_000,
  });
  assert.equal(reloaded.getRef('ab12cd34ef').value, 'yes');
  assert.deepEqual(reloaded.callbackOutcome('cb1'), { at: 1_000, outcome: 'answered' });
  assert.equal(reloaded.hasSeenEvent('evt1'), true);
  assert.equal(reloaded.hasSeenUpdate(99), true);
  assert.deepEqual(reloaded.state.pairedIds, [100]);
  assert.equal(reloaded.state.primaryChatId, 100);
});

test('pair codes expire and are single use', async () => {
  let now = 1_000;
  const { store } = await makeStore(() => now);
  store.setPairCode('ABCD2345', 10_000);
  assert.equal(store.consumePairCode('ABCD2345'), true);
  assert.equal(store.consumePairCode('ABCD2345'), false);

  store.setPairCode('EFGH6789', 10_000);
  now = 20_000;
  assert.equal(store.consumePairCode('EFGH6789'), false);
  assert.equal(store.activePairCode(), null);
});

test('pair attempts are limited per window', async () => {
  let now = 1_000;
  const { store } = await makeStore(() => now);
  assert.equal(store.pairAttempt(5, 2, 10_000), true);
  assert.equal(store.pairAttempt(5, 2, 10_000), true);
  assert.equal(store.pairAttempt(5, 2, 10_000), false);
  now += 11_000;
  assert.equal(store.pairAttempt(5, 2, 10_000), true);
});

test('outbox persists, updates and removes entries', async () => {
  const { dir, store } = await makeStore();
  const item = store.addOutbox({
    chatId: 1,
    text: '<b>Hi</b>',
    keyboard: [[{ text: 'A', callback_data: 'td1:q:ab12cd34ef' }]],
    parts: [{ text: '<b>Hi</b>', plain: 'Hi' }, { text: 'there', plain: 'there' }],
    rich: { markdown: '**Hi**' },
  });
  assert.equal(store.dueOutbox(1_000).length, 1);
  store.updateOutbox(item.id, { attempts: 2, nextAt: 5_000, sentParts: 1 });
  assert.equal(store.dueOutbox(2_000).length, 0);
  await store.flush();
  const reloaded = new Store({ dir, clock: () => 3_000 });
  await reloaded.load();
  assert.equal(reloaded.state.outbox[0].text, '<b>Hi</b>');
  assert.equal(reloaded.state.outbox[0].parts.length, 2);
  assert.equal(reloaded.state.outbox[0].rich.markdown, '**Hi**');
  assert.equal(reloaded.state.outbox[0].sentParts, 1);
  reloaded.removeOutbox(item.id);
  assert.equal(reloaded.state.outbox.length, 0);
});

test('recent events are bounded and can be updated by id', async () => {
  const { store } = await makeStore();
  for (let index = 0; index < 50; index += 1) {
    store.recordRecent({ id: `evt_${index}`, type: 'turn-finished', sessionId: 'ses_1', at: index });
  }
  assert.equal(store.state.recentEvents.length, 40);
  store.updateRecent('evt_49', { delivery: 'sent' });
  assert.equal(store.state.recentEvents.at(-1).delivery, 'sent');
});

test('prune removes old callbacks, refs, forms and expired pair codes', async () => {
  let now = 10_000_000_000;
  const { store } = await makeStore(() => now);
  store.state.processedCallbacks.old = { at: 0, outcome: 'answered' };
  store.state.refs.oldref1234 = { kind: 'question', at: 0 };
  store.state.forms.old = { updatedAt: 0, closed: false, sessionId: 'ses_1' };
  store.state.pairCode = { code: 'ABCD2345', createdAt: 0, expiresAt: 100 };

  store.prune();
  assert.equal(store.callbackOutcome('old'), null);
  assert.equal(store.getRef('oldref1234'), null);
  assert.equal(store.state.forms.old, undefined);
  assert.equal(store.state.pairCode, null);
});

test('last session list is persisted per chat', async () => {
  const { dir, store } = await makeStore();
  store.setLastSessionList(5, ['a', 'b', 'c']);
  assert.deepEqual(store.lastSessionList(5), ['a', 'b', 'c']);
  await store.flush();
  const reloaded = new Store({ dir });
  await reloaded.load();
  assert.deepEqual(reloaded.lastSessionList(5), ['a', 'b', 'c']);
});

test('menu refs and prompts survive a reload and expire on prune', async () => {
  let now = 1_000;
  const { dir, store } = await makeStore(() => now);
  store.addMenuRef('ab12cd34ef', {
    kind: 'menu',
    chatId: 100,
    messageId: 7,
    screen: { name: 'now' },
    action: null,
    expiresAt: now + 60_000,
  });
  store.addMenuPrompt(100, 7, { name: 'find.search', expiresAt: now + 60_000 });
  assert.equal(store.getMenuRef('ab12cd34ef').screen.name, 'now');
  assert.equal(store.getMenuPrompt(100, 7).name, 'find.search');
  await store.flush();

  const reloaded = new Store({ dir, clock: () => now });
  await reloaded.load();
  assert.equal(reloaded.getMenuRef('ab12cd34ef').chatId, 100);
  assert.equal(reloaded.getMenuPrompt(100, 7).name, 'find.search');

  now += 61_000;
  reloaded.prune();
  assert.equal(reloaded.getMenuRef('ab12cd34ef'), null);
  assert.equal(reloaded.getMenuPrompt(100, 7), null);
});

test('the selected session survives a reload and keeps its project', async () => {
  let now = 1_000;
  const { dir, store } = await makeStore(() => now);
  store.setSelection({
    sessionId: 'ses_selected',
    title: 'Selected session',
    projectId: 'prj_1',
    projectName: 'Telegram Desk',
    directory: 'C:\\repo',
    chatId: 100,
  });
  assert.deepEqual(store.selection(), {
    sessionId: 'ses_selected',
    title: 'Selected session',
    projectId: 'prj_1',
    projectName: 'Telegram Desk',
    directory: 'C:\\repo',
    chatId: 100,
    setAt: 1_000,
  });
  store.setLastProject({ id: 'prj_1', name: 'Telegram Desk', directory: 'C:\\repo' });
  await store.flush();

  now = 5_000;
  const reloaded = new Store({ dir, clock: () => now });
  await reloaded.load();
  assert.equal(reloaded.selection().sessionId, 'ses_selected');
  assert.equal(reloaded.selection().projectName, 'Telegram Desk');
  assert.equal(reloaded.lastProject().id, 'prj_1');
  reloaded.setSelectionTitle('Renamed session');
  assert.equal(reloaded.selection().title, 'Renamed session');
  reloaded.clearSelection();
  assert.equal(reloaded.selection(), null);
});

test('a legacy lead becomes the initial selection on load', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'telegram-desk-store-lead-'));
  try {
    await fs.writeFile(path.join(dir, 'state.json'), JSON.stringify({
      version: 1,
      leadSessionId: 'ses_old_lead',
      leadSessionTitle: 'Old lead',
      leadSetAt: 700,
      leadPaused: true,
    }));
    const store = new Store({ dir, clock: () => 1_000 });
    await store.load();
    assert.equal(store.selection().sessionId, 'ses_old_lead');
    assert.equal(store.selection().title, 'Old lead');
    assert.equal(store.selection().setAt, 700);
    assert.equal('leadSessionId' in store.state, false);
    assert.equal('leadPaused' in store.state, false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
