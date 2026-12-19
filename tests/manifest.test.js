'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const path = require('node:path');

const { parseManifestJson } = require('@openchamber/sdk/schemas');

const root = path.resolve(__dirname, '..');

test('the packaged manifest parses', () => {
  const parsed = parseManifestJson(readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.equal(parsed.ok, true, parsed.ok ? '' : JSON.stringify(parsed.error));
  const manifest = parsed.manifest;
  assert.equal(manifest.apiVersion, 1);
  assert.equal(manifest.contributes.panel.id, 'telegram-desk');
  assert.equal(manifest.contributes.service.entry, 'service/main.js');
  assert.equal(manifest.contributes.service.keepRunning, true);
  assert.equal(manifest.contributes.sessionControl.answers, true);
  assert.equal(manifest.contributes.sessionEvents.content, true);
  assert.ok(manifest.contributes.sessionEvents.events.includes('session-deleted'));
  assert.ok(manifest.contributes.sessionEvents.events.includes('session-archived'));
  assert.equal(manifest.contributes.integration.settings.find((field) => field.id === 'bot-token').secret, true);
  assert.equal(manifest.contributes.integration.settings.some((field) => field.id === 'media-token'), false);
});

test('all files the host checks at install exist', () => {
  for (const file of ['icon.svg', 'panel/index.html', 'panel/main.js', 'service/main.js']) {
    assert.equal(existsSync(path.join(root, file)), true, `missing ${file}`);
  }
  const html = readFileSync(path.join(root, 'panel/index.html'), 'utf8');
  assert.match(html, /src="\.\/main\.js"/);
  assert.match(html, /id="selection-state"/);
  assert.match(html, /id="selection-session"/);
  assert.match(html, /id="selection-project"/);
  assert.doesNotMatch(html, /lead-session/);
  assert.doesNotMatch(html, /crew-notify-toggle/);
  const panel = readFileSync(path.join(root, 'panel/main.js'), 'utf8');
  assert.ok(!/^\s*(import|export)\s/m.test(panel), 'panel bundle must be a classic IIFE');
  assert.doesNotMatch(panel, /\/lead/);
  assert.doesNotMatch(panel, /\/crew-notify/);
});

test('the panel keeps the host theme and accessible controls', () => {
  const html = readFileSync(path.join(root, 'panel/index.html'), 'utf8');
  const css = readFileSync(path.join(root, 'panel/style.css'), 'utf8');
  const source = readFileSync(path.join(root, 'panel/src/main.mjs'), 'utf8');

  assert.match(html, /for="voice-sidecar-url"/);
  assert.match(html, /aria-label="GigaAM sidecar URL"/);
  assert.match(html, /id="remove-dialog"/);
  assert.match(html, /id="retry-button"/);
  assert.match(html, /id="notify-reset"/);
  assert.match(html, /id="voice-card" class="card details-card/);

  // The SDK exposes --surface-* and --oc-*; --background/--card/... alone would
  // keep the light fallbacks in a dark app.
  for (const [token, alias] of [
    ['--td-bg', '--surface-background'],
    ['--td-fg', '--surface-foreground'],
    ['--td-card', '--surface-elevated'],
    ['--td-border', '--interactive-border'],
    ['--td-muted', '--surface-muted'],
    ['--td-muted-fg', '--surface-muted-foreground'],
    ['--td-success-text', '--success-text'],
    ['--td-warning-text', '--warning-text'],
    ['--td-error-text', '--error-text'],
  ]) {
    assert.ok(css.includes(`${token}: var(${alias}`), `${token} must prefer ${alias}`);
  }

  assert.doesNotMatch(source, /✅|❌|❓|🔐|🟡|🆕/u);
  assert.match(source, /aria-label', `Remove chat/);
});
