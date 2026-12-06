'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const { timingSafeEqual } = require('./ids');

const TOKEN_FILE = 'media-token';
const TOKEN_BYTES = 32;
const MIN_TOKEN_CHARS = 20;
const MAX_TOKEN_CHARS = 200;

const validToken = (value) => {
  const token = typeof value === 'string' ? value.trim() : '';
  if (token.length < MIN_TOKEN_CHARS || token.length > MAX_TOKEN_CHARS) return null;
  if (/\s/.test(token)) return null;
  return token;
};

const generateToken = () => crypto.randomBytes(TOKEN_BYTES).toString('base64url');

/**
 * The host guest-service proxy carries no caller identity, so the lead proves
 * it is the lead with a secret that TD generates and keeps outside logs,
 * requests and responses. A fixed token can override it from the integration
 * settings; otherwise the file is the source of truth.
 */
const createMediaAuth = ({
  dataDir,
  logger = null,
} = {}) => {
  const file = path.join(dataDir, TOKEN_FILE);
  let token = null;

  const load = async () => {
    try {
      const stored = validToken(await fs.readFile(file, 'utf8'));
      if (stored) {
        token = stored;
        return token;
      }
    } catch {
      // A missing token file is the normal first start.
    }
    token = generateToken();
    try {
      await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
      await fs.writeFile(file, `${token}\n`, { mode: 0o600 });
      logger?.debug?.('Generated the lead-only media token file', { file });
    } catch (error) {
      // Keep the in-memory token; the endpoint still works until restart.
      logger?.warn?.('Could not persist the lead-only media token file', { code: error?.code });
    }
    return token;
  };

  const verify = (provided, override = null) => {
    const expected = validToken(override) || token;
    const actual = validToken(provided);
    if (!expected || !actual) return false;
    return timingSafeEqual(actual, expected);
  };

  return {
    file,
    load,
    verify,
    get token() {
      return token;
    },
    get tokenPath() {
      return file;
    },
  };
};

module.exports = {
  MAX_TOKEN_CHARS,
  MIN_TOKEN_CHARS,
  TOKEN_FILE,
  createMediaAuth,
  generateToken,
  validToken,
};
