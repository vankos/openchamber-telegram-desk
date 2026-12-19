'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const { timingSafeEqual } = require('./ids');

const DAY = 24 * 60 * 60 * 1000;

const defaultState = () => ({
  version: 1,
  offset: 0,
  pairedIds: [],
  primaryChatId: null,
  pairCode: null,
  pairAttempts: {},
  messages: {},
  refs: {},
  forms: {},
  permissions: {},
  processedCallbacks: {},
  seenEvents: {},
  seenUpdates: {},
  reactions: {},
  sessionRegistry: {},
  watchedSessions: {},
  lastSessionLists: {},
  menuRefs: {},
  menuPrompts: {},
  selection: null,
  lastProject: null,
  voiceSttUrl: null,
  voiceSttUrlSetAt: null,
  preferences: { notifyMode: null },
  outbox: [],
  recentEvents: [],
  stats: { events: 0, sent: 0, answers: 0, errors: 0, ignored: 0 },
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

const mergeState = (base, incoming) => {
  if (!isObject(incoming)) return base;
  for (const [key, value] of Object.entries(incoming)) {
    if (!(key in base)) continue;
    if (isObject(base[key]) && isObject(value) && !Array.isArray(base[key])) {
      base[key] = { ...base[key], ...value };
    } else if (Array.isArray(base[key]) && Array.isArray(value)) {
      base[key] = value;
    } else if (typeof base[key] === typeof value || base[key] === null) {
      base[key] = value;
    }
  }
  return base;
};

const mapValues = (map) => (isObject(map) ? map : {});

const cleanText = (value) => {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text || null;
};

const normalizeSelection = (value) => {
  if (!isObject(value)) return null;
  const sessionId = cleanText(value.sessionId);
  if (!sessionId) return null;
  const setAt = Number(value.setAt);
  const chatId = Number(value.chatId);
  return {
    sessionId,
    title: cleanText(value.title),
    projectId: cleanText(value.projectId),
    projectName: cleanText(value.projectName),
    directory: cleanText(value.directory),
    chatId: Number.isSafeInteger(chatId) && chatId !== 0 ? chatId : null,
    setAt: Number.isFinite(setAt) && setAt > 0 ? setAt : null,
  };
};

const normalizeProjectTarget = (value) => {
  if (!isObject(value)) return null;
  const id = cleanText(value.id);
  const name = cleanText(value.name);
  const directory = cleanText(value.directory);
  if (!id && !directory) return null;
  const at = Number(value.at);
  return {
    id,
    name,
    directory,
    at: Number.isFinite(at) && at > 0 ? at : null,
  };
};

const pruneByAge = (map, getAt, cutoff, maxEntries = 0) => {
  for (const [key, value] of Object.entries(map)) {
    if (getAt(value) < cutoff) delete map[key];
  }
  if (maxEntries > 0) {
    const keys = Object.keys(map);
    if (keys.length > maxEntries) {
      keys
        .sort((a, b) => getAt(map[a]) - getAt(map[b]))
        .slice(0, keys.length - maxEntries)
        .forEach((key) => delete map[key]);
    }
  }
};

class Store {
  constructor({ dir, clock = Date.now, logger }) {
    if (!dir) throw new Error('Store needs a data directory');
    this.dir = dir;
    this.file = path.join(dir, 'state.json');
    this.clock = clock;
    this.logger = logger;
    this.state = defaultState();
    this._dirty = false;
    this._timer = null;
    this._writing = Promise.resolve();
  }

  async load() {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      const raw = await fs.readFile(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.state = mergeState(defaultState(), parsed);
      // 1.18 stored one global lead. Carry it over as the initial selection so
      // an upgrade does not leave the bot without a target; the project is
      // resolved from the registry when the menu is opened.
      if (!this.state.selection && typeof parsed?.leadSessionId === 'string' && parsed.leadSessionId.trim()) {
        const setAt = Number(parsed.leadSetAt);
        this.state.selection = {
          sessionId: parsed.leadSessionId.trim(),
          title: typeof parsed.leadSessionTitle === 'string' && parsed.leadSessionTitle.trim()
            ? parsed.leadSessionTitle.trim()
            : null,
          projectId: null,
          projectName: null,
          directory: null,
          chatId: null,
          setAt: Number.isFinite(setAt) && setAt > 0 ? setAt : null,
        };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        this.logger?.warn('Could not read state, starting fresh', { code: error?.code, message: error?.message });
        try {
          await fs.rename(this.file, `${this.file}.broken-${this.clock()}`);
        } catch {
          // best effort; a broken file must not stop the service
        }
      }
    }
    this.#normalize();
    this.prune();
    return this.state;
  }

  #normalize() {
    const state = this.state;
    if (!Number.isFinite(state.offset)) state.offset = 0;
    state.offset = Math.max(0, Math.trunc(state.offset));
    if (!Array.isArray(state.pairedIds)) state.pairedIds = [];
    state.pairedIds = state.pairedIds.filter((id) => Number.isSafeInteger(id) && id !== 0);
    if (!Number.isSafeInteger(state.primaryChatId) || state.primaryChatId === 0) state.primaryChatId = null;
    for (const key of ['messages', 'refs', 'forms', 'permissions', 'processedCallbacks', 'seenEvents', 'seenUpdates', 'reactions',
      'sessionRegistry', 'watchedSessions', 'pairAttempts', 'lastSessionLists', 'menuRefs', 'menuPrompts']) {
      state[key] = mapValues(state[key]);
    }
    if (typeof state.voiceSttUrl === 'string') {
      state.voiceSttUrl = state.voiceSttUrl.trim() || null;
    } else {
      state.voiceSttUrl = null;
    }
    if (!state.voiceSttUrl) state.voiceSttUrlSetAt = null;
    else if (!Number.isFinite(state.voiceSttUrlSetAt) || state.voiceSttUrlSetAt <= 0) state.voiceSttUrlSetAt = null;
    state.selection = normalizeSelection(state.selection);
    state.lastProject = normalizeProjectTarget(state.lastProject);
    if (!isObject(state.preferences)) state.preferences = { notifyMode: null };
    if (!['all', 'active', 'off', null].includes(state.preferences.notifyMode)) state.preferences.notifyMode = null;
    if (!Array.isArray(state.outbox)) state.outbox = [];
    if (!Array.isArray(state.recentEvents)) state.recentEvents = [];
    if (!isObject(state.stats)) state.stats = { events: 0, sent: 0, answers: 0, errors: 0, ignored: 0 };
    for (const key of ['events', 'sent', 'answers', 'errors', 'ignored']) {
      if (!Number.isFinite(state.stats[key])) state.stats[key] = 0;
    }
    if (!isObject(state.pairCode)) state.pairCode = null;
  }

  touch() {
    this._dirty = true;
    if (this._timer) return;
    this._timer = setTimeout(() => {
      this._timer = null;
      void this.flush();
    }, 100);
    this._timer.unref?.();
  }

  async flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    if (!this._dirty) return;
    this._dirty = false;
    const data = JSON.stringify(this.state);
    this._writing = this._writing.then(async () => {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const temp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(temp, data, { mode: 0o600 });
      try {
        await fs.rename(temp, this.file);
      } catch (error) {
        if (error?.code !== 'EEXIST' && error?.code !== 'EPERM') throw error;
        await fs.rm(this.file, { force: true });
        await fs.rename(temp, this.file);
      }
    }).catch((error) => {
      this._dirty = true;
      this.logger?.error('Could not save state', { code: error?.code, message: error?.message });
    });
    await this._writing;
  }

  prune() {
    const now = this.clock();
    const state = this.state;
    pruneByAge(state.processedCallbacks, (v) => v?.at ?? 0, now - 3 * DAY, 2000);
    pruneByAge(state.seenEvents, (v) => v ?? 0, now - 7 * DAY, 2000);
    pruneByAge(state.seenUpdates, (v) => v ?? 0, now - DAY, 1000);
    pruneByAge(state.reactions, (v) => v ?? 0, now - 7 * DAY, 2000);
    pruneByAge(state.messages, (v) => v?.at ?? 0, now - 14 * DAY);
    pruneByAge(state.refs, (v) => v?.at ?? 0, now - 14 * DAY);
    for (const [key, form] of Object.entries(state.forms)) {
      const age = now - (form?.updatedAt ?? 0);
      if (form?.closed ? age > DAY : age > 7 * DAY) delete state.forms[key];
    }
    pruneByAge(state.permissions, (v) => v?.at ?? 0, now - 7 * DAY);
    pruneByAge(state.sessionRegistry, (v) => v?.updatedAt ?? 0, now - 30 * DAY);
    pruneByAge(state.watchedSessions, (v) => v ?? 0, now - 2 * DAY);
    for (const [ref, entry] of Object.entries(state.menuRefs)) {
      if (!entry || !Number.isFinite(entry.expiresAt) || entry.expiresAt <= now) delete state.menuRefs[ref];
    }
    const menuKeys = Object.keys(state.menuRefs);
    if (menuKeys.length > 600) {
      menuKeys
        .sort((a, b) => (state.menuRefs[a]?.at ?? 0) - (state.menuRefs[b]?.at ?? 0))
        .slice(0, menuKeys.length - 600)
        .forEach((ref) => delete state.menuRefs[ref]);
    }
    for (const [key, prompt] of Object.entries(state.menuPrompts)) {
      if (!prompt || !Number.isFinite(prompt.expiresAt) || prompt.expiresAt <= now) delete state.menuPrompts[key];
    }
    const promptKeys = Object.keys(state.menuPrompts);
    if (promptKeys.length > 100) {
      promptKeys
        .sort((a, b) => (state.menuPrompts[a]?.at ?? 0) - (state.menuPrompts[b]?.at ?? 0))
        .slice(0, promptKeys.length - 100)
        .forEach((key) => delete state.menuPrompts[key]);
    }
    for (const [key, attempts] of Object.entries(state.pairAttempts)) {
      const fresh = (Array.isArray(attempts) ? attempts : []).filter((at) => at > now - DAY);
      if (fresh.length) state.pairAttempts[key] = fresh.slice(-20);
      else delete state.pairAttempts[key];
    }
    if (state.pairCode && state.pairCode.expiresAt <= now) state.pairCode = null;
    state.outbox = state.outbox
      .filter((item) => (item?.attempts ?? 0) < 8 && (item?.createdAt ?? 0) > now - 2 * DAY)
      .slice(-100);
    state.recentEvents = state.recentEvents.slice(-40);
    this.touch();
  }

  setOffset(value) {
    if (!Number.isFinite(value)) return;
    const next = Math.max(0, Math.trunc(value));
    this.state.offset = Math.max(this.state.offset, next);
    this.touch();
  }

  hasSeenEvent(eventId) {
    return Object.prototype.hasOwnProperty.call(this.state.seenEvents, eventId);
  }

  markEventSeen(eventId) {
    this.state.seenEvents[eventId] = this.clock();
    this.touch();
  }

  hasSeenUpdate(updateId) {
    return Object.prototype.hasOwnProperty.call(this.state.seenUpdates, updateId);
  }

  markUpdateSeen(updateId) {
    this.state.seenUpdates[updateId] = this.clock();
    this.touch();
  }

  reactionHandled(key) {
    return Object.prototype.hasOwnProperty.call(this.state.reactions, key);
  }

  markReaction(key) {
    if (!key) return;
    this.state.reactions[key] = this.clock();
    this.touch();
  }

  callbackOutcome(callbackId) {
    return this.state.processedCallbacks[callbackId] ?? null;
  }

  markCallback(callbackId, outcome) {
    this.state.processedCallbacks[callbackId] = { at: this.clock(), outcome };
    this.touch();
  }

  recordMessage(chatId, messageId, route) {
    if (!Number.isSafeInteger(messageId)) return;
    this.state.messages[`${chatId}:${messageId}`] = {
      sessionId: route.sessionId ?? null,
      sessionTitle: route.sessionTitle ?? null,
      kind: route.kind ?? 'session',
      formKey: route.formKey ?? null,
      at: this.clock(),
    };
    this.touch();
  }

  messageRoute(chatId, messageId) {
    return this.state.messages[`${chatId}:${messageId}`] ?? null;
  }

  addRef(ref, data) {
    this.state.refs[ref] = { ...data, at: this.clock() };
    this.touch();
  }

  getRef(ref) {
    return this.state.refs[ref] ?? null;
  }

  deleteRef(ref) {
    delete this.state.refs[ref];
    this.touch();
  }

  touchSession(sessionId, patch = {}) {
    if (!sessionId) return;
    const current = this.state.sessionRegistry[sessionId] ?? {};
    this.state.sessionRegistry[sessionId] = {
      ...current,
      ...patch,
      sessionId,
      updatedAt: this.clock(),
    };
    this.touch();
  }

  watchSession(sessionId) {
    if (!sessionId) return;
    this.state.watchedSessions[sessionId] = this.clock();
    this.touch();
  }

  /**
   * Drop a session that OpenChamber reported as deleted. Registry and watch entries are
   * removed; message routes stay so old replies still resolve to the session (and fail
   * clearly in the host) instead of being sent somewhere else. Last-list indexes keep
   * their positions with a null hole, so an old list index cannot silently point at a
   * different session.
   */
  forgetSession(sessionId) {
    if (!sessionId) return;
    delete this.state.sessionRegistry[sessionId];
    delete this.state.watchedSessions[sessionId];
    for (const [chatId, ids] of Object.entries(this.state.lastSessionLists)) {
      if (Array.isArray(ids) && ids.includes(sessionId)) {
        this.state.lastSessionLists[chatId] = ids.map((id) => (id === sessionId ? null : id));
      }
    }
    this.touch();
  }

  isWatched(sessionId, ttlMs = DAY) {
    const at = this.state.watchedSessions[sessionId];
    return Number.isFinite(at) && this.clock() - at <= ttlMs;
  }

  addOutbox(item) {
    const entry = {
      id: item.id,
      eventId: item.eventId ?? null,
      chatId: item.chatId,
      text: item.text,
      plain: item.plain ?? null,
      parts: item.parts ?? null,
      rich: item.rich ?? null,
      photos: Array.isArray(item.photos) && item.photos.length ? item.photos : null,
      caption: item.caption ?? null,
      captionPlain: item.captionPlain ?? null,
      sentMedia: item.sentMedia === true,
      sentParts: item.sentParts ?? 0,
      keyboard: item.keyboard ?? null,
      replyToMessageId: item.replyToMessageId ?? null,
      sessionId: item.sessionId ?? null,
      sessionTitle: item.sessionTitle ?? null,
      formKey: item.formKey ?? null,
      permissionRef: item.permissionRef ?? null,
      kind: item.kind ?? 'event',
      attempts: 0,
      nextAt: item.nextAt ?? 0,
      createdAt: this.clock(),
    };
    this.state.outbox.push(entry);
    if (this.state.outbox.length > 100) this.state.outbox.splice(0, this.state.outbox.length - 100);
    this.touch();
    return entry;
  }

  dueOutbox(now = this.clock()) {
    return this.state.outbox
      .filter((item) => (item.nextAt ?? 0) <= now)
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  }

  updateOutbox(id, patch) {
    const item = this.state.outbox.find((entry) => entry.id === id);
    if (item) Object.assign(item, patch);
    this.touch();
    return item ?? null;
  }

  removeOutbox(id) {
    this.state.outbox = this.state.outbox.filter((entry) => entry.id !== id);
    this.touch();
  }

  recordRecent(event) {
    const entry = {
      id: event.id,
      type: event.type,
      sessionId: event.sessionId ?? null,
      sessionTitle: event.sessionTitle ?? null,
      at: event.at ?? this.clock(),
      delivery: event.delivery ?? 'received',
      detail: event.detail ?? null,
    };
    this.state.recentEvents.push(entry);
    if (this.state.recentEvents.length > 40) this.state.recentEvents.splice(0, this.state.recentEvents.length - 40);
    this.touch();
    return entry;
  }

  updateRecent(id, patch) {
    const entry = [...this.state.recentEvents].reverse().find((item) => item.id === id);
    if (entry) Object.assign(entry, patch);
    this.touch();
    return entry ?? null;
  }

  setPairCode(code, ttlMs) {
    const now = this.clock();
    this.state.pairCode = { code, createdAt: now, expiresAt: now + ttlMs };
    this.touch();
  }

  activePairCode() {
    const pair = this.state.pairCode;
    if (!pair || pair.expiresAt <= this.clock()) return null;
    return { code: pair.code, expiresAt: pair.expiresAt };
  }

  consumePairCode(code) {
    const active = this.activePairCode();
    if (!active) return false;
    if (!timingSafeEqual(active.code, code)) return false;
    this.state.pairCode = null;
    this.touch();
    return true;
  }

  pairAttempt(chatId, limit, windowMs) {
    const now = this.clock();
    const key = String(chatId);
    const attempts = (this.state.pairAttempts[key] ?? []).filter((at) => at > now - windowMs);
    if (attempts.length >= limit) {
      this.state.pairAttempts[key] = attempts;
      this.touch();
      return false;
    }
    attempts.push(now);
    this.state.pairAttempts[key] = attempts;
    this.touch();
    return true;
  }

  addPairedId(id) {
    if (!Number.isSafeInteger(id) || id === 0) return;
    if (!this.state.pairedIds.includes(id)) this.state.pairedIds.push(id);
    if (this.state.primaryChatId === null) this.state.primaryChatId = id;
    this.touch();
  }

  removePairedId(id) {
    this.state.pairedIds = this.state.pairedIds.filter((value) => value !== id);
    if (this.state.primaryChatId === id) this.state.primaryChatId = null;
    this.touch();
  }

  setPrimaryChat(id) {
    this.state.primaryChatId = Number.isSafeInteger(id) ? id : null;
    this.touch();
  }

  setNotifyPreference(mode) {
    this.state.preferences.notifyMode = ['all', 'active', 'off'].includes(mode) ? mode : null;
    this.touch();
  }

  /**
   * The session the Telegram menu selected. Events, plain messages, voice
   * notes and photos target it; `chatId` is the chat that made the choice, so
   * question cards return to the same conversation.
   */
  selection() {
    return this.state.selection ? { ...this.state.selection } : null;
  }

  setSelection({ sessionId, title = null, projectId = null, projectName = null, directory = null, chatId = null } = {}) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
    this.state.selection = {
      sessionId: sessionId.trim(),
      title: typeof title === 'string' && title.trim() ? title.trim() : null,
      projectId: typeof projectId === 'string' && projectId.trim() ? projectId.trim() : null,
      projectName: typeof projectName === 'string' && projectName.trim() ? projectName.trim() : null,
      directory: typeof directory === 'string' && directory.trim() ? directory.trim() : null,
      chatId: Number.isSafeInteger(chatId) && chatId !== 0 ? chatId : null,
      setAt: this.clock(),
    };
    this.state.watchedSessions[sessionId.trim()] = this.clock();
    this.touch();
    return this.selection();
  }

  clearSelection() {
    const previous = this.selection();
    this.state.selection = null;
    this.touch();
    return previous;
  }

  setSelectionTitle(title) {
    if (!this.state.selection) return;
    const next = typeof title === 'string' && title.trim() ? title.trim() : null;
    if (next === this.state.selection.title) return;
    this.state.selection.title = next;
    this.touch();
  }

  setSelectionProject({ projectId = null, projectName = null, directory = null } = {}) {
    if (!this.state.selection) return;
    let changed = false;
    if (projectId !== undefined) {
      const next = typeof projectId === 'string' && projectId.trim() ? projectId.trim() : null;
      if (next !== this.state.selection.projectId) {
        this.state.selection.projectId = next;
        changed = true;
      }
    }
    if (projectName !== undefined) {
      const next = typeof projectName === 'string' && projectName.trim() ? projectName.trim() : null;
      if (next !== this.state.selection.projectName) {
        this.state.selection.projectName = next;
        changed = true;
      }
    }
    if (directory !== undefined) {
      const next = typeof directory === 'string' && directory.trim() ? directory.trim() : null;
      if (next !== this.state.selection.directory) {
        this.state.selection.directory = next;
        changed = true;
      }
    }
    if (changed) this.touch();
  }

  setLastProject({ id = null, name = null, directory = null } = {}) {
    this.state.lastProject = {
      id: typeof id === 'string' && id.trim() ? id.trim() : null,
      name: typeof name === 'string' && name.trim() ? name.trim() : null,
      directory: typeof directory === 'string' && directory.trim() ? directory.trim() : null,
      at: this.clock(),
    };
    this.touch();
    return this.lastProject();
  }

  lastProject() {
    return this.state.lastProject ? { ...this.state.lastProject } : null;
  }

  /**
   * The Voice/STT sidecar URL saved from the panel. This is the first source in
   * the voice resolver; null means fall back to VOICE_STT_URL and the default.
   * The value is validated by the service route before it gets here.
   */
  setVoiceSttUrl(url) {
    const next = typeof url === 'string' && url.trim() ? url.trim() : null;
    this.state.voiceSttUrl = next;
    this.state.voiceSttUrlSetAt = next ? this.clock() : null;
    this.touch();
  }

  voiceSidecarUrl() {
    return this.state.voiceSttUrl ?? null;
  }

  setLastSessionList(chatId, sessionIds) {
    this.state.lastSessionLists[String(chatId)] = Array.isArray(sessionIds) ? sessionIds.slice(0, 30) : [];
    this.touch();
  }

  lastSessionList(chatId) {
    return this.state.lastSessionLists[String(chatId)] ?? [];
  }

  addMenuRef(ref, data) {
    this.state.menuRefs[ref] = { ...data, at: this.clock() };
    this.touch();
    return this.state.menuRefs[ref];
  }

  getMenuRef(ref) {
    return this.state.menuRefs[ref] ?? null;
  }

  updateMenuRef(ref, patch) {
    const entry = this.state.menuRefs[ref];
    if (!entry) return null;
    Object.assign(entry, patch, { updatedAt: this.clock() });
    this.touch();
    return entry;
  }

  deleteMenuRef(ref) {
    delete this.state.menuRefs[ref];
    this.touch();
  }

  menuPromptKey(chatId, messageId) {
    return `${chatId}:${messageId}`;
  }

  addMenuPrompt(chatId, messageId, data) {
    const key = this.menuPromptKey(chatId, messageId);
    this.state.menuPrompts[key] = { ...data, at: this.clock() };
    this.touch();
    return this.state.menuPrompts[key];
  }

  getMenuPrompt(chatId, messageId) {
    return this.state.menuPrompts[this.menuPromptKey(chatId, messageId)] ?? null;
  }

  deleteMenuPrompt(chatId, messageId) {
    delete this.state.menuPrompts[this.menuPromptKey(chatId, messageId)];
    this.touch();
  }

  bump(metric, amount = 1) {
    if (!(metric in this.state.stats)) return;
    this.state.stats[metric] += amount;
    this.touch();
  }
}

module.exports = {
  Store,
  defaultState,
  DAY,
};
