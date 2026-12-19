import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';

const host = connectHost();
const $ = (id) => document.getElementById(id);

const state = {
  status: null,
  error: null,
  reconnecting: false,
  consecutiveErrors: 0,
  loading: false,
  retrying: false,
  busy: new Set(),
  voice: null,
  voiceError: null,
  voiceLoading: false,
  voiceConfigSaving: false,
  voiceConfigDirty: false,
  voiceAttention: 'ok',
  lastLoadedAt: 0,
  pendingRemoveId: null,
  pendingRemoveInSettings: false,
  removeTrigger: null,
  expiredPairCode: null,
};

const relative = (timestamp) => {
  if (!timestamp) return 'never';
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
};

const duration = (ms) => {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
};

const setText = (id, text) => {
  const element = $(id);
  if (!element) return;
  const next = String(text ?? '');
  if (element.textContent !== next) element.textContent = next;
};

const setPill = (text, tone) => {
  const element = $('service-pill');
  if (!element) return;
  if (element.textContent !== text) element.textContent = text;
  const next = `pill ${tone}`;
  if (element.className !== next) element.className = next;
};

const show = (id, visible) => {
  const element = $(id);
  if (!element) return;
  element.classList.toggle('hidden', !visible);
};

const readBody = (response) => {
  let body = response?.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = { ok: false, error: body };
    }
  }
  return body ?? {};
};

const request = async (method, path, body) => {
  // The host service proxy takes the request body as a JSON string. An object
  // body is refused before it reaches the service and shows up as a host
  // timeout in the panel.
  const response = await host.serviceRequest({
    method,
    path,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response?.status ?? 0, body: readBody(response) };
};

const isTransientHostError = (error) => Boolean(error
  && (error.code === 'HOST_TIMEOUT' || error.code === 'HOST_UNAVAILABLE'));

const canRetry = (error) => Boolean(error
  && ['HOST_TIMEOUT', 'HOST_UNAVAILABLE', 'REQUEST_FAILED', 'SERVICE_FAILED'].includes(error.code));

const serviceError = (error) => {
  if (!error) return 'Unknown error';
  if (error.code === 'NO_SERVICE') return 'The local service is not approved yet. Allow it in Settings → Extensions → Telegram Desk.';
  if (error.code === 'DISABLED') return 'The extension is paused in Settings → Extensions.';
  if (error.code === 'SERVICE_FAILED') return 'The local service failed to start. Check the OpenChamber logs.';
  if (error.code === 'REQUEST_FAILED') return 'The service did not answer. It may have restarted.';
  if (error.code === 'HOST_TIMEOUT' || error.code === 'HOST_UNAVAILABLE') return 'OpenChamber did not answer. The panel will keep retrying.';
  return error.message || String(error);
};

const setResult = (id, text, isError = false) => {
  const element = $(id);
  if (!element) return;
  element.textContent = text || '';
  element.classList.toggle('hidden', !text);
  element.classList.toggle('error', Boolean(isError));
};

const hasSnapshot = () => Boolean(state.status) && !state.error;

const isConfigured = () => Boolean(state.status?.configured)
  && state.status?.token?.looksValid !== false;

const effectiveChats = () => {
  const list = state.status?.allowlist?.effective;
  return Array.isArray(list) ? list.length : 0;
};

const updateVoiceActions = () => {
  const input = $('voice-sidecar-url');
  const value = input ? input.value.trim() : '';
  const source = state.voice?.sidecar?.source;
  const snapshot = hasSnapshot();
  const save = $('voice-save-button');
  if (save) save.disabled = !snapshot || state.voiceConfigSaving || !value;
  const clear = $('voice-clear-button');
  if (clear) clear.disabled = !snapshot || state.voiceConfigSaving || source !== 'setting';
  const refresh = $('voice-refresh-button');
  if (refresh) {
    refresh.disabled = !snapshot || state.voiceLoading;
    refresh.textContent = state.voiceLoading ? 'Refreshing…' : 'Refresh';
  }
};

const updateActions = () => {
  const snapshot = hasSnapshot();
  const configured = snapshot && isConfigured();
  const chats = effectiveChats();
  const pairing = Boolean(state.status?.pairing);

  const test = $('test-button');
  if (test) {
    test.disabled = !snapshot || !configured || chats === 0 || state.busy.has('test');
  }
  setText('test-hint', !snapshot
    ? (state.error ? 'Unavailable until the service answers.' : 'Waiting for the service.')
    : !configured
      ? 'Add or fix the bot token first.'
      : chats === 0
        ? 'Pair a chat before sending a test.'
        : 'Sends to every allowed chat, up to five.');

  const pair = $('pair-button');
  if (pair) {
    pair.disabled = !snapshot || !configured || state.busy.has('pair');
    pair.textContent = pairing ? 'Create a new code' : 'Create pairing code';
    pair.classList.toggle('primary', Boolean(snapshot && configured && chats === 0 && !pairing));
  }
  const pairHint = $('pair-action-hint');
  if (pairHint) {
    const locked = snapshot && !configured;
    pairHint.classList.toggle('hidden', !locked);
    pairHint.textContent = locked ? 'Add or fix the bot token first.' : '';
  }

  const notify = $('notify-mode');
  if (notify) notify.disabled = !snapshot || state.busy.has('notify');
  const reset = $('notify-reset');
  if (reset) reset.disabled = !snapshot || state.busy.has('notify');

  updateVoiceActions();
};

const setBusy = (key, value) => {
  if (value) state.busy.add(key);
  else state.busy.delete(key);
  updateActions();
};

// Event icons are decorative; the event type is in the row text. Keeping them
// as one stroke SVG set avoids the platform-dependent emoji used before.
const ICON_PATHS = {
  question: 'M8 2a6 6 0 1 0 0 12A6 6 0 0 0 8 2Zm-1.2 3.4a1.7 1.7 0 0 1 3.2.6c0 1.2-1.5 1.4-1.5 2.4M7.9 11.2v.1',
  lock: 'M4.8 7V5.2a3.2 3.2 0 0 1 6.4 0V7M3.5 7h9v6.5h-9zM8 9.5v2',
  finished: 'm3.5 8.5 3 3 6-7',
  failed: 'M4 4l8 8M12 4l-8 8',
  started: 'M6 3.5 12 8l-6 4.5z',
  created: 'M8 3v10M3 8h10',
  archived: 'M3 5h10v7.5H3zM2.5 3h11M6 7.5h4',
  deleted: 'M3.5 4h9M5.5 4V3h5v1M4.5 4l.5 9h6l.5-9M6.5 7v3M9.5 7v3',
  remove: 'M4 4l8 8M12 4l-8 8',
  dot: 'M8 6.8a1.2 1.2 0 1 0 0 2.4 1.2 1.2 0 0 0 0-2.4',
};

const createIcon = (name, size = 14) => {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('focusable', 'false');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICON_PATHS[name] || ICON_PATHS.dot);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.5');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.append(path);
  return svg;
};

