'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  classifyTurn,
  isNoReply,
  messageText,
} = require('../service/lib/turn-filter');

const user = (text, extra = {}) => ({ type: 'user', text, ...extra });
const assistant = (text) => ({ type: 'assistant', text });

test('a turn started by a real user message is forwarded', () => {
  const messages = [
    assistant('Done'),
    user('Please fix the parser'),
  ];
  assert.deepEqual(classifyTurn({ messages, reply: 'Done' }), {
    forward: true,
    reason: 'user message',
  });
});

test('a Crew chat turn is suppressed', () => {
  const messages = [
    assistant('Done'),
    user('# Crew chat #Galera project reports\nThread: #Galera project reports (topic)'),
  ];
  const origin = classifyTurn({ messages, reply: 'Done' });
  assert.equal(origin.forward, false);
  assert.equal(origin.reason, 'crew chat');
});

test('a worker or scheduled prompt is suppressed', () => {
  const messages = [
    assistant('Done'),
    user('Run the task', { metadata: { openchamber: { promptedBy: { sessionID: 'ses_lead' } } } }),
  ];
  const origin = classifyTurn({ messages, reply: 'Done' });
  assert.equal(origin.forward, false);
  assert.equal(origin.reason, 'worker/system prompt');

  const scheduled = classifyTurn({
    messages: [assistant('Done'), user('Scheduled work', { metadata: { schedule: { id: 'task_1' } } })],
    reply: 'Done',
  });
  assert.equal(scheduled.forward, false);
  assert.equal(scheduled.reason, 'worker/system prompt');
});

test('synthetic and system messages are not real user turns', () => {
  const messages = [
    assistant('Done'),
    { type: 'synthetic', text: 'system prompt' },
    { type: 'system', text: 'system' },
  ];
  assert.equal(classifyTurn({ messages, reply: 'Done' }).forward, false);
});

test('a newer queued user message does not replace the turn start', () => {
  const messages = [
    user('Next question while the turn was running'),
    assistant('Done'),
    user('Original question'),
  ];
  assert.equal(classifyTurn({ messages, reply: 'Done' }).forward, true);
  assert.equal(classifyTurn({ messages, reply: 'Done' }).reason, 'user message');
});

test('NO REPLY is detected and empty replies are not forwarded', () => {
  assert.equal(isNoReply('NO REPLY'), true);
  assert.equal(isNoReply('  no_reply  '), true);
  assert.equal(isNoReply('Done'), false);
  assert.equal(classifyTurn({ messages: [] }).forward, false);
  assert.deepEqual(classifyTurn({ messages: null }), {
    forward: false,
    reason: 'turn origin unavailable',
  });
});

test('messageText reads top-level text and text content parts', () => {
  assert.equal(messageText({ text: 'hello' }), 'hello');
  assert.equal(messageText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'a\nb');
});
