'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The OpenChamber app origin is not injected into a host service. The service
// discovers it from an explicit env override or the desktop settings file the
// app writes itself. This is used for photo prompts and voice fallback only.

const trim = (value) => String(value ?? '').trim();

const normalizeBase = (value) => {
  const raw = trim(value);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return null;
    return url.origin;
  } catch {
    return null;
  }
};

const settingsFiles = ({ env = process.env, homeDir = os.homedir() } = {}) => {
  const files = [];
  if (trim(env.OPENCHAMBER_SETTINGS_FILE)) files.push(trim(env.OPENCHAMBER_SETTINGS_FILE));
  const configHome = trim(env.XDG_CONFIG_HOME) || path.join(homeDir, '.config');
  files.push(path.join(configHome, 'openchamber', 'settings.json'));
  if (trim(env.APPDATA)) files.push(path.join(env.APPDATA, 'openchamber', 'settings.json'));
  if (trim(env.LOCALAPPDATA)) files.push(path.join(env.LOCALAPPDATA, 'openchamber', 'settings.json'));
  return [...new Set(files)];
};

const readDesktopPort = ({ env = process.env, homeDir = os.homedir(), fsImpl = fs } = {}) => {
  for (const file of settingsFiles({ env, homeDir })) {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
      const port = Number(parsed?.desktopLocalPort);
      if (Number.isInteger(port) && port > 0 && port < 65_536) return port;
    } catch {
      // A missing settings file is normal outside the desktop app.
    }
  }
  return null;
};

const discoverAppBases = ({ env = process.env, homeDir = os.homedir(), fsImpl = fs } = {}) => {
  const bases = [];
  const add = (value) => {
    const base = normalizeBase(value);
    if (base && !bases.includes(base)) bases.push(base);
  };
  add(env.TELEGRAM_DESK_APP_URL);
  add(env.OPENCHAMBER_APP_URL);
  add(env.OPENCHAMBER_AGENT_TOOL_URL);
  const configuredPort = Number(env.TELEGRAM_DESK_APP_PORT || env.OPENCHAMBER_APP_PORT || 0);
  const port = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort < 65_536
    ? configuredPort
    : readDesktopPort({ env, homeDir, fsImpl });
  if (port) {
    const host = trim(env.OPENCHAMBER_HOST) || '127.0.0.1';
    add(`http://${host}:${port}`);
    add(`http://127.0.0.1:${port}`);
  }
  return bases;
};

module.exports = {
  discoverAppBases,
  normalizeBase,
  readDesktopPort,
  settingsFiles,
};