const eventIconName = (type) => ({
  'turn-finished': 'finished',
  'turn-failed': 'failed',
  'question-asked': 'question',
  'permission-asked': 'lock',
  'turn-started': 'started',
  'session-created': 'created',
  'session-archived': 'archived',
  'session-deleted': 'deleted',
}[type] ?? 'dot');

const deliveryBadge = (delivery) => ({
  queued: { label: 'Queued', tone: '' },
  failed: { label: 'Failed', tone: 'error' },
  suppressed: { label: 'Not sent', tone: 'warn' },
  ignored: { label: 'Not delivered', tone: 'warn' },
}[delivery] ?? null);

const renderSetup = (status) => {
  if (state.error) {
    show('setup-card', true);
    setText('setup-title', 'The local service is not reachable');
    let body = serviceError(state.error);
    if (canRetry(state.error) && state.consecutiveErrors >= 3) {
      body += ' Reload the OpenChamber window; if it continues, restart the app.';
    }
    setText('setup-body', body);
    show('setup-note', false);
    const retryable = canRetry(state.error);
    show('setup-actions', retryable);
    const retry = $('retry-button');
    if (retry) {
      retry.disabled = state.retrying;
      retry.textContent = state.retrying ? 'Retrying…' : 'Retry';
      retry.classList.toggle('primary', retryable);
    }
    return;
  }

  if (!status) {
    show('setup-card', false);
    return;
  }

  if (!status.configured) {
    show('setup-card', true);
    setText('setup-title', 'Add a bot token');
    setText('setup-body', 'Open Settings → Integrations → Telegram Desk. Paste the BotFather token into “Bot token”, then save by clicking outside the field. The API token field and Connect button are not used by this extension.');
    show('setup-note', true);
    show('setup-actions', false);
    return;
  }
  if (!status.token?.looksValid) {
    show('setup-card', true);
    setText('setup-title', 'The bot token does not look valid');
    setText('setup-body', 'Open Settings → Integrations → Telegram Desk → Bot token and paste the token from @BotFather again.');
    show('setup-note', true);
    show('setup-actions', false);
    return;
  }
  if (!status.service.hostAvailable) {
    show('setup-card', true);
    setText('setup-title', 'OpenChamber callback is unavailable');
    setText('setup-body', 'The service was started without OPENCHAMBER_HOST_CALLBACK_URL. Restart OpenChamber from the desktop or web app.');
    show('setup-note', true);
    show('setup-actions', false);
    return;
  }
  if (state.reconnecting && state.consecutiveErrors >= 3) {
    show('setup-card', true);
    setText('setup-title', 'Reconnecting to the service');
    setText('setup-body', 'The service stopped answering. If this continues, reload the OpenChamber window or restart the app.');
    show('setup-note', false);
    show('setup-actions', true);
    const retry = $('retry-button');
    if (retry) {
      retry.disabled = state.retrying;
      retry.textContent = state.retrying ? 'Retrying…' : 'Retry';
      retry.classList.add('primary');
    }
    return;
  }

  show('setup-card', false);
};

