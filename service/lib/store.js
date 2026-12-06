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
  leadSessionId: null,
  leadSessionTitle: null,
  leadSetAt: null,
  leadPaused: false,
  voiceSttUrl: null,
  voiceSttUrlSetAt: null,
  crewNotices: {
    enabled: true,
    initialized: false,
    cursor: 0,
    notified: {},
    lastPollAt: 0,
    lastSentAt: 0,
    wakes: 0,
    lastWakeAt: 0,
    lastError: null,
  },
  preferences: { notifyMode: null },
  outbox: [],
  typedNotifies: {},
  recentEvents: [],
  lastDigestAt: {},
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
      'sessionRegistry', 'watchedSessions', 'pairAttempts', 'lastDigestAt', 'lastSessionLists', 'menuRefs', 'menuPrompts']) {
      state[key] = mapValues(state[key]);
    }
    if (typeof state.leadSessionId === 'string') {
      state.leadSessionId = state.leadSessionId.trim() || null;
    } else {
      state.leadSessionId = null;
    }
    if (!state.leadSessionId) {
      state.leadSessionTitle = null;
      state.leadSetAt = null;
    } else {
      if (typeof state.leadSessionTitle !== 'string' || !state.leadSessionTitle.trim()) state.leadSessionTitle = null;
      if (!Number.isFinite(state.leadSetAt) || state.leadSetAt <= 0) state.leadSetAt = null;
    }
    state.leadPaused = state.leadPaused === true;
    if (typeof state.voiceSttUrl === 'string') {
      state.voiceSttUrl = state.voiceSttUrl.trim() || null;
    } else {
      state.voiceSttUrl = null;
    }
    if (!state.voiceSttUrl) state.voiceSttUrlSetAt = null;
    else if (!Number.isFinite(state.voiceSttUrlSetAt) || state.voiceSttUrlSetAt <= 0) state.voiceSttUrlSetAt = null;
    if (!isObject(state.crewNotices)) {
      state.crewNotices = { enabled: true, initialized: false, cursor: 0, notified: {}, lastPollAt: 0, lastSentAt: 0, lastError: null };
    }
    const notices = state.crewNotices;
    notices.enabled = notices.enabled !== false;
    notices.initialized = notices.initialized === true;
    if (!Number.isFinite(notices.cursor) || notices.cursor < 0) notices.cursor = 0;
    notices.notified = mapValues(notices.notified);
    for (const [id, finishedAt] of Object.entries(notices.notified)) {
      if (!Number.isFinite(finishedAt) || finishedAt <= 0) delete notices.notified[id];
    }
    for (const key of ['lastPollAt', 'lastSentAt', 'lastWakeAt']) {
      if (!Number.isFinite(notices[key]) || notices[key] < 0) notices[key] = 0;
    }
    if (!Number.isFinite(notices.wakes) || notices.wakes < 0) notices.wakes = 0;
    if (typeof notices.lastError !== 'string' || !notices.lastError.trim()) notices.lastError = null;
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
    pruneByAge(state.lastDigestAt, (v) => v ?? 0, now - 180 * DAY, 20);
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
    pruneByAge(state.typedNotifies, (value) => value?.at ?? 0, now - 10 * 60 * 1000, 200);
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

  getTypedNotify(key) {
    if (!key) return null;
    const entry = this.state.typedNotifies[`notify:${key}`];
    return entry?.result ? entry : null;
  }

  recordTypedNotify(key, result) {
    if (!key || !result) return;
    this.state.typedNotifies[`notify:${key}`] = { at: this.clock(), result };
    this.touch();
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
   * Crew completion notices. The cursor is the newest finishedAt already
   * handled; `notified` keeps the ids so an overlapping poll or a restart does
   * not send the same task twice. Enabling after it was off seeds again on the
   * next poll, so tasks finished while notices were off are not replayed.
   */
  crewNoticesEnabled() {
    return this.state.crewNotices.enabled !== false;
  }

  setCrewNoticesEnabled(enabled) {
    const next = enabled !== false;
    const state = this.state.crewNotices;
    if (state.enabled === next) return next;
    state.enabled = next;
    if (next) state.initialized = false;
    this.touch();
    return next;
  }

  seedCrewNotices(cursor, at = this.clock()) {
    const state = this.state.crewNotices;
    const value = Number(cursor);
    state.initialized = true;
    state.cursor = Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
    state.lastPollAt = at;
    state.lastError = null;
    this.touch();
    return state.cursor;
  }

  crewTaskNotified(taskId) {
    return Object.prototype.hasOwnProperty.call(this.state.crewNotices.notified, taskId);
  }

  markCrewTaskNotified(taskId, finishedAt, at = this.clock()) {
    if (!taskId) return;
    const state = this.state.crewNotices;
    const when = Number(finishedAt);
    if (!Number.isFinite(when) || when <= 0) return;
    state.notified[taskId] = when;
    state.cursor = Math.max(state.cursor, when);
    state.lastPollAt = at;
    state.lastError = null;
    const keys = Object.keys(state.notified);
    if (keys.length > 300) {
      keys
        .sort((a, b) => state.notified[a] - state.notified[b])
        .slice(0, keys.length - 300)
        .forEach((key) => delete state.notified[key]);
    }
    this.touch();
  }

  recordCrewNoticesPoll(at, error = null) {
    // Poll bookkeeping is in memory only: lastPollAt/lastError are shown in the
    // panel and a state write every interval would be noise. The cursor and the
    // notified ids above are the durable watermark.
    const state = this.state.crewNotices;
    state.lastPollAt = Number.isFinite(at) && at > 0 ? at : this.clock();
    state.lastError = typeof error === 'string' && error.trim() ? error.trim().slice(0, 500) : null;
  }

  recordCrewWake(at = this.clock()) {
    const state = this.state.crewNotices;
    state.wakes += 1;
    state.lastWakeAt = Number.isFinite(at) && at > 0 ? at : this.clock();
    state.lastPollAt = state.lastWakeAt;
    state.lastError = null;
    this.touch();
  }

  crewNoticesStatus() {
    const state = this.state.crewNotices;
    return {
      enabled: state.enabled !== false,
      initialized: state.initialized === true,
      cursor: state.cursor,
      lastPollAt: state.lastPollAt,
      lastWakeAt: state.lastWakeAt,
      wakes: state.wakes,
      lastError: state.lastError,
      handled: Object.keys(state.notified).length,
    };
  }

  leadSession() {
    if (!this.state.leadSessionId) {
      return { sessionId: null, title: null, setAt: null, paused: this.state.leadPaused === true };
    }
    return {
      sessionId: this.state.leadSessionId,
      title: this.state.leadSessionTitle,
      setAt: this.state.leadSetAt,
      paused: false,
    };
  }

  /**
   * Bind the one session whose events, commands and replies are allowed to reach
   * Telegram. Setting a lead always lifts a pause left by a removed lead.
   */
  setLeadSession({ sessionId, title = null } = {}) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
    this.state.leadSessionId = sessionId.trim();
    this.state.leadSessionTitle = typeof title === 'string' && title.trim() ? title.trim() : null;
    this.state.leadSetAt = this.clock();
    this.state.leadPaused = false;
    this.touch();
    return this.leadSession();
  }

  /**
   * Remove the binding without choosing another session. `paused` keeps delivery off
   * until a person picks a new lead (used when the lead is deleted or archived).
   */
  clearLeadSession({ paused = false } = {}) {
    const previous = this.leadSession();
    this.state.leadSessionId = null;
    this.state.leadSessionTitle = null;
    this.state.leadSetAt = null;
    this.state.leadPaused = paused === true;
    this.touch();
    return previous;
  }

  setLeadTitle(title) {
    if (!this.state.leadSessionId) return;
    const next = typeof title === 'string' && title.trim() ? title.trim() : null;
    if (next === this.state.leadSessionTitle) return;
    this.state.leadSessionTitle = next;
    this.touch();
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

  setLastDigest(chatId, at = this.clock()) {
    this.state.lastDigestAt[String(chatId)] = at;
    this.touch();
  }

  lastDigest(chatId) {
    return this.state.lastDigestAt[String(chatId)] ?? 0;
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
