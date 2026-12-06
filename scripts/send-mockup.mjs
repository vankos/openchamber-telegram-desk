#!/usr/bin/env node
// Send mockup screenshots to the bound Telegram chat through Telegram Desk's
// guest-service proxy. The lead-only token is read from the TD data folder and
// never printed or put into the /media JSON body.
//
// Usage:
//   node scripts/send-mockup.mjs --caption "Login screen" --text "Please approve" shot1.png shot2.png
//   TELEGRAM_DESK_MEDIA_TOKEN_FILE=C:\path\media-token node scripts/send-mockup.mjs shot.png

import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const parseArgs = (argv) => {
  const options = { images: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value === '--caption') options.caption = argv[++index] ?? '';
    else if (value === '--text') options.text = argv[++index] ?? '';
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

const usage = `Usage: node scripts/send-mockup.mjs [--caption TEXT] [--text TEXT] [--token-file PATH] IMAGE...`;

const main = async () => {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(usage);
    return;
  }
  if (!options.images.length) throw new Error(usage);
  const endpoint = process.env.OPENCHAMBER_AGENT_TOOL_URL;
  if (!endpoint) throw new Error('OPENCHAMBER_AGENT_TOOL_URL is not set; run this inside an OpenChamber agent session.');

  const mediaToken = await readToken(options.tokenFile);
  const app = new URL(endpoint).origin;
  const mediaBody = { images: options.images };
  if (options.caption) mediaBody.caption = options.caption;
  if (options.text) mediaBody.text = options.text;

  const response = await fetch(`${app}/api/guests/telegram-desk/service/request`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      method: 'POST',
      path: '/media',
      query: { mediaToken },
      body: JSON.stringify(mediaBody),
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
  console.log(`Sent ${result.images?.length ?? 0} image(s) to chat ${result.chatId}.`);
};

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