const renderFacts = (status) => {
  if (!status) {
    for (const id of ['fact-poll', 'fact-pending', 'fact-service', 'fact-settings', 'fact-opencode', 'fact-outbox']) {
      setText(id, '—');
    }
    show('last-error', false);
    return;
  }
  const service = status.service ?? {};
  setText('fact-poll', service.lastPollAt ? relative(service.lastPollAt) : 'never');
  const pending = status.pending ?? { questions: 0, permissions: 0 };
  setText('fact-pending', `${pending.questions} question${pending.questions === 1 ? '' : 's'} · ${pending.permissions} permission${pending.permissions === 1 ? '' : 's'}`);
  setText('fact-service', `${status.version ?? '?'} · ${duration(service.uptimeMs ?? 0)}`);
  setText('fact-settings', service.settingsReady ? 'Ready' : 'Starting');
  setText('fact-opencode', service.opencodeAvailable ? 'Available' : 'Not available');
  setText('fact-outbox', String(service.outbox ?? 0));

  const lastError = service.lastError;
  if (lastError) {
    show('last-error', true);
    setText('last-error', lastError.description || lastError.message || 'Service error');
  } else {
    show('last-error', false);
  }
};

const openRemoveDialog = (id, trigger, inSettings = false) => {
  const dialog = $('remove-dialog');
  if (!dialog || dialog.open) return;
  state.pendingRemoveId = id;
  state.pendingRemoveInSettings = Boolean(inSettings);
  state.removeTrigger = trigger;
  setText('remove-chat-id', String(id));
  setText('remove-dialog-title', inSettings ? 'Remove pairing?' : 'Remove chat?');
  setText('remove-dialog-text', inSettings
    ? 'will stop being paired. The settings allowlist still allows it, so remove it in Settings → Integrations to revoke access.'
    : 'will stop receiving questions and permissions. Pair it again with a new code if needed.');
  const confirm = $('remove-confirm');
  if (confirm) confirm.textContent = inSettings ? 'Remove pairing' : 'Remove chat';
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
  $('remove-cancel')?.focus();
};

const closeRemoveDialog = () => {
  const dialog = $('remove-dialog');
  if (!dialog) return;
  if (typeof dialog.close === 'function' && dialog.open) dialog.close();
  else dialog.removeAttribute('open');
};

