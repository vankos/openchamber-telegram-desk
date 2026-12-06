'use strict';

const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const { Store } = require('./lib/store');
const { createLogger, safeError, silentLogger } = require('./lib/log');
const { createHostClient } = require('./lib/host');
const { createOpenCodeClient } = require('./lib/opencode');
const { createChamberControlClient } = require('./lib/cc');
const { createChamberMenu } = require('./lib/menu');
const { createTelegramClient, DEFAULT_ALLOWED_UPDATES } = require('./lib/telegram');
const { createOpenUiOutbound } = require('./lib/openui-outbound');
const { createOpenUiTelegram } = require('./lib/openui-telegram');
const { createVoiceTranscriber, normalizeSidecarUrl } = require('./lib/voice');
const { createCrewNotices } = require('./lib/crew-notices');
const { createPhotoSender } = require('./lib/photos');
const { createMediaSender, MediaError } = require('./lib/media-out');
const { createMediaAuth } = require('./lib/media-auth');
const { createTypedNotifier, TypedNotifyError } = require('./lib/typed-notify');
const { allowedMediaRoots } = require('./lib/reply-media');
const { createOutbox } = require('./lib/outbox');
const { createSessionEvents, validateSessionEvent } = require('./lib/session-events');
const { probeLeadPresence } = require('./lib/lead-validation');
const { createAnswerEngine } = require('./lib/answers');
const { createCommands } = require('./lib/commands');
const { createReactionHandler } = require('./lib/reactions');
const { normalizeSettings } = require('./lib/settings');
const { effectiveIds, choosePrimaryChat } = require('./lib/allowlist');
const { parseCallback } = require('./lib/callback-data');
const { timingSafeEqual, randomPairCode, formatPairCode } = require('./lib/ids');
const { formatTestMessage, formatError } = require('./lib/format');

const PACKAGE_VERSION = require('../package.json').version;
const PAIR_TTL_MS = 10 * 60 * 1000;
const BODY_LIMIT = 2 * 1024 * 1024;

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) {
    resolve();
    return;
  }
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  signal?.addEventListener('abort', () => {
    clearTimeout(timer);
    resolve();
  }, { once: true });
});

const readBody = (req, limit = BODY_LIMIT) => new Promise((resolve, reject) => {
  let size = 0;
  const chunks = [];
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > limit) {
      const error = new Error('Request body is too large');
      error.status = 413;
      reject(error);
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
  req.on('error', reject);
});

