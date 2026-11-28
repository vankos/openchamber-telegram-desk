'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const helper = () => import('../panel/src/lead-picker.mjs');

test('transient host errors are recognized', async () => {
  const { isTransientHostError } = await helper();
  assert.equal(isTransientHostError({ code: 'HOST_TIMEOUT' }), true);
  assert.equal(isTransientHostError({ code: 'HOST_UNAVAILABLE' }), true);
  assert.equal(isTransientHostError({ code: 'NO_SERVICE' }), false);
  assert.equal(isTransientHostError(null), false);
});

test('the lead session picker has a local retry message for every failure class', async () => {
  const { sessionListErrorText } = await helper();
  assert.match(sessionListErrorText({ code: 'HOST_TIMEOUT' }), /did not answer in time/);
  assert.match(sessionListErrorText({ code: 'NO_SERVICE' }), /not approved/);
  assert.match(sessionListErrorText({ code: 'DISABLED' }), /paused/);
  assert.match(sessionListErrorText({ code: 'REQUEST_FAILED' }), /did not answer/);
  assert.equal(sessionListErrorText({ message: 'custom failure' }), 'custom failure');
  assert.equal(sessionListErrorText(null), '');
});