const renderAllowlist = (status) => {
  const allowlist = status?.allowlist ?? { settings: [], paired: [], effective: [], primaryChatId: null };
  const list = $('allowlist');
  if (!list) return;
  list.replaceChildren();
  const effective = Array.isArray(allowlist.effective) ? allowlist.effective : [];
  setText('allowlist-count', `${effective.length} chat${effective.length === 1 ? '' : 's'}`);
  if (!effective.length) {
    const empty = document.createElement('li');
    empty.className = 'muted small';
    empty.textContent = isConfigured()
      ? 'No allowed chats yet. Create a pairing code.'
      : 'No allowed chats yet. Add or fix the bot token, then create a pairing code.';
    list.append(empty);
  }
  const pairedIds = Array.isArray(allowlist.paired) ? allowlist.paired.map(Number) : [];
  const settingsIds = Array.isArray(allowlist.settings) ? allowlist.settings.map(Number) : [];
  const primaryId = allowlist.primaryChatId === null || allowlist.primaryChatId === undefined
    ? null
    : Number(allowlist.primaryChatId);
  for (const rawId of effective) {
    const id = Number(rawId);
    const paired = pairedIds.includes(id);
    const item = document.createElement('li');
    item.className = 'chip';
    const label = document.createElement('span');
    label.textContent = String(id);
    item.append(label);
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = paired ? 'Paired' : 'From settings';
    item.append(tag);
    if (primaryId === id) {
      const primaryTag = document.createElement('span');
      primaryTag.className = 'tag';
      primaryTag.textContent = 'Event chat';
      item.append(primaryTag);
    }
    if (paired) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'chip-remove';
      remove.setAttribute('aria-label', `Remove chat ${id}`);
      remove.append(createIcon('remove', 12));
      remove.addEventListener('click', () => openRemoveDialog(id, remove, settingsIds.includes(id)));
      item.append(remove);
    }
    list.append(item);
  }
  setText('primary-chat', primaryId === null
    ? 'No event chat yet. Pair a private chat to receive questions and permissions.'
    : `Events go to chat ${primaryId} until a session is selected.`);
};

const markPairExpired = (pairing) => {
  state.expiredPairCode = pairing.code;
  setText('pair-code', 'Expired');
  setText('pair-expiry', '');
  show('pair-send', false);
  show('pair-expired', true);
  show('pair-replace', false);
  $('pair-code-box')?.classList.add('expired');
};

const renderPairing = (status) => {
  const pairing = status?.pairing ?? null;
  show('pair-code-box', Boolean(pairing));
  if (pairing) {
    const expired = pairing.expiresAt <= Date.now();
    setText('pair-code', expired ? 'Expired' : pairing.code);
    setText('pair-code-inline', pairing.code);
    show('pair-send', !expired);
    show('pair-expired', expired);
    show('pair-replace', !expired);
    const box = $('pair-code-box');
    if (box) box.classList.toggle('expired', expired);
    if (expired) state.expiredPairCode = pairing.code;
    else {
      state.expiredPairCode = null;
      setText('pair-expiry', '');
      updateExpiry();
    }
  } else {
    state.expiredPairCode = null;
  }
  renderAllowlist(status);
  updateActions();
};

const updateExpiry = () => {
  const pairing = state.status?.pairing;
  if (!pairing) return;
  const remaining = Math.max(0, pairing.expiresAt - Date.now());
  if (remaining <= 0) {
    if (state.expiredPairCode !== pairing.code) markPairExpired(pairing);
    return;
  }
  setText('pair-expiry', `expires in ${Math.floor(remaining / 60000)}m ${Math.floor((remaining % 60000) / 1000)}s`);
};

const renderSelection = (status) => {
  const selection = status?.selection ?? null;
  const hasSelection = Boolean(selection?.sessionId);
  setText('selection-state', hasSelection ? 'Selected' : 'No session');
  if (!hasSelection) {
    setText('selection-current', 'No session selected. Send /menu to the bot to choose a project and a session.');
    setText('selection-project', '—');
    setText('selection-session', '—');
    setText('selection-chat', '—');
    return;
  }
  const chat = selection.chatId ? `chat ${selection.chatId}` : 'the event chat';
  setText('selection-current', `Questions, permissions and turn notices for ${selection.title || selection.sessionId} arrive in ${chat}.`);
  setText('selection-project', selection.projectName || selection.directory || 'unknown');
  setText('selection-session', `${selection.title || 'Untitled'} — ${selection.sessionId}`);
  setText('selection-chat', selection.chatId ? String(selection.chatId) : 'event chat');
};

const renderNotify = (status) => {
  const preferences = status?.preferences;
  if (!preferences) return;
  const select = $('notify-mode');
  if (select && !state.busy.has('notify')) select.value = preferences.notifyMode;
  const setting = preferences.setting || 'all';
  const source = preferences.override
    ? `set here (${preferences.notifyMode})`
    : `from the integration setting (${setting})`;
  setText('notify-hint', `Active means the session asked a question, requested permission, or was messaged from Telegram in the last 24 hours. Current: ${source}.`);
  show('notify-actions', Boolean(preferences.override));
  const reset = $('notify-reset');
  if (reset) reset.textContent = `Use the integration setting (${setting})`;
};

