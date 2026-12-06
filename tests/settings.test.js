'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { normalizeSettings, maskToken } = require('../service/lib/settings');

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';

test('normalizes the bot token and allowlist', () => {
  const settings = normalizeSettings({
    'bot-token': ` ${TOKEN} `,
    allowlist: '100, -200, nope',
    notify: 'active',
  });
  assert.equal(settings.botToken, TOKEN);
  assert.equal(settings.tokenPresent, true);
  assert.equal(settings.tokenLooksValid, true);
  assert.deepEqual(settings.settingsAllowlist, [100, -200]);
  assert.deepEqual(settings.invalidAllowlist, ['nope']);
  assert.equal(settings.notifySetting, 'active');
});

test('defaults turn notifications to all', () => {
  assert.equal(normalizeSettings({}).notifySetting, 'all');
  assert.equal(normalizeSettings({ notify: 'nonsense' }).notifySetting, 'all');
});

test('marks malformed tokens without exposing them', () => {
  const settings = normalizeSettings({ 'bot-token': 'definitely-not-a-token' });
  assert.equal(settings.botToken, null);
  assert.equal(settings.tokenPresent, true);
  assert.equal(settings.tokenLooksValid, false);
});

test('normalizes the lead-only media token and reports weak values', () => {
  const token = 'a'.repeat(32);
  const valid = normalizeSettings({ 'media-token': ` ${token} ` });
  assert.equal(valid.mediaToken, token);
  assert.equal(valid.mediaTokenPresent, true);
  assert.equal(valid.mediaTokenInvalid, false);

  const short = normalizeSettings({ 'media-token': 'short' });
  assert.equal(short.mediaToken, null);
  assert.equal(short.mediaTokenPresent, true);
  assert.equal(short.mediaTokenInvalid, true);

  const spaced = normalizeSettings({ 'media-token': 'has a space inside the token' });
  assert.equal(spaced.mediaToken, null);
  assert.equal(spaced.mediaTokenInvalid, true);

  const whitespace = normalizeSettings({ 'media-token': '   ' });
  assert.equal(whitespace.mediaToken, null);
  assert.equal(whitespace.mediaTokenPresent, true);
  assert.equal(whitespace.mediaTokenInvalid, true);

  const long = normalizeSettings({ 'media-token': 'a'.repeat(201) });
  assert.equal(long.mediaToken, null);
  assert.equal(long.mediaTokenPresent, true);
  assert.equal(long.mediaTokenInvalid, true);

  const minimum = normalizeSettings({ 'media-token': 'a'.repeat(20) });
  assert.equal(minimum.mediaToken, 'a'.repeat(20));
  assert.equal(minimum.mediaTokenInvalid, false);
  const belowMinimum = normalizeSettings({ 'media-token': 'a'.repeat(19) });
  assert.equal(belowMinimum.mediaTokenInvalid, true);
  const maximum = normalizeSettings({ 'media-token': 'a'.repeat(200) });
  assert.equal(maximum.mediaToken, 'a'.repeat(200));
  assert.equal(maximum.mediaTokenInvalid, false);
  const padded = normalizeSettings({ 'media-token': `  ${'a'.repeat(32)}  ` });
  assert.equal(padded.mediaToken, 'a'.repeat(32));
  assert.equal(padded.mediaTokenInvalid, false);
  const empty = normalizeSettings({ 'media-token': '' });
  assert.equal(empty.mediaTokenPresent, false);
  assert.equal(empty.mediaTokenInvalid, false);

  const absent = normalizeSettings({});
  assert.equal(absent.mediaToken, null);
  assert.equal(absent.mediaTokenPresent, false);
  assert.equal(absent.mediaTokenInvalid, false);
});

test('maskToken shows only the numeric bot id', () => {
  assert.equal(maskToken(TOKEN), '123456:…');
  assert.equal(maskToken(''), '');
});