const parseJson = (text) => {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const createDeskService = ({
  env = process.env,
  dataDir = env.OPENCHAMBER_SERVICE_DATA_DIR || env.TELEGRAM_DESK_DATA_DIR || path.join(os.tmpdir(), 'telegram-desk'),
  fetchImpl = globalThis.fetch,
  logger = createLogger(),
  clock = Date.now,
  startLoops = true,
  hostOverride = null,
  opencodeOverride = null,
  telegramOverride = null,
  ccOverride = null,
  menuOverride = null,
  voiceOverride = null,
  photoOverride = null,
  mediaOverride = null,
  mediaBeforeSend = null,
  crewNoticesOverride = null,
} = {}) => {
  const log = logger ?? silentLogger;
  const insecure = env.TELEGRAM_DESK_ALLOW_INSECURE === '1';
  const serviceToken = env.OPENCHAMBER_SERVICE_TOKEN || '';
  if (!insecure && !serviceToken) {
    throw new Error('OPENCHAMBER_SERVICE_TOKEN is missing');
  }

  const store = new Store({ dir: dataDir, clock, logger: log });
  const mediaAuth = createMediaAuth({ dataDir, logger: log });
  const host = hostOverride ?? createHostClient({
    callbackUrl: env.OPENCHAMBER_HOST_CALLBACK_URL,
    token: serviceToken,
    fetchImpl,
    clock,
  });
  const opencode = opencodeOverride ?? createOpenCodeClient({
    baseUrl: env.OPENCHAMBER_OPENCODE_URL,
    token: serviceToken,
    fetchImpl,
  });
  const rawTelegram = telegramOverride ?? createTelegramClient({
    apiBase: env.TELEGRAM_DESK_API_BASE || 'https://api.telegram.org',
    fetchImpl,
    clock,
  });
  const openui = createOpenUiOutbound({
    logger: log,
    clock,
    cacheDir: path.join(dataDir, 'openui-cache'),
  });
  const telegram = createOpenUiTelegram({ telegram: rawTelegram, outbound: openui, logger: log });
  const cc = ccOverride ?? createChamberControlClient({
    env,
    fetchImpl,
    logger: log,
    clock,
  });
  const voice = voiceOverride ?? createVoiceTranscriber({
    telegram,
    env,
    fetchImpl,
    logger: log,
    clock,
    appBase: env.VOICE_STT_URL || null,
    fallbackToApp: true,
  });
  const photos = photoOverride ?? createPhotoSender({
    telegram,
    env,
    dataDir,
    fetchImpl,
    logger: log,
    clock,
  });
  const media = mediaOverride ?? createMediaSender({
    telegram,
    store,
    logger: log,
    clock,
    beforeSend: mediaBeforeSend,
  });
  const typedNotify = createTypedNotifier({ media, store, logger: log, clock });
  const appUrl = cc.appBases?.[0]
    ?? (env.TELEGRAM_DESK_APP_URL || env.OPENCHAMBER_APP_URL || null);

  let settings = normalizeSettings({});
  let settingsReadAt = 0;
  let settingsReady = false;
  let settingsReading = null;
  let botInfo = null;
  let botConfigureAt = 0;
  let configNoteAt = 0;
  let configNoteShown = false;
  let lastPollAt = 0;
  let lastError = null;
  let lastTestAt = 0;
  let mediaTokenWarning = false;
  let startedAt = clock();
  let stopping = false;
  let server = null;
  let actualPort = null;
  let pollController = null;
  const timers = [];
  let outbox = null;
  let sessionEvents = null;
  let answerEngine = null;
  let commands = null;
  let leadValidation = null;

  outbox = createOutbox({
    store,
    telegram,
    logger: log,
    clock,
    isChatAllowed: (chatId) => {
      if (!settingsReady) return true;
      return effectiveIds(settings.settingsAllowlist, store.state.pairedIds).includes(chatId);
    },
    onDelivered: () => {
      // The panel polls /status; no push is required.
    },
  });

  // Crew completion wakes the bound lead through the normal host send path.
  // There is no direct chat message: only the lead talks to the user.
  const crewNotices = crewNoticesOverride ?? createCrewNotices({
    store,
    cc,
    host,
    logger: log,
    clock,
    intervalMs: Number(env.TELEGRAM_DESK_CREW_NOTICE_INTERVAL_MS) || undefined,
    getLeadSessionId: () => store.state.leadSessionId,
  });

  sessionEvents = createSessionEvents({
    store,
    host,
    telegram,
    outbox,
    opencode,
    logger: log,
    getSettings: () => settings,
    clock,
  });

  answerEngine = createAnswerEngine({ store, host, telegram, logger: log, clock });

  const menu = menuOverride ?? createChamberMenu({
    store,
    telegram,
    cc,
    logger: log,
    clock,
    appUrl,
  });

  commands = createCommands({
    store,
    host,
    opencode,
    sessionEvents,
    answerEngine,
    menu,
    transcribeVoice: typeof voice?.transcribe === 'function' ? (args) => voice.transcribe(args) : null,
    sendPhotos: typeof photos?.sendPhoto === 'function' ? (args) => photos.sendPhoto(args) : null,
    cc,
    logger: log,
    getSettings: () => settings,
    clock,
  });

  const reactions = createReactionHandler({
    store,
    host,
    answerEngine,
    commands,
    logger: log,
    clock,
  });

  const authorize = (req) => {
    if (insecure) return true;
    const header = req.headers.authorization;
    if (typeof header !== 'string') return false;
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return false;
    return timingSafeEqual(match[1], serviceToken);
  };

  const sendJson = (res, status, body) => {
    const data = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(data),
      'Cache-Control': 'no-store',
    });
    res.end(data);
  };

  const recomputePrimary = () => {
    const effective = effectiveIds(settings.settingsAllowlist, store.state.pairedIds);
    const primary = choosePrimaryChat({
      current: store.state.primaryChatId,
      pairedIds: store.state.pairedIds,
      settingsIds: settings.settingsAllowlist,
      effective,
    });
    if (primary !== store.state.primaryChatId) store.setPrimaryChat(primary);
    return primary;
  };

  const configureBot = async () => {
    if (!settings.botToken) return;
    if (botConfigureAt && clock() - botConfigureAt < 60_000) return;
    botConfigureAt = clock();
    try {
      const info = await telegram.getMe();
      botInfo = {
        id: info?.id ?? null,
        username: info?.username ?? null,
        firstName: info?.first_name ?? null,
      };
      await telegram.setMyCommands([
        { command: 'start', description: 'Pair this chat with a code' },
        { command: 'status', description: 'Work in progress: crew and busy sessions' },
        { command: 'sessions', description: 'Work view with session IDs' },
        { command: 'digest', description: 'Summary since the last digest' },
        { command: 'questions', description: 'Pending questions from the lead' },
        { command: 'cc', description: 'Chamber Control menu: now, questions, crew, pulse' },
        { command: 'help', description: 'Commands and reply routing' },
      ]).catch((error) => log.debug('Could not set bot commands', { code: error?.code }));
      lastError = null;
      log.info('Telegram bot connected', { username: botInfo.username });
    } catch (error) {
      lastError = safeError(error);
      log.warn('Telegram getMe failed', { code: error?.code, status: error?.status });
    }
  };

  const setConfigurationNote = (message) => {
    if (!host.available) return;
    const now = clock();
    if (message) {
      if (configNoteShown && now - configNoteAt < 10 * 60 * 1000) return;
      configNoteShown = true;
      configNoteAt = now;
    } else {
      if (!configNoteShown) return;
      configNoteShown = false;
      configNoteAt = 0;
    }
    void host.needsConfiguration(message).catch((error) => {
      log.debug('Could not set the extension configuration note', { code: error?.code });
    });
  };

  const refreshSettings = async ({ force = false } = {}) => {
    if (!host.available) return false;
    if (!force && settingsReadAt && clock() - settingsReadAt < 10_000) return true;
    if (settingsReading) return settingsReading;
    settingsReading = (async () => {
      try {
        const raw = await host.readSettings();
        const next = normalizeSettings(raw);
        const tokenChanged = next.botToken !== settings.botToken;
        settings = next;
        settingsReadAt = clock();
        settingsReady = true;
        if (next.mediaTokenInvalid && !mediaTokenWarning) {
          mediaTokenWarning = true;
          log.warn('The lead-only media token setting is too short, too long or contains whitespace; using the generated media-token file');
        } else if (!next.mediaTokenInvalid) {
          mediaTokenWarning = false;
        }
        if (tokenChanged) {
          telegram.setToken(next.botToken);
          botInfo = null;
          botConfigureAt = 0;
          if (next.botToken) void configureBot();
        }
        if (next.botToken) {
          setConfigurationNote(null);
        } else if (next.tokenPresent) {
          setConfigurationNote('The bot token saved in Settings → Integrations does not look like a Telegram bot token. Fix it and save again.');
        } else {
          setConfigurationNote('Add a Telegram bot token in Settings → Integrations → Telegram Desk → Bot token.');
        }
        if (next.invalidAllowlist.length) {
          log.warn('Some allowlist entries are not numeric and were ignored', { count: next.invalidAllowlist.length });
        }
        recomputePrimary();
        return true;
      } catch (error) {
        settingsReady = false;
        lastError = safeError(error);
        log.warn('Could not read extension settings', { code: error?.code, status: error?.status });
        return false;
      } finally {
        settingsReading = null;
      }
    })();
    return settingsReading;
  };

  const getStatus = () => {
    const lead = store.leadSession();
    const pendingFilter = lead.sessionId ?? (lead.paused ? '' : null);
    const pending = sessionEvents.pendingCounts(pendingFilter);
    const effective = effectiveIds(settings.settingsAllowlist, store.state.pairedIds);
    const pairCode = store.activePairCode();
    return {
      ok: true,
      version: PACKAGE_VERSION,
      configured: Boolean(settings.botToken),
      token: {
        present: settings.tokenPresent,
        looksValid: settings.tokenLooksValid,
      },
      bot: botInfo,
      service: {
        startedAt,
        uptimeMs: clock() - startedAt,
        settingsReady,
        hostAvailable: Boolean(host.available),
        opencodeAvailable: Boolean(opencode.available),
        lastPollAt,
        lastError,
        outbox: outbox.size,
        allowedUpdates: DEFAULT_ALLOWED_UPDATES,
      },
      allowlist: {
        settings: settings.settingsAllowlist,
        paired: store.state.pairedIds,
        effective,
        primaryChatId: store.state.primaryChatId,
        invalid: settings.invalidAllowlist,
      },
      pairing: pairCode ? { code: formatPairCode(pairCode.code), expiresAt: pairCode.expiresAt } : null,
      lead: {
        sessionId: lead.sessionId,
        title: lead.title,
        setAt: lead.setAt,
        paused: lead.paused,
      },
      preferences: {
        notifyMode: sessionEvents.currentMode(),
        override: store.state.preferences.notifyMode,
        setting: settings.notifySetting,
      },
      pending: {
        questions: pending.questions,
        permissions: pending.permissions,
        bySession: Object.fromEntries(pending.bySession),
      },
      events: store.state.recentEvents.slice(-20).reverse(),
      media: {
        tokenSource: settings.mediaToken ? 'setting' : 'file',
        tokenSetting: {
          present: settings.mediaTokenPresent,
          valid: settings.mediaTokenPresent ? !settings.mediaTokenInvalid : null,
        },
      },
      chamberControl: {
        available: Boolean(cc?.available),
        lastError: cc?.lastError ?? null,
      },
      crewNotices: store.crewNoticesStatus(),
      stats: { ...store.state.stats },
    };
  };

  const handleTest = async () => {
    const now = clock();
    if (lastTestAt && now - lastTestAt < 10_000) {
      return { status: 429, body: { ok: false, error: 'Wait a few seconds before testing again.' } };
    }
    lastTestAt = now;
    if (!settings.botToken) {
      return { status: 400, body: { ok: false, error: 'Add a bot token in Settings → Integrations → Telegram Desk → Bot token.' } };
    }
    const effective = effectiveIds(settings.settingsAllowlist, store.state.pairedIds);
    if (!effective.length) {
      return { status: 400, body: { ok: false, error: 'No allowed chats. Pair a chat first.' } };
    }
    const card = formatTestMessage({ now });
    const results = [];
    for (const chatId of effective.slice(0, 5)) {
      try {
        const message = await telegram.sendMessage({ chatId, text: card.text, plain: card.plain });
        results.push({ chatId, ok: true, messageId: message?.message_id ?? null });
      } catch (error) {
        results.push({ chatId, ok: false, error: safeError(error).description ?? safeError(error).message ?? 'send failed' });
      }
    }
    return { status: 200, body: { ok: results.some((item) => item.ok), results } };
  };

  const handlePairCode = () => {
    const code = randomPairCode();
    store.setPairCode(code, PAIR_TTL_MS);
    return {
      ok: true,
      configured: Boolean(settings.botToken),
      code: formatPairCode(code),
      rawCode: code,
      expiresAt: store.activePairCode()?.expiresAt ?? clock() + PAIR_TTL_MS,
      instructions: 'Send /start CODE to the bot in a private chat.',
    };
  };

  const handleNotifyMode = (body) => {
    const mode = String(body?.mode ?? '').trim();
    if (!['all', 'active', 'off'].includes(mode)) {
      return { status: 400, body: { ok: false, error: 'mode must be all, active or off' } };
    }
    store.setNotifyPreference(mode);
    return { status: 200, body: { ok: true, mode } };
  };

  // The sidecar URL is saved in the extension state, so it survives restarts
  // without an OpenChamber relaunch or a process env change. Resolution order:
  // this setting, then VOICE_STT_URL, then the default loopback URL.
  const handleVoiceConfig = async (body) => {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return { status: 400, body: { ok: false, error: 'Send a JSON object with a url field.' } };
    }
    if (!Object.prototype.hasOwnProperty.call(body, 'url')) {
      return { status: 400, body: { ok: false, error: 'url is required: a URL string, or null to clear the setting.' } };
    }
    let url;
    try {
      url = normalizeSidecarUrl(body.url);
    } catch (error) {
      return { status: 400, body: { ok: false, error: safeError(error).message || 'The sidecar URL is invalid.' } };
    }
    store.setVoiceSttUrl(url);
    if (typeof voice?.setSidecarUrl === 'function') voice.setSidecarUrl(url);
    await store.flush();
    let status = null;
    if (typeof voice?.statusInfo === 'function') {
      try {
        status = await voice.statusInfo();
      } catch {
        status = null;
      }
    }
    const config = typeof voice?.configInfo === 'function' ? voice.configInfo() : null;
    log.info('Voice sidecar setting changed', { configured: Boolean(url), source: config?.source ?? null });
    return { status: 200, body: { ok: true, config, voice: status } };
  };

  const handleAllowlistRemove = (body) => {
    const id = Number(body?.id);
    if (!Number.isSafeInteger(id)) return { status: 400, body: { ok: false, error: 'id must be a Telegram numeric ID' } };
    store.removePairedId(id);
    recomputePrimary();
    return { status: 200, body: { ok: true, status: getStatus() } };
  };

  // The host guest proxy and the agent-tool dispatcher expose no caller
  // session id, so /media cannot compare an identity with the bound lead. The
  // generated/fixed media token is the fallback barrier; the residual risk is
  // documented in docs/mockup-approval.md.
  const requestMediaToken = (req, url) => {
    const header = req.headers['x-telegram-desk-media-token'];
    if (typeof header === 'string' && header.trim()) return header.trim();
    const query = url.searchParams.get('mediaToken');
    return typeof query === 'string' ? query.trim() : '';
  };

  // A lead's mockup approval cannot show OpenChamber's question page in Telegram.
  // The lead posts screenshots here first, then asks the approval question; the
  // images and the card arrive in the bound chat in that order.
  const mediaAuthDenied = () => ({
    status: 403,
    body: {
      ok: false,
      code: 'MEDIA_LEAD_ONLY',
      error: 'Lead-only media token is required. Use the Media token integration setting or the media-token file in the Telegram Desk data folder.',
    },
  });

  const handleMedia = async (body, providedToken = '') => {
    if (!mediaAuth.verify(providedToken, settings.mediaToken)) {
      return mediaAuthDenied();
    }
    if (!settings.botToken) {
      return {
        status: 503,
        body: {
          ok: false,
          code: 'NO_TOKEN',
          error: 'Add a bot token in Settings → Integrations → Telegram Desk → Bot token.',
        },
      };
    }
    const chatId = store.state.primaryChatId;
    const effective = effectiveIds(settings.settingsAllowlist, store.state.pairedIds);
    if (!Number.isSafeInteger(chatId) || chatId === 0 || !effective.includes(chatId)) {
      return {
        status: 409,
        body: {
          ok: false,
          code: 'MEDIA_NO_CHAT',
          error: 'Pair a Telegram chat and set a primary chat before sending media.',
        },
      };
    }
    const lead = store.leadSession();
    const directory = lead.sessionId
      ? store.state.sessionRegistry[lead.sessionId]?.directory ?? null
      : null;
    try {
      const sent = await media.send({
        chatId,
        images: body?.images,
        caption: body?.caption,
        text: body?.text,
        sessionId: lead.sessionId ?? null,
        sessionTitle: lead.title ?? null,
        roots: allowedMediaRoots({ sessionDirectory: directory }),
      });
      await store.flush();
      return { status: 200, body: { ok: true, chatId, ...sent } };
    } catch (error) {
      if (error instanceof MediaError) {
        // A partial send may already have recorded image routes; persist them
        // even though the call reports an error.
        await store.flush();
        log.warn('Media send failed', {
          code: error.code,
          status: error.status,
          partial: error.partial === true,
        });
        return {
          status: error.status ?? 400,
          body: {
            ok: false,
            code: error.code ?? 'MEDIA_FAILED',
            error: safeError(error).message ?? 'Media send failed.',
            ...(Array.isArray(error.images) ? { images: error.images } : {}),
            ...(error.sent ? { sent: error.sent } : {}),
            ...(error.code === 'MEDIA_TEXT_FAILED' ? { partial: error.partial === true } : {}),
            ...(error.telegram ? { telegram: error.telegram } : {}),
          },
        };
      }
      log.error('Media send crashed', safeError(error));
      return { status: 500, body: { ok: false, error: 'Media send failed.' } };
    }
  };

  const handleTypedNotify = async (body, providedToken = '') => {
    if (!mediaAuth.verify(providedToken, settings.mediaToken)) {
      return mediaAuthDenied();
    }
    if (!settings.botToken) {
      return {
        status: 503,
        body: {
          ok: false,
          code: 'NO_TOKEN',
          error: 'Add a bot token in Settings → Integrations → Telegram Desk → Bot token.',
        },
      };
    }
    const chatId = store.state.primaryChatId;
    const effective = effectiveIds(settings.settingsAllowlist, store.state.pairedIds);
    if (!Number.isSafeInteger(chatId) || chatId === 0 || !effective.includes(chatId)) {
      return {
        status: 409,
        body: {
          ok: false,
          code: 'MEDIA_NO_CHAT',
          error: 'Pair a Telegram chat and set a primary chat before sending a notify.',
        },
      };
    }
    const lead = store.leadSession();
    if (!lead.sessionId) {
      return {
        status: 409,
        body: {
          ok: false,
          code: 'NOTIFY_NO_LEAD',
          error: 'No Telegram lead is bound, so a typed notify cannot be accepted.',
        },
      };
    }
    const claimedSessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!claimedSessionId || claimedSessionId !== lead.sessionId) {
      return {
        status: 403,
        body: {
          ok: false,
          code: 'NOTIFY_LEAD_ONLY',
          error: 'Typed notify is lead-only: pass the bound lead sessionId.',
        },
      };
    }
    const directory = store.state.sessionRegistry[lead.sessionId]?.directory ?? null;
    try {
      const sent = await typedNotify.send({
        chatId,
        type: body?.type,
        text: body?.text,
        images: body?.images,
        requestId: body?.requestId,
        sessionId: lead.sessionId ?? null,
        sessionTitle: lead.title ?? null,
        roots: allowedMediaRoots({ sessionDirectory: directory }),
      });
      await store.flush();
      return { status: 200, body: { ok: true, chatId, ...sent } };
    } catch (error) {
      if (error instanceof MediaError || error instanceof TypedNotifyError) {
        await store.flush();
        log.warn('Typed notify failed', {
          code: error.code,
          status: error.status,
        });
        return {
          status: error.status ?? 400,
          body: {
            ok: false,
            code: error.code ?? 'NOTIFY_FAILED',
            error: safeError(error).message ?? 'Notify failed.',
            ...(Array.isArray(error.images) ? { images: error.images } : {}),
            ...(error.sent ? { sent: error.sent } : {}),
            ...(error.code === 'MEDIA_TEXT_FAILED' ? { partial: error.partial === true } : {}),
            ...(error.telegram ? { telegram: error.telegram } : {}),
          },
        };
      }
      log.error('Typed notify crashed', safeError(error));
      return { status: 500, body: { ok: false, error: 'Notify failed.' } };
    }
  };

  const findLeadCandidate = async (sessionId) => {
    const sessions = await commands.listSessions({ includeSubagents: true, withStatus: false, limit: 100 });
    const found = sessions.find((session) => session.id === sessionId);
    if (found) return found;
    // OpenCode's list is capped and archives disappear from it. The host knows the
    // session directly; a 404 there means it no longer exists.
    if (host.available) {
      try {
        await host.sessions.status(sessionId);
        const registry = store.state.sessionRegistry[sessionId] ?? {};
        return {
          id: sessionId,
          title: registry.title ?? null,
          parentId: registry.parentId ?? null,
          directory: registry.directory ?? null,
          updatedAt: registry.updatedAt ?? 0,
        };
      } catch (error) {
        if (error?.status === 404 || error?.code === 'NOT_FOUND') return null;
      }
    }
    return null;
  };

  const handleLead = async (body) => {
    const raw = body?.sessionId;
    if (raw === null || raw === undefined || raw === '') {
      store.clearLeadSession();
      await store.flush();
      return { status: 200, body: { ok: true, lead: getStatus().lead } };
    }
    const sessionId = typeof raw === 'string' ? raw.trim() : '';
    if (!sessionId || sessionId.length > 200 || !/^[A-Za-z0-9_-]+$/.test(sessionId)) {
      return { status: 400, body: { ok: false, error: 'sessionId must be a session id or null' } };
    }
    const session = await findLeadCandidate(sessionId);
    if (!session) {
      return { status: 404, body: { ok: false, error: `Session ${sessionId} was not found.` } };
    }
    if (session.parentId) {
      return { status: 400, body: { ok: false, error: 'Choose a top-level session, not a subagent session.' } };
    }
    store.setLeadSession({ sessionId, title: session.title ?? null });
    // The lead's own directory is one of the folders the media endpoint may read,
    // so keep it even when no session event has registered the session yet.
    if (session.directory) store.touchSession(sessionId, { directory: session.directory });
    // Cards and queued sends that belong to other sessions must not arrive after the bind.
    await sessionEvents.enforceLead({ closeCards: true });
    await store.flush();
    return { status: 200, body: { ok: true, lead: getStatus().lead } };
  };

  /**
   * A restart cannot replay a `session-deleted` or `session-archived` that happened
   * while the service was down. Check the persisted lead once, after state load. A
   * confirmed archived lead is gone for delivery even if the host still resolves it;
   * otherwise only both sources proving absence clears the binding. A transient
   * failure or an incomplete list keeps it. The binding is captured up front and
   * re-checked before clearing, so a panel bind or a live event wins over the probe.
   */
  const validateLeadBinding = async () => {
    const sessionId = store.state.leadSessionId;
    if (!sessionId) return { outcome: 'no-lead' };
    const setAt = store.state.leadSetAt;
    const presence = await probeLeadPresence({ sessionId, opencode, host });
    if (presence.outcome !== 'missing' && presence.outcome !== 'archived') return presence;
    if (store.state.leadSessionId !== sessionId || store.state.leadSetAt !== setAt) {
      return { ...presence, outcome: 'changed' };
    }
    const archived = presence.outcome === 'archived';
    const result = await sessionEvents.removeLeadSession({
      sessionId,
      title: store.state.leadSessionTitle,
      reason: archived ? 'archived' : 'missing',
      offline: true,
    });
    await store.flush();
    if (result.removed) {
      log.info('Cleared a Telegram lead that was removed while the service was offline', {
        archived,
      });
    }
    return { ...presence, ...result };
  };

  const handleHttp = async (req, res) => {
    if (!authorize(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    let url;
    try {
      url = new URL(req.url, 'http://127.0.0.1');
    } catch {
      sendJson(res, 400, { ok: false, error: 'bad request' });
      return;
    }
    const pathname = url.pathname;
    const method = req.method ?? 'GET';

    if (pathname === '/health' && method === 'GET') {
      sendJson(res, 200, {
        ok: true,
        version: PACKAGE_VERSION,
        ready: true,
        configured: Boolean(settings.botToken),
      });
      return;
    }
    if (pathname === '/status' && method === 'GET') {
      sendJson(res, 200, getStatus());
      return;
    }
    if (pathname === '/voice-status' && method === 'GET') {
      if (typeof voice?.statusInfo !== 'function') {
        sendJson(res, 200, { ok: false, error: 'Voice status is not available in this Telegram Desk build.' });
        return;
      }
      try {
        const status = await voice.statusInfo();
        sendJson(res, 200, { ok: true, voice: status });
      } catch (error) {
        sendJson(res, 200, { ok: false, error: safeError(error).message || 'Voice status is unavailable.' });
      }
      return;
    }
    if (pathname === '/voice-config' && method === 'GET') {
      if (typeof voice?.configInfo !== 'function') {
        sendJson(res, 200, { ok: false, error: 'Voice configuration is not available in this Telegram Desk build.' });
        return;
      }
      sendJson(res, 200, { ok: true, voice: voice.configInfo() });
      return;
    }
    if (pathname === '/voice-config' && method === 'POST') {
      const body = parseJson(await readBody(req));
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid json' });
        return;
      }
      const result = await handleVoiceConfig(body);
      sendJson(res, result.status, result.body);
      return;
    }
    if (pathname === '/sessions' && method === 'GET') {
      const sessions = await commands.listSessions({ withStatus: true, limit: 25 });
      sendJson(res, 200, { ok: true, sessions });
      return;
    }
    if (pathname === '/test' && method === 'POST') {
      const result = await handleTest();
      sendJson(res, result.status, result.body);
      return;
    }
    if (pathname === '/pair/code' && method === 'POST') {
      sendJson(res, 200, handlePairCode());
      return;
    }
    if (pathname === '/lead' && method === 'POST') {
      const body = parseJson(await readBody(req));
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid json' });
        return;
      }
      const result = await handleLead(body);
      sendJson(res, result.status, result.body);
      return;
    }
    if (pathname === '/notify-mode' && method === 'POST') {
      const body = parseJson(await readBody(req));
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid json' });
        return;
      }
      const result = handleNotifyMode(body);
      sendJson(res, result.status, result.body);
      return;
    }
    if (pathname === '/media' && method === 'POST') {
      const providedToken = requestMediaToken(req, url);
      // Authenticate before reading a potentially large or malformed body.
      if (!mediaAuth.verify(providedToken, settings.mediaToken)) {
        const denied = mediaAuthDenied();
        sendJson(res, denied.status, denied.body);
        return;
      }
      const body = parseJson(await readBody(req));
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid json' });
        return;
      }
      const result = await handleMedia(body, providedToken);
      sendJson(res, result.status, result.body);
      return;
    }
    if (pathname === '/notify' && method === 'POST') {
      const providedToken = requestMediaToken(req, url);
      if (!mediaAuth.verify(providedToken, settings.mediaToken)) {
        const denied = mediaAuthDenied();
        sendJson(res, denied.status, denied.body);
        return;
      }
      const body = parseJson(await readBody(req));
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid json' });
        return;
      }
      const result = await handleTypedNotify(body, providedToken);
      sendJson(res, result.status, result.body);
      return;
    }
    if (pathname === '/crew-notify' && method === 'POST') {
      const body = parseJson(await readBody(req));
      if (!body || typeof body.enabled !== 'boolean') {
        sendJson(res, 400, { ok: false, error: 'enabled must be true or false' });
        return;
      }
      const enabled = store.setCrewNoticesEnabled(body.enabled);
      await store.flush();
      if (enabled && typeof crewNotices?.poll === 'function') void crewNotices.poll();
      sendJson(res, 200, { ok: true, crewNotices: store.crewNoticesStatus() });
      return;
    }
    if (pathname === '/allowlist/remove' && method === 'POST') {
      const body = parseJson(await readBody(req));
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid json' });
        return;
      }
      const result = handleAllowlistRemove(body);
      sendJson(res, result.status, result.body);
      return;
    }
    if (pathname === '/session-events' && method === 'POST') {
      const body = parseJson(await readBody(req));
      if (!body) {
        sendJson(res, 400, { ok: false, error: 'invalid json' });
        return;
      }
      if (!validateSessionEvent(body)) {
        sendJson(res, 400, { ok: false, error: 'invalid session event' });
        return;
      }
      const result = await sessionEvents.handle(body);
      if (!result.ok) {
        sendJson(res, 200, { ok: false, error: result.error ?? 'event rejected' });
        return;
      }
      sendJson(res, 200, { ok: true });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'not found' });
  };

  const imageMessage = (message) => {
    const photos = Array.isArray(message?.photo) ? message.photo : [];
    const photo = photos.reduce((best, item) => {
      if (!item?.file_id) return best;
      if (!best) return item;
      return (item.width || 0) * (item.height || 0) >= (best.width || 0) * (best.height || 0) ? item : best;
    }, null);
    if (photo) {
      return {
        kind: 'photo',
        fileId: photo.file_id,
        mime: 'image/jpeg',
        name: 'photo.jpg',
        size: photo.file_size,
      };
    }
    const document = message?.document;
    if (document?.file_id && typeof document.mime_type === 'string' && document.mime_type.startsWith('image/')) {
      return {
        kind: 'document',
        fileId: document.file_id,
        mime: document.mime_type,
        name: document.file_name || '',
        size: document.file_size,
      };
    }
    return null;
  };

  const handleMessageUpdate = async (message) => {
    if (!message?.chat || !message.from || message.from.is_bot) return;
    const text = typeof message.text === 'string' ? message.text : '';
    const voice = message.voice && typeof message.voice === 'object' ? message.voice : null;
    const image = imageMessage(message);
    if (!text.trim() && !voice && !image) return;
    const repliedFrom = message.reply_to_message?.from;
    const isOurBot = Boolean(repliedFrom?.is_bot) && (
      !botInfo
      || repliedFrom.id === botInfo.id
      || (botInfo.username && String(repliedFrom.username).toLowerCase() === botInfo.username.toLowerCase())
    );
    const replyTo = isOurBot ? message.reply_to_message.message_id : null;
    const replied = replyTo ? message.reply_to_message : null;
    const replyQuote = replied
      ? {
        messageId: replyTo,
        text: typeof replied.text === 'string' && replied.text.trim()
          ? replied.text
          : typeof replied.caption === 'string' ? replied.caption : '',
      }
      : null;
    // A reply to a menu prompt is user input to the menu, never a session message.
    // The prompt table is keyed by chat, so re-check the allowlist here: a chat that
    // was paired when the prompt was created may have been removed since.
    const allowed = commands.isAllowed({ userId: message.from.id, chatId: message.chat.id });
    if (replyTo && text.trim() && menu && allowed && !text.trim().startsWith('/')) {
      const handled = await menu.handleText({
        chatId: message.chat.id,
        userId: message.from.id,
        messageId: replyTo,
        text,
      });
      if (handled) {
        await store.flush();
        return;
      }
    }
    const result = image && !text.trim()
      ? await commands.handlePhoto({
        chatId: message.chat.id,
        userId: message.from.id,
        media: image,
        caption: message.caption,
        album: Boolean(message.media_group_id),
      })
      : voice && !text.trim()
        ? await commands.handleVoice({
          chatId: message.chat.id,
          userId: message.from.id,
          voice,
        })
        : await commands.handleMessage({
          chatId: message.chat.id,
          userId: message.from.id,
          text,
          isPrivate: message.chat.type === 'private',
          chatType: message.chat.type,
          replyToMessageId: replyTo,
          replyQuote,
          botUsername: botInfo?.username ?? null,
        });
    if (!result) return;
    if (result.quiet) return;
    try {
      const sentMessage = await telegram.sendMessage({
        chatId: message.chat.id,
        text: result.text,
        plain: result.plain,
      });
      if (result.sessionId && Number.isSafeInteger(sentMessage?.message_id)) {
        store.recordMessage(message.chat.id, sentMessage.message_id, {
          sessionId: result.sessionId,
          sessionTitle: result.sessionTitle ?? null,
          kind: 'new',
        });
      }
    } catch (error) {
      log.warn('Could not send a Telegram reply', { code: error?.code, status: error?.status });
    }
  };

  const callbackWindows = new Map();
  const withinCallbackRate = (chatId, limit = 30, windowMs = 60_000) => {
    const now = clock();
    const key = String(chatId);
    const attempts = (callbackWindows.get(key) ?? []).filter((at) => at > now - windowMs);
    if (attempts.length >= limit) {
      callbackWindows.set(key, attempts);
      return false;
    }
    attempts.push(now);
    callbackWindows.set(key, attempts);
    return true;
  };

  const followUp = async (chatId, text) => {
    try {
      await telegram.sendMessage({ chatId, text: text.text, plain: text.plain });
    } catch (error) {
      log.debug('Could not send a callback follow-up', { code: error?.code });
    }
  };

  const handleCallbackUpdate = async (query) => {
    const callbackId = query?.id;
    const chatId = query?.message?.chat?.id;
    const userId = query?.from?.id;
    if (!callbackId || !Number.isSafeInteger(chatId)) return;

    if (!commands.isAllowed({ userId, chatId })) {
      await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'Not allowed', showAlert: false }).catch(() => {});
      return;
    }
    if (!withinCallbackRate(chatId)) {
      await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'Too many presses. Wait a minute.' }).catch(() => {});
      return;
    }
    if (store.callbackOutcome(callbackId)) {
      await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'Already handled' }).catch(() => {});
      return;
    }
    const parsed = parseCallback(query.data);
    if (!parsed) {
      await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'This button is not supported.' }).catch(() => {});
      return;
    }
    if (parsed.kind === 'm') {
      if (!menu) {
        await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'The menu is not available.' }).catch(() => {});
        return;
      }
      const menuResult = await menu.handleCallback({
        callbackQueryId: callbackId,
        chatId,
        messageId: Number.isSafeInteger(query?.message?.message_id) ? query.message.message_id : null,
        ref: parsed.ref,
      });
      store.markCallback(callbackId, menuResult.expired ? 'stale' : menuResult.done ? 'duplicate' : menuResult.ok ? 'menu' : 'error');
      await store.flush();
      return;
    }
    const payload = store.getRef(parsed.ref);
    if (!payload) {
      await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'This button has expired.' }).catch(() => {});
      return;
    }

    // A card from another session (or any card while a removed lead paused delivery)
    // must never reach the host. Close it and report stale.
    const lead = store.leadSession();
    const staleLead = (lead.sessionId && payload.sessionId !== lead.sessionId)
      || (!lead.sessionId && lead.paused);
    if (staleLead) {
      const note = 'This card belongs to a session that is not the Telegram lead.';
      if (payload.kind === 'permission') {
        const permission = store.state.permissions[payload.requestId];
        if (permission && !permission.closed) await sessionEvents.closePermission(permission, note);
      } else {
        const staleForm = store.state.forms[`${payload.sessionId}:${payload.formId}`];
        if (staleForm && !staleForm.closed) await sessionEvents.closeForm(staleForm, note);
      }
      store.markCallback(callbackId, 'stale');
      await telegram.answerCallbackQuery({
        callbackQueryId: callbackId,
        text: 'This card belongs to a session that is not the Telegram lead.',
      }).catch(() => {});
      await store.flush();
      return;
    }

    let form = null;
    if (payload.kind !== 'permission') {
      form = store.state.forms[`${payload.sessionId}:${payload.formId}`] ?? null;
      if (form && form.chatId && form.chatId !== chatId) {
        await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'Not allowed' }).catch(() => {});
        return;
      }
    } else {
      const permission = store.state.permissions[payload.requestId] ?? null;
      if (!permission || permission.ref !== parsed.ref) {
        await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'This button has expired.' }).catch(() => {});
        return;
      }
      if (permission.chatId && permission.chatId !== chatId) {
        await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'Not allowed' }).catch(() => {});
        return;
      }
      if (!['a', 'd'].includes(parsed.action)) {
        await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: 'This button is not supported.' }).catch(() => {});
        return;
      }
    }

    // Stop the Telegram spinner before the host round-trip.
    await telegram.answerCallbackQuery({ callbackQueryId: callbackId, text: '' }).catch(() => {});

    let outcome = { ok: false, error: 'Unknown action' };
    try {
      if (payload.kind === 'permission') {
        const permission = store.state.permissions[payload.requestId] ?? { closed: true };
        outcome = await answerEngine.answerPermission(permission, parsed.action === 'a' ? 'allow' : 'deny');
      } else if (payload.kind === 'question') {
        outcome = await answerEngine.chooseOption(payload);
      } else if (payload.kind === 'submit') {
        outcome = form ? await answerEngine.submitForm(form) : { ok: false, stale: true, error: 'This question is no longer open.' };
      } else if (payload.kind === 'dismiss') {
        outcome = form ? await answerEngine.dismissForm(form) : { ok: false, stale: true, error: 'This question is no longer open.' };
      }
    } catch (error) {
      outcome = { ok: false, error: safeError(error).message ?? 'The action failed.' };
      log.warn('Callback action failed', { kind: payload.kind, code: error?.code });
    }

    store.markCallback(callbackId, outcome.stale ? 'stale' : outcome.ok ? 'answered' : 'error');
    if (!outcome.ok && !outcome.stale && outcome.error) {
      const formatted = formatError(outcome.error);
      await followUp(chatId, formatted);
    }
    await store.flush();
  };

  const processUpdate = async (update) => {
    if (!update || typeof update !== 'object') return;
    if (update.message) {
      await handleMessageUpdate(update.message);
      return;
    }
    if (update.callback_query) {
      await handleCallbackUpdate(update.callback_query);
      return;
    }
    if (update.message_reaction) {
      await reactions.handleReactionUpdate(update.message_reaction);
    }
  };

  const handleTelegramUpdate = async (update) => {
    if (!update || !Number.isFinite(update.update_id)) return;
    if (store.hasSeenUpdate(update.update_id)) {
      if (update.update_id + 1 > store.state.offset) store.setOffset(update.update_id + 1);
      return;
    }
    await processUpdate(update);
    store.markUpdateSeen(update.update_id);
    store.setOffset(update.update_id + 1);
    await store.flush();
  };

  const pollLoop = async () => {
    while (!stopping) {
      await refreshSettings();
      if (!settings.botToken) {
        await sleep(3000, pollController?.signal);
        continue;
      }
      if (!botInfo && !stopping) {
        // Configure later; do not block polling on getMe.
        void configureBot();
      }
      try {
        pollController = new AbortController();
        const updates = await telegram.getUpdates({
          offset: store.state.offset,
          timeout: 30,
          signal: pollController.signal,
        });
        lastPollAt = clock();
        lastError = null;
        for (const update of updates) {
          if (stopping) break;
          try {
            await handleTelegramUpdate(update);
          } catch (error) {
            lastError = safeError(error);
            log.warn('Could not process a Telegram update', { code: error?.code, status: error?.status });
            break;
          }
        }
        await store.flush();
      } catch (error) {
        if (stopping) break;
        lastError = safeError(error);
        log.warn('Telegram long poll failed', {
          code: error?.code,
          status: error?.status,
          retryAfter: error?.retryAfter ?? undefined,
        });
        const waitMs = (error?.code === 409 || error?.code === 401)
          ? 30_000
          : (error?.retryAfter ? Math.min(60, error.retryAfter) * 1000 : 5000);
        await sleep(waitMs, pollController?.signal);
      }
    }
  };

  const start = async () => {
    await store.load();
    await mediaAuth.load();
    // A sidecar URL saved from the panel outlives a restart; apply it before the
    // HTTP route can answer so status and voice notes agree.
    if (store.state.voiceSttUrl && typeof voice?.setSidecarUrl === 'function') {
      voice.setSidecarUrl(store.state.voiceSttUrl);
    }
    startedAt = clock();
    recomputePrimary();
    // State survives a restart with queued cards that may predate the binding.
    await sessionEvents.enforceLead();
    // A question may have been answered in OpenChamber while TD was down; the
    // host sends no question-resolved event, so close cards whose session is no
    // longer waiting before the first menu/status read.
    await sessionEvents.reconcileOpenCards();
    await store.flush();

    server = http.createServer((req, res) => {
      void handleHttp(req, res).catch((error) => {
        log.error('HTTP request failed', { code: error?.code, status: error?.status });
        if (!res.headersSent) sendJson(res, error?.status === 413 ? 413 : 500, { ok: false, error: 'internal error' });
        else res.end();
      });
    });
    const port = Number(env.OPENCHAMBER_SERVICE_PORT || 0);
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });
    actualPort = server.address().port;
    log.info('Telegram Desk service listening', { port: actualPort, version: PACKAGE_VERSION });

    if (startLoops) {
      void refreshSettings({ force: true });
      const settingsTimer = setInterval(() => void refreshSettings(), 15_000);
      const outboxTimer = setInterval(() => void outbox.drain(), 2000);
      const pruneTimer = setInterval(() => store.prune(), 5 * 60 * 1000);
      for (const timer of [settingsTimer, outboxTimer, pruneTimer]) timer.unref?.();
      timers.push(settingsTimer, outboxTimer, pruneTimer);
      crewNotices?.start?.();
      void pollLoop();
    }
    // After state load and the host/OpenCode clients exist. Exactly once: an unknown
    // result is not retried, so a transient outage cannot later clear a live lead.
    leadValidation = Promise.resolve()
      .then(() => validateLeadBinding())
      .catch((error) => {
        log.warn('Could not validate the Telegram lead', { code: error?.code });
        return { outcome: 'unknown' };
      });
    return { port: actualPort };
  };

  const stop = async () => {
    if (stopping) return;
    stopping = true;
    pollController?.abort();
    crewNotices?.stop?.();
    for (const timer of timers.splice(0)) clearInterval(timer);
    if (server) {
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      await closed;
      server = null;
    }
    await store.flush();
  };

  return {
    start,
    stop,
    getStatus,
    handleTelegramUpdate,
    processUpdate,
    refreshSettings,
    validateLeadBinding,
    get leadValidation() {
      return leadValidation;
    },
    get port() {
      return actualPort;
    },
    get server() {
      return server;
    },
    store,
    settings: () => settings,
    outbox,
    sessionEvents,
    answerEngine,
    commands,
    reactions,
    menu,
    cc,
    crewNotices,
    media,
    mediaAuth,
    typedNotify,
    openui,
    telegram,
    getBotInfo: () => botInfo,
  };
};

module.exports = {
  createDeskService,
  readBody,
  parseJson,
  PACKAGE_VERSION,
};