const renderEvents = (status) => {
  const events = Array.isArray(status?.events) ? status.events : [];
  const list = $('events');
  if (!list) return;
  list.replaceChildren();
  setText('event-count', events.length ? `${events.length} shown` : '');
  if (!events.length) {
    const empty = document.createElement('li');
    empty.className = 'muted';
    empty.textContent = 'No events yet. Questions and permissions will appear here.';
    list.append(empty);
    return;
  }
  for (const event of events) {
    const item = document.createElement('li');
    const iconWrap = document.createElement('span');
    iconWrap.className = 'event-icon';
    iconWrap.append(createIcon(eventIconName(event.type)));
    item.append(iconWrap);
    const main = document.createElement('div');
    main.className = 'event-main';
    const title = document.createElement('div');
    title.className = 'event-title';
    title.textContent = event.sessionTitle || event.sessionId || 'Session';
    const meta = document.createElement('div');
    meta.className = 'event-meta';
    meta.textContent = `${String(event.type).replace(/-/g, ' ')} · ${relative(event.at)}`;
    main.append(title, meta);
    item.append(main);
    const badge = deliveryBadge(event.delivery || 'received');
    if (badge) {
      const element = document.createElement('span');
      element.className = `badge ${badge.tone}`.trim();
      element.textContent = badge.label;
      if (event.detail) element.title = String(event.detail);
      item.append(element);
    }
    list.append(item);
  }
};

const sidecarText = (sidecar) => {
  if (!sidecar) return '—';
  if (!sidecar.configured) return 'Not configured';
  return sidecar.up ? `Up${Number.isFinite(sidecar.latencyMs) ? ` · ${sidecar.latencyMs} ms` : ''}` : 'Down';
};

const voiceSourceText = (sidecar) => {
  if (!sidecar) return '—';
  if (sidecar.source === 'setting') return 'Saved here';
  if (sidecar.source === 'env') return 'Environment setting';
  if (sidecar.source === 'default') return 'Default';
  return sidecar.configured ? 'Configured' : 'Default';
};

const voiceTargetText = (voice) => {
  if (!voice) return '—';
  if (voice.target === 'sidecar') return 'GigaAM sidecar';
  if (voice.target === 'openchamber') return voice.fallback ? 'OpenChamber local (fallback)' : 'OpenChamber local';
  return 'Unavailable';
};

const voiceConfigHint = (sidecar) => {
  if (!sidecar) return 'The GigaAM sidecar URL is saved by this extension; no app restart is needed.';
  if (sidecar.source === 'setting') return 'Saved here. Clear returns to the environment setting or the default.';
  if (sidecar.source === 'env') return 'Using the environment setting. Save a URL here to override it.';
  return 'No URL saved. Save one to send voice notes to the GigaAM sidecar.';
};

