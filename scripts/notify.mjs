#!/usr/bin/env node
// Send a lead-only typed notification (started / result / question) through
// Telegram Desk's guest-service proxy. The media token is read from the TD data
// folder and never printed or placed in the /notify JSON body.
//
// Usage:
//   node scripts/notify.mjs --type started --text "Task picked up"
//   node scripts/notify.mjs --type result --text "Done" --image C:\...\proof.png
//   node scripts/notify.mjs --type question --text "Which branch?" --request-id q-42

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const parseArgs = (argv) => {
  const options = { images: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--type') options.type = argv[++index] ?? '';
    else if (value === '--text') options.text = argv[++index] ?? '';
    else if (value === '--image') options.images.push(argv[++index] ?? '');
    else if (value === '--request-id') options.requestId = argv[++index] ?? '';
    else if (value === '--session') options.sessionId = argv[++index] ?? '';
    else if (value === '--token-file') options.tokenFile = argv[++index] ?? '';
    else if (value === '--help' || value === '-h') options.help = true;
    else if (value.startsWith('--')) throw new Error(`Unknown option: ${value}`);
    else options.images.push(value);
  }
  return options;
};

const candidateTokenFiles = () => {
  if (process.env.TELEGRAM_DESK_MEDIA_TOKEN_FILE) return [process.env.TELEGRAM_DESK_MEDIA_TOKEN_FILE];
  if (process.env.OPENCHAMBER_SERVICE_DATA_DIR) {
    return [join(process.env.OPENCHAMBER_SERVICE_DATA_DIR, 'media-token')];
  }
  const candidates = [];
  if (process.env.XDG_CONFIG_HOME) {
    candidates.push(join(process.env.XDG_CONFIG_HOME, 'openchamber', 'guest-data', 'telegram-desk', 'media-token'));
  }
  candidates.push(join(homedir(), '.config', 'openchamber', 'guest-data', 'telegram-desk', 'media-token'));
  if (process.env.APPDATA) {
    candidates.push(join(process.env.APPDATA, 'openchamber', 'guest-data', 'telegram-desk', 'media-token'));
  }
  return candidates;
};

const readToken = async (explicit) => {
  const files = explicit ? [explicit] : candidateTokenFiles();
  for (const file of files) {
    try {
      const token = (await readFile(file, 'utf8')).trim();
      if (token) return token;
    } catch {
      // Try the next known data folder.
    }
  }
  throw new Error(`Telegram Desk media token not found. Tried: ${files.join(', ')}`);
};

const usage = 'Usage: node scripts/notify.mjs --type started|result|question [--text TEXT] [--image PATH]... [--request-id ID] [--session LEAD_SESSION_ID] [--token-file PATH]';

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    return;
  }
  if (!['started', 'result', 'question'].includes(options.type)) throw new Error(usage);
  const endpoint = process.env.OPENCHAMBER_AGENT_TOOL_URL;
  if (!endpoint) throw new Error('OPENCHAMBER_AGENT_TOOL_URL is not set; run this inside an OpenChamber agent session.');

  const mediaToken = await readToken(options.tokenFile);
  const sessionId = options.sessionId || process.env.OPENCODE_SESSION_ID;
  if (!sessionId) throw new Error('Pass --session <lead session id> or run inside the lead session.');
  const app = new URL(endpoint).origin;
  const notifyBody = { type: options.type, sessionId };
  if (options.text) notifyBody.text = options.text;
  if (options.images.length) notifyBody.images = options.images.filter(Boolean);
  if (options.requestId) notifyBody.requestId = options.requestId;

  const response = await fetch(`${app}/api/guests/telegram-desk/service/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      method: 'POST',
      path: '/notify',
      query: { mediaToken },
      body: JSON.stringify(notifyBody),
    }),
  });
  const envelope = await response.json().catch(() => null);
  let result = null;
  try {
    result = JSON.parse(envelope?.body ?? '{}');
  } catch {
    result = null;
  }
  if (!envelope || envelope.status !== 200 || !result?.ok) {
    console.error(JSON.stringify(result ?? envelope ?? { error: `HTTP ${response.status}` }, null, 2));
    process.exitCode = 1;
    return;
  }
  console.log(`Sent ${result.type}${result.duplicate ? ' (duplicate ignored)' : ''} to chat ${result.chatId}.`);
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
