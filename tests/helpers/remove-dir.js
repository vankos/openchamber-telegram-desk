'use strict';

const fs = require('node:fs/promises');

const RETRYABLE = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EACCES']);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Test cleanup helper. A Store can still have its 100 ms write timer running
 * when a test removes the directory, which makes fs.rm fail with ENOTEMPTY on
 * Windows. Flush the store when known, then retry the removal a few times.
 */
const removeDir = async (target, { store = null, ...options } = {}) => {
  if (typeof store?.flush === 'function') await store.flush();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      await fs.rm(target, { recursive: true, force: true, ...options });
      return;
    } catch (error) {
      if (!RETRYABLE.has(error?.code) || attempt === 7) throw error;
      await delay(20 * (attempt + 1));
    }
  }
};

module.exports = { removeDir };