const renderVoice = () => {
  const voice = state.voice;
  const sidecar = voice?.sidecar;
  const issue = Boolean(state.voiceError || voice?.error || (sidecar?.configured && !sidecar?.up));

  const summary = $('voice-summary');
  if (summary) {
    let text = 'Checking…';
    if (state.voiceError) text = 'Status unavailable';
    else if (!voice) text = 'Checking…';
    else if (voice.error) text = 'Status unavailable';
    else if (!sidecar) text = 'OpenChamber local';
    else if (sidecar.configured) text = sidecar.up ? `GigaAM sidecar · up${Number.isFinite(sidecar.latencyMs) ? ` · ${sidecar.latencyMs} ms` : ''}` : 'GigaAM sidecar · down';
    else text = 'OpenChamber local';
    if (summary.textContent !== text) summary.textContent = text;
    summary.classList.toggle('issue', issue);
  }

  setText('voice-sidecar', sidecarText(sidecar));
  setText('voice-source', voiceSourceText(sidecar));
  setText('voice-target', voiceTargetText(voice));
  setText('voice-model', voice?.model || '—');

  const input = $('voice-sidecar-url');
  if (input) {
    input.disabled = state.voiceConfigSaving;
    if (document.activeElement !== input && !state.voiceConfigDirty && !state.voiceConfigSaving) {
      const nextUrl = sidecar && sidecar.source !== 'default' ? (sidecar.url || '') : '';
      if (input.value !== nextUrl) input.value = nextUrl;
    }
  }
  setText('voice-config-hint', voiceConfigHint(sidecar));

  const last = voice?.lastTranscript;
  const meta = $('voice-last-meta');
  const text = $('voice-last-text');
  if (last?.text) {
    show('voice-last-text', true);
    if (text) text.textContent = last.text;
    if (meta) {
      const target = last.target === 'sidecar' ? 'GigaAM sidecar'
        : last.target === 'openchamber' ? 'OpenChamber' : (last.target || 'unknown');
      const model = last.model || 'unknown model';
      const took = Number.isFinite(last.durationMs) ? `${last.durationMs} ms` : 'duration unknown';
      meta.textContent = `${relative(last.at)} · ${target} · ${model} · ${took}${last.truncated ? ' · shortened' : ''}`;
    }
  } else {
    show('voice-last-text', false);
    if (text) text.textContent = '';
    if (meta) meta.textContent = 'No voice note transcribed since the service started.';
  }

  if (state.voiceError) {
    setResult('voice-result', state.voiceError, true);
  } else if (voice?.error) {
    setResult('voice-result', voice.error, true);
  } else if (sidecar?.configured && !sidecar.up) {
    setResult('voice-result', sidecar.error || 'The GigaAM sidecar is not answering. Voice notes fall back to OpenChamber local.', true);
  } else {
    setResult('voice-result', '');
  }

  if (issue && state.voiceAttention !== 'issue') {
    state.voiceAttention = 'issue';
    const details = $('voice-card');
    if (details) details.open = true;
  } else if (!issue) {
    state.voiceAttention = 'ok';
  }

  updateVoiceActions();
};

const renderStatus = (status) => {
  state.status = status;
  const usable = Boolean(status) && !state.error;
  if (state.error) {
    setPill('not reachable', 'error');
    setText('subtitle', 'Status unavailable');
  } else if (!status) {
    setPill('starting', 'neutral');
    setText('subtitle', 'Connecting to the local service…');
  } else if (state.reconnecting) {
    setPill('reconnecting', 'warning');
    setText('subtitle', `Last update ${relative(state.lastLoadedAt)}`);
  } else if (!status.configured) {
    setPill('needs token', 'warning');
    setText('subtitle', 'Waiting for a bot token');
  } else if (status.token?.looksValid === false) {
    setPill('token invalid', 'warning');
    setText('subtitle', 'Fix the bot token in Settings → Integrations');
  } else if (status.bot?.username) {
    setPill('connected', 'success');
    setText('subtitle', `@${status.bot.username}`);
  } else {
    setPill('connecting', 'warning');
    setText('subtitle', 'Bot token saved; connecting to Telegram…');
  }

  for (const element of document.querySelectorAll('.requires-snapshot')) {
    element.classList.toggle('hidden', !usable);
  }
  renderSetup(status);
  renderFacts(usable ? status : null);
  if (usable) {
    renderPairing(status);
    renderSelection(status);
    renderNotify(status);
    renderEvents(status);
  }
  updateActions();

  const pending = usable ? (status.pending ?? { questions: 0, permissions: 0 }) : { questions: 0, permissions: 0 };
  const count = (pending.questions ?? 0) + (pending.permissions ?? 0);
  if (typeof host.setBadge === 'function') {
    host.setBadge(count > 0 ? count : null).catch(() => {});
  }
};

const loadStatus = async () => {
  if (state.loading) return;
  if (document.hidden) return;
  state.loading = true;
  try {
    const result = await request('GET', '/status');
    if (result.status === 200 && result.body.ok !== false) {
      state.error = null;
      state.reconnecting = false;
      state.consecutiveErrors = 0;
      state.lastLoadedAt = Date.now();
      renderStatus(result.body);
      if (!state.voice && !state.voiceError) void loadVoiceStatus();
    } else {
      state.consecutiveErrors += 1;
      state.error = { message: result.body.error || `HTTP ${result.status}` };
      state.reconnecting = false;
      renderStatus(state.status);
    }
  } catch (error) {
    state.consecutiveErrors += 1;
    if (isTransientHostError(error) && state.status) {
      // A busy host must not replace a good snapshot with a red timeout banner;
      // the poll retries and the next answer restores the status.
      state.error = null;
      state.reconnecting = true;
      renderStatus(state.status);
    } else {
      state.error = error;
      state.reconnecting = false;
      renderStatus(state.status);
    }
  } finally {
    state.loading = false;
  }
};

const retryStatus = async () => {
  if (state.retrying) return;
  state.retrying = true;
  renderSetup(state.status);
  try {
    await loadStatus();
  } finally {
    state.retrying = false;
    renderSetup(state.status);
  }
};

const loadVoiceStatus = async () => {
  if (state.voiceLoading || document.hidden) return;
  if (!state.status || state.error) return;
  state.voiceLoading = true;
  updateVoiceActions();
  try {
    const result = await request('GET', '/voice-status');
    if (result.status === 200 && result.body.ok) {
      state.voice = result.body.voice;
      state.voiceError = null;
    } else {
      state.voiceError = result.body.error || `HTTP ${result.status}`;
    }
  } catch (error) {
    // Keep the last good data while the host is busy; the next refresh retries.
    state.voiceError = serviceError(error);
  } finally {
    state.voiceLoading = false;
    renderVoice();
  }
};

const saveVoiceConfig = async (url) => {
  if (state.voiceConfigSaving) return;
  if (url !== null) {
    const value = String(url).trim();
    if (!value) {
      setResult('voice-config-result', 'Enter a URL, or use Clear.', true);
      return;
    }
    try {
      const parsed = new URL(value);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('scheme');
    } catch {
      setResult('voice-config-result', 'Enter a full http:// or https:// URL.', true);
      return;
    }
  }
  state.voiceConfigSaving = true;
  setResult('voice-config-result', 'Saving…');
  renderVoice();
  try {
    const result = await request('POST', '/voice-config', { url });
    if (result.status === 200 && result.body.ok) {
      if (result.body.voice) state.voice = result.body.voice;
      state.voiceError = null;
      state.voiceConfigDirty = false;
      setResult('voice-config-result', url ? 'Saved.' : 'Cleared.');
    } else {
      setResult('voice-config-result', result.body.error || `HTTP ${result.status}`, true);
    }
  } catch (error) {
    setResult('voice-config-result', serviceError(error), true);
  } finally {
    state.voiceConfigSaving = false;
    renderVoice();
  }
};

const sendTest = async () => {
  if (state.busy.has('test') || !hasSnapshot()) return;
  setBusy('test', true);
  setResult('test-result', 'Sending…');
  try {
    const result = await request('POST', '/test');
    const body = result.body;
    if (result.status === 200 && body.ok) {
      const sent = (body.results ?? []).filter((item) => item.ok).length;
      setResult('test-result', `Test sent to ${sent} chat${sent === 1 ? '' : 's'}.`);
    } else {
      setResult('test-result', body.error || `HTTP ${result.status}`, true);
    }
  } catch (error) {
    setResult('test-result', serviceError(error), true);
  } finally {
    setBusy('test', false);
    await loadStatus();
  }
};

const createPairCode = async () => {
  if (state.busy.has('pair') || !hasSnapshot() || !isConfigured()) return;
  setBusy('pair', true);
  setResult('pair-result', 'Creating…');
  try {
    const result = await request('POST', '/pair/code');
    if (result.status === 200 && result.body.ok) {
      if (state.status) {
        state.status.pairing = { code: result.body.code, expiresAt: result.body.expiresAt };
        renderPairing(state.status);
      }
      setResult('pair-result', '');
      await loadStatus();
    } else {
      setResult('pair-result', result.body.error || `HTTP ${result.status}`, true);
    }
  } catch (error) {
    setResult('pair-result', serviceError(error), true);
  } finally {
    setBusy('pair', false);
  }
};

const confirmRemove = async () => {
  const id = state.pendingRemoveId;
  if (id === null || id === undefined) return;
  const inSettings = state.pendingRemoveInSettings;
  const confirm = $('remove-confirm');
  const cancel = $('remove-cancel');
  if (confirm) {
    confirm.disabled = true;
    confirm.textContent = inSettings ? 'Removing pairing…' : 'Removing…';
  }
  if (cancel) cancel.disabled = true;
  try {
    const result = await request('POST', '/allowlist/remove', { id });
    if (result.status !== 200 || !result.body.ok) {
      closeRemoveDialog();
      setResult('pair-result', result.body.error || `HTTP ${result.status}`, true);
      return;
    }
    if (result.body.status) renderStatus(result.body.status);
    state.removeTrigger = null;
    closeRemoveDialog();
    $('pair-button')?.focus();
    setResult('pair-result', inSettings
      ? `Removed the pairing for chat ${id}. It is still allowed by Settings → Integrations.`
      : `Removed chat ${id}.`);
  } catch (error) {
    closeRemoveDialog();
    setResult('pair-result', serviceError(error), true);
  } finally {
    if (confirm) {
      confirm.disabled = false;
      confirm.textContent = 'Remove chat';
    }
    if (cancel) cancel.disabled = false;
  }
};

const changeNotifyMode = async () => {
  if (state.busy.has('notify') || !hasSnapshot()) return;
  const select = $('notify-mode');
  if (!select) return;
  setBusy('notify', true);
  setResult('notify-result', 'Saving…');
  try {
    const result = await request('POST', '/notify-mode', { mode: select.value });
    if (result.status === 200 && result.body.ok) {
      setResult('notify-result', 'Saved.');
      await loadStatus();
    } else {
      setResult('notify-result', result.body.error || `HTTP ${result.status}`, true);
    }
  } catch (error) {
    setResult('notify-result', serviceError(error), true);
  } finally {
    setBusy('notify', false);
    renderNotify(state.status);
  }
};

const resetNotifyMode = async () => {
  if (state.busy.has('notify') || !hasSnapshot()) return;
  setBusy('notify', true);
  setResult('notify-result', 'Saving…');
  try {
    const result = await request('POST', '/notify-mode', { mode: null });
    if (result.status === 200 && result.body.ok) {
      setResult('notify-result', 'Using the integration setting.');
      await loadStatus();
    } else {
      setResult('notify-result', result.body.error || `HTTP ${result.status}`, true);
    }
  } catch (error) {
    setResult('notify-result', serviceError(error), true);
  } finally {
    setBusy('notify', false);
    renderNotify(state.status);
  }
};

const bind = () => {
  $('test-button').addEventListener('click', () => void sendTest());
  $('pair-button').addEventListener('click', () => void createPairCode());
  $('notify-mode').addEventListener('change', () => void changeNotifyMode());
  $('notify-reset').addEventListener('click', () => void resetNotifyMode());
  $('retry-button').addEventListener('click', () => void retryStatus());
  $('voice-refresh-button').addEventListener('click', () => void loadVoiceStatus());

  // The guest panel is a sandboxed iframe without allow-forms, so a <form>
  // submit is blocked before any listener runs. Save is a plain button, and an
  // Enter press in the URL field calls the same path.
  const saveVoiceFromInput = () => {
    const input = $('voice-sidecar-url');
    if (!input) return;
    void saveVoiceConfig(input.value.trim());
  };
  $('voice-save-button').addEventListener('click', saveVoiceFromInput);
  $('voice-sidecar-url').addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    saveVoiceFromInput();
  });
  $('voice-clear-button').addEventListener('click', () => {
    const input = $('voice-sidecar-url');
    if (input) input.value = '';
    state.voiceConfigDirty = false;
    void saveVoiceConfig(null);
  });
  $('voice-sidecar-url').addEventListener('input', () => {
    state.voiceConfigDirty = true;
    updateVoiceActions();
  });
  $('voice-card').addEventListener('toggle', () => {
    if ($('voice-card')?.open) void loadVoiceStatus();
  });

  $('remove-cancel').addEventListener('click', closeRemoveDialog);
  $('remove-confirm').addEventListener('click', () => void confirmRemove());
  $('remove-dialog').addEventListener('close', () => {
    state.pendingRemoveId = null;
    state.pendingRemoveInSettings = false;
    const trigger = state.removeTrigger;
    state.removeTrigger = null;
    trigger?.focus?.();
  });

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      void loadStatus();
      void loadVoiceStatus();
    }
  });
};

host.onReady((ctx) => {
  try {
    applyHostReady(ctx, document.documentElement);
  } catch {
    // The panel still works with its fallback colours.
  }
  document.body.dataset.theme = ctx?.theme?.mode ?? 'light';
  document.body.dataset.surface = ctx?.surface ?? 'panel';
});

if (typeof host.onServiceEvent === 'function') {
  host.onServiceEvent((event) => {
    if (event?.topic === 'status') void loadStatus();
  });
}

bind();
void loadStatus();
setInterval(() => void loadStatus(), 5000);
setInterval(() => {
  if (state.status && !state.error) void loadVoiceStatus();
}, 30_000);
setInterval(() => updateExpiry(), 1000);
