import { connectHost } from '@openchamber/sdk';
import { applyHostReady } from '@openchamber/sdk/ui';
import { isTransientHostError, sessionListErrorText } from './lead-picker.mjs';

const host = connectHost();
const $ = (id) => document.getElementById(id);

const state = {
  status: null,
  service: 'starting',
  error: null,
  loading: false,
  busy: new Set(),
  sessions: [],
  sessionsLoading: false,
  sessionsError: null,
  leadSelectionTouched: false,
  leadOptionsKey: '',
  testResult: '',
  pairResult: '',
  notifyResult: '',
  leadResult: '',
  voice: null,
  voiceError: null,
  voiceLoading: false,
  voiceConfigSaving: false,
  voiceConfigDirty: false,
  crewNotifySaving: false,
  lastLoadedAt: 0,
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
  if (element) element.textContent = text;
};

const setPill = (text, tone) => {
  const element = $('service-pill');
  if (!element) return;
  element.textContent = text;
  element.className = `pill ${tone}`;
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

const serviceError = (error) => {
  if (!error) return 'Unknown error';
  if (error.code === 'NO_SERVICE') return 'The local service is not approved yet. Allow it in Settings → Extensions → Telegram Desk.';
  if (error.code === 'DISABLED') return 'The extension is paused in Settings → Extensions.';
  if (error.code === 'SERVICE_FAILED') return 'The local service failed to start. Check the OpenChamber logs.';
  if (error.code === 'REQUEST_FAILED') return 'The service did not answer. It may have restarted.';
  if (isTransientHostError(error)) return 'OpenChamber host is busy; retrying…';
  return error.message || String(error);
};

const setBusy = (key, value) => {
  if (value) state.busy.add(key);
  else state.busy.delete(key);
  if (key === 'test') $('test-button').disabled = value;
  if (key === 'pair') $('pair-button').disabled = value;
  if (key === 'notify') $('notify-mode').disabled = value;
  if (key === 'crew-notify') $('crew-notify-toggle').disabled = value;
  if (key === 'lead') {
    $('lead-set-button').disabled = value;
    $('lead-clear-button').disabled = value;
    $('lead-session').disabled = value;
  }
};

const setResult = (id, text, isError = false) => {
  const element = $(id);
  if (!element) return;
  element.textContent = text || '';
  element.classList.toggle('hidden', !text);
  element.classList.toggle('error', Boolean(isError));
};

const renderSetup = (status) => {
  if (state.error) {
    show('setup-card', true);
    setText('setup-title', 'The service is not reachable');
    setText('setup-body', serviceError(state.error));
    return;
  }
  if (!status) {
    show('setup-card', false);
    return;
  }
  if (!status.configured) {
    show('setup-card', true);
    setText('setup-title', 'Add a bot token');
    setText('setup-body', 'Open Settings → Integrations → Telegram Desk. Paste the BotFather token into “Bot token used by the service”, then save by clicking outside the field. The API token field and Connect button are not used by this extension.');
    return;
  }
  if (!status.token.looksValid) {
    show('setup-card', true);
    setText('setup-title', 'The bot token does not look valid');
    setText('setup-body', 'Open Settings → Integrations → Telegram Desk → Bot token and paste the token from @BotFather again.');
    return;
  }
  if (!status.service.hostAvailable) {
    show('setup-card', true);
    setText('setup-title', 'OpenChamber callback is unavailable');
    setText('setup-body', 'The service was started without OPENCHAMBER_HOST_CALLBACK_URL. Restart OpenChamber from the desktop or web app.');
    return;
  }
  show('setup-card', false);
};

const renderFacts = (status) => {
  const service = status?.service ?? {};
  setText('fact-service', `${status?.version ?? '?'} · ${duration(service.uptimeMs ?? 0)} · ${service.settingsReady ? 'settings ok' : 'settings pending'}`);
  setText('fact-bot', status?.bot?.username ? `@${status.bot.username}` : (status?.configured ? 'checking…' : 'no token'));
  setText('fact-poll', status?.service?.lastPollAt ? relative(status.service.lastPollAt) : 'never');
  setText('fact-opencode', service.opencodeAvailable ? 'available' : 'event registry only');
  const pending = status?.pending ?? { questions: 0, permissions: 0 };
  setText('fact-pending', `${pending.questions} question${pending.questions === 1 ? '' : 's'} · ${pending.permissions} permission${pending.permissions === 1 ? '' : 's'}`);
  setText('fact-outbox', `${service.outbox ?? 0} queued`);
  const lastError = status?.service?.lastError;
  if (lastError) {
    show('last-error', true);
    setText('last-error', lastError.description || lastError.message || 'Service error');
  } else if (state.error) {
    show('last-error', true);
    setText('last-error', serviceError(state.error));
  } else {
    show('last-error', false);
  }
};

const renderPairing = (status) => {
  const pairing = status?.pairing;
  show('pair-code-box', Boolean(pairing));
  if (pairing) {
    setText('pair-code', pairing.code);
    setText('pair-code-inline', pairing.code);
    updateExpiry();
  }
  const allowlist = status?.allowlist ?? { settings: [], paired: [], effective: [], primaryChatId: null };
  const list = $('allowlist');
  list.replaceChildren();
  const effective = Array.isArray(allowlist.effective) ? allowlist.effective : [];
  setText('allowlist-count', `${effective.length} chat${effective.length === 1 ? '' : 's'}`);
  if (!effective.length) {
    const empty = document.createElement('li');
    empty.className = 'muted small';
    empty.textContent = 'No allowed chats yet. Create a pairing code.';
    list.append(empty);
  }
  for (const rawId of effective) {
    const id = Number(rawId);
    const paired = Array.isArray(allowlist.paired) && allowlist.paired.includes(id);
    const item = document.createElement('li');
    item.className = 'chip';
    const label = document.createElement('span');
    label.textContent = String(id);
    item.append(label);
    const tag = document.createElement('span');
    tag.className = 'tag';
    tag.textContent = paired ? 'paired' : 'settings';
    item.append(tag);
    if (allowlist.primaryChatId === id) {
      const primaryTag = document.createElement('span');
      primaryTag.className = 'tag';
      primaryTag.textContent = 'events';
      item.append(primaryTag);
    }
    if (paired) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.textContent = '×';
      remove.title = `Remove ${id} from paired chats`;
      remove.addEventListener('click', () => void removeChat(id));
      item.append(remove);
    }
    list.append(item);
  }
  setText('primary-chat', allowlist.primaryChatId
    ? `Questions, permissions and turn notices go to chat ${allowlist.primaryChatId}. Commands work from every allowed chat.`
    : 'No event chat yet. Pair a private chat to receive questions and permissions.');
};

const renderNotify = (status) => {
  const preferences = status?.preferences;
  if (!preferences) return;
  const select = $('notify-mode');
  if (select.value !== preferences.notifyMode) select.value = preferences.notifyMode;
  const source = preferences.override ? 'set here' : `from settings: ${preferences.setting}`;
  setText('notify-hint', `Active means a session asked a question, requested permission, or was messaged from Telegram in the last 24 hours. The default is all. Current value: ${source}.`);
};

const renderCrewNotify = (status) => {
  const notices = status?.crewNotices;
  const toggle = $('crew-notify-toggle');
  if (toggle && !state.crewNotifySaving) toggle.checked = notices ? notices.enabled !== false : true;
  const lead = status?.lead;
  if (!notices) {
    setText('crew-notify-hint', 'When a Crew task finishes, send one prompt to the Telegram lead so it can tell you in its own words. Crew keeps the full report.');
    return;
  }
  const when = notices.lastWakeAt ? `last wake ${relative(notices.lastWakeAt)}` : 'no wake yet';
  const wakes = notices.wakes ? ` · ${notices.wakes} wake${notices.wakes === 1 ? '' : 's'}` : '';
  const noLead = notices.enabled && !lead?.sessionId ? ' · no Telegram lead bound, nothing is sent' : '';
  const error = notices.lastError ? ` · ${notices.lastError}` : '';
  setText('crew-notify-hint', `When a Crew task finishes, send one prompt to the Telegram lead so it can tell you in its own words. Crew keeps the full report. ${notices.enabled ? 'On' : 'Off'} · ${when}${wakes}${noLead}${error}`);
};

const sidecarText = (sidecar) => {
  if (!sidecar) return '—';
  const stateText = sidecar.configured
    ? (sidecar.up ? 'up' : 'down')
    : (sidecar.up ? 'not configured · default up' : 'not configured');
  const latency = Number.isFinite(sidecar.latencyMs) ? ` · ${sidecar.latencyMs} ms` : '';
  return `${stateText}${latency}${sidecar.url ? ` · ${sidecar.url}` : ''}`;
};

const sidecarModelText = (sidecar) => {
  if (!sidecar) return '—';
  if (!sidecar.up) return sidecar.error || 'unavailable';
  const model = sidecar.model || 'no model reported';
  const uptime = Number.isFinite(sidecar.uptimeSeconds) ? ` · up ${duration(sidecar.uptimeSeconds * 1000)}` : '';
  return `${model}${uptime}`;
};

const voiceTargetText = (voice) => {
  if (!voice) return '—';
  if (voice.target === 'sidecar') return 'GigaAM sidecar';
  if (voice.target === 'openchamber') return voice.fallback ? 'OpenChamber local (fallback)' : 'OpenChamber local';
  return 'Unavailable';
};

const voiceSourceText = (sidecar) => {
  if (!sidecar) return '—';
  if (sidecar.source === 'setting') return 'saved here';
  if (sidecar.source === 'env') return 'VOICE_STT_URL';
  if (sidecar.source === 'default') return 'default (not set)';
  return sidecar.configured ? 'configured' : 'default (not set)';
};

const voiceConfigHint = (sidecar) => {
  if (!sidecar) return 'The sidecar URL is saved by this extension; no env change or app restart is needed.';
  if (sidecar.source === 'setting') return 'Saved here; it takes priority over VOICE_STT_URL. Clear it to go back to the env or the default.';
  if (sidecar.source === 'env') return 'From VOICE_STT_URL. Save a URL here to override it without changing the environment.';
  return 'No URL set, so voice notes use OpenChamber local. Save one to send them to the GigaAM sidecar.';
};

const renderVoice = () => {
  const voice = state.voice;
  const sidecar = voice?.sidecar;
  const button = $('voice-refresh-button');
  if (button) button.disabled = state.voiceLoading;
  setText('voice-sidecar', sidecarText(sidecar));
  setText('voice-source', voiceSourceText(sidecar));
  setText('voice-sidecar-model', sidecarModelText(sidecar));
  setText('voice-target', voiceTargetText(voice));
  setText('voice-model', voice?.model || voice?.status?.activeModel || '—');
  const input = $('voice-sidecar-url');
  if (input) {
    input.disabled = state.voiceConfigSaving;
    if (document.activeElement !== input && !state.voiceConfigDirty) {
      input.value = sidecar && sidecar.source !== 'default' ? sidecar.url : '';
    }
  }
  const save = $('voice-save-button');
  if (save) save.disabled = state.voiceConfigSaving;
  const clear = $('voice-clear-button');
  if (clear) clear.disabled = state.voiceConfigSaving;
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
  if (state.voiceError) setResult('voice-result', state.voiceError, true);
  else if (voice?.error) setResult('voice-result', voice.error, true);
  else setResult('voice-result', '');
};

const loadVoiceStatus = async () => {
  if (state.voiceLoading || document.hidden) return;
  state.voiceLoading = true;
  renderVoice();
  try {
    const result = await request('GET', '/voice-status');
    if (result.status === 200 && result.body.ok) {
      state.voice = result.body.voice;
      state.voiceError = null;
    } else {
      state.voice = null;
      state.voiceError = result.body.error || `HTTP ${result.status}`;
    }
  } catch (error) {
    // Keep the last good card while the host is busy; the next refresh retries.
    state.voiceError = serviceError(error);
  } finally {
    state.voiceLoading = false;
    renderVoice();
  }
};

const saveVoiceConfig = async (url) => {
  if (state.voiceConfigSaving) return;
  state.voiceConfigSaving = true;
  setResult('voice-config-result', 'Saving…');
  renderVoice();
  try {
    const result = await request('POST', '/voice-config', { url });
    if (result.status === 200 && result.body.ok) {
      if (result.body.voice) state.voice = result.body.voice;
      state.voiceError = null;
      state.voiceConfigDirty = false;
      setResult('voice-config-result', url
        ? 'Saved. Voice notes use this sidecar; Clear returns to the env or the default.'
        : 'Cleared. Using VOICE_STT_URL or the default URL.');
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

const renderLeadSessionsStatus = () => {
  const status = $('lead-sessions-status');
  const retry = $('lead-retry-button');
  if (!status || !retry) return;
  const message = state.sessionsError ? sessionListErrorText(state.sessionsError) : '';
  status.textContent = message;
  status.classList.toggle('hidden', !message);
  retry.classList.toggle('hidden', !message);
  retry.disabled = state.sessionsLoading;
};

const renderLeadSessions = () => {
  const select = $('lead-session');
  if (!select) return;
  const currentValue = select.value;
  const lead = state.status?.lead ?? null;
  const sessions = Array.isArray(state.sessions) ? [...state.sessions] : [];
  if (lead?.sessionId && !sessions.some((session) => session.id === lead.sessionId)) {
    sessions.unshift({ id: lead.sessionId, title: lead.title || lead.sessionId, status: 'unknown' });
  }
  const optionsKey = JSON.stringify([
    lead?.sessionId ?? null,
    state.sessionsError ? 'error' : 'ok',
    sessions.map((session) => [session.id, session.title ?? null, session.status ?? null]),
  ]);
  if (optionsKey === state.leadOptionsKey) {
    if (sessions.some((session) => session.id === currentValue)) select.value = currentValue;
    renderLeadSessionsStatus();
    return;
  }
  state.leadOptionsKey = optionsKey;
  select.replaceChildren();
  if (!sessions.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = state.sessionsError ? 'Sessions unavailable — Retry' : 'No sessions known yet';
    select.append(option);
    renderLeadSessionsStatus();
    return;
  }
  for (const session of sessions) {
    const option = document.createElement('option');
    option.value = session.id;
    const title = session.title || session.id;
    option.textContent = `${title} — ${session.id}${session.status ? ` (${session.status})` : ''}`;
    select.append(option);
  }
  // Until the user picks a row, keep the active lead selected; after a manual
  // choice, a 3-second status refresh must not reset the picker.
  const preferred = state.leadSelectionTouched ? currentValue : (lead?.sessionId || currentValue);
  const desired = sessions.some((session) => session.id === preferred)
    ? preferred
    : (lead?.sessionId || sessions[0].id);
  select.value = desired;
  renderLeadSessionsStatus();
};

const renderLead = (status) => {
  const lead = status?.lead ?? { sessionId: null, title: null, setAt: null, paused: false };
  const hasLead = Boolean(lead.sessionId);
  setText('lead-state', lead.paused ? 'paused' : hasLead ? 'active' : 'no lead');
  if (lead.paused) {
    setText('lead-current', 'The previous lead was removed, so delivery is paused. Choose a new lead to resume events.');
  } else if (hasLead) {
    setText('lead-current', `Events, commands and replies target ${lead.title || lead.sessionId} (${lead.sessionId}).`);
  } else {
    setText('lead-current', 'No lead is set. Events from every session follow the notification mode.');
  }
  const clear = $('lead-clear-button');
  if (clear) clear.disabled = !hasLead && !lead.paused;
  renderLeadSessions();
};

const loadSessions = async () => {
  if (state.sessionsLoading || document.hidden) return;
  state.sessionsLoading = true;
  renderLeadSessionsStatus();
  try {
    const result = await request('GET', '/sessions');
    if (result.status === 200 && result.body.ok !== false) {
      state.sessions = Array.isArray(result.body.sessions) ? result.body.sessions : [];
      state.sessionsError = null;
    } else {
      state.sessionsError = { message: result.body.error || `HTTP ${result.status}` };
    }
  } catch (error) {
    // Keep the previous list and the current lead; a host timeout stays a small
    // retry note instead of replacing the panel with an error banner.
    state.sessionsError = error;
  } finally {
    state.sessionsLoading = false;
    renderLeadSessions();
  }
};

const setLead = async () => {
  const sessionId = $('lead-session').value;
  if (!sessionId) {
    setResult('lead-result', 'Choose a session first.', true);
    return;
  }
  setBusy('lead', true);
  setResult('lead-result', 'Saving…');
  try {
    const result = await request('POST', '/lead', { sessionId });
    if (result.status === 200 && result.body.ok) {
      setResult('lead-result', 'The Telegram lead is set.');
      await loadStatus();
      await loadSessions();
    } else {
      setResult('lead-result', result.body.error || `HTTP ${result.status}`, true);
    }
  } catch (error) {
    setResult('lead-result', serviceError(error), true);
  } finally {
    setBusy('lead', false);
    renderLead(state.status);
  }
};

const clearLead = async () => {
  setBusy('lead', true);
  setResult('lead-result', 'Saving…');
  try {
    const result = await request('POST', '/lead', { sessionId: null });
    if (result.status === 200 && result.body.ok) {
      setResult('lead-result', 'Lead cleared. Events follow the notification mode again.');
      await loadStatus();
    } else {
      setResult('lead-result', result.body.error || `HTTP ${result.status}`, true);
    }
  } catch (error) {
    setResult('lead-result', serviceError(error), true);
  } finally {
    setBusy('lead', false);
    renderLead(state.status);
  }
};

const eventIcon = (type) => ({
  'turn-finished': '✅',
  'turn-failed': '❌',
  'question-asked': '❓',
  'permission-asked': '🔐',
  'turn-started': '🟡',
  'session-created': '🆕',
}[type] ?? '•');

const renderEvents = (status) => {
  const events = Array.isArray(status?.events) ? status.events : [];
  const list = $('events');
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
    const icon = document.createElement('span');
    icon.className = 'event-icon';
    icon.textContent = eventIcon(event.type);
    item.append(icon);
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
    const badge = document.createElement('span');
    const delivery = event.delivery || 'received';
    badge.className = `badge ${delivery === 'sent' ? 'sent' : delivery === 'failed' ? 'failed' : delivery === 'suppressed' ? 'suppressed' : ''}`;
    badge.textContent = delivery === 'queued' ? 'queued' : delivery;
    item.append(badge);
    list.append(item);
  }
};

const renderStatus = (status) => {
  state.status = status;
  const configured = Boolean(status?.configured);
  if (state.error) {
    setPill('not reachable', 'error');
    setText('subtitle', serviceError(state.error));
  } else if (!configured) {
    setPill('needs token', 'warning');
    setText('subtitle', 'Waiting for a bot token in Settings → Integrations');
  } else if (status?.bot?.username) {
    setPill('connected', 'success');
    setText('subtitle', `@${status.bot.username} · long polling active`);
  } else {
    setPill('connecting', 'warning');
    setText('subtitle', 'Token saved; connecting to Telegram…');
  }
  setText('version', `Telegram Desk ${status?.version ?? ''}`.trim());
  renderSetup(status);
  renderFacts(status);
  renderPairing(status);
  renderLead(status);
  renderNotify(status);
  renderCrewNotify(status);
  renderEvents(status);
  const pending = status?.pending ?? { questions: 0, permissions: 0 };
  const count = (pending.questions ?? 0) + (pending.permissions ?? 0);
  if (typeof host.setBadge === 'function') {
    host.setBadge(count > 0 ? count : null).catch(() => {});
  }
};

const updateExpiry = () => {
  const pairing = state.status?.pairing;
  if (!pairing) return;
  const remaining = Math.max(0, pairing.expiresAt - Date.now());
  if (remaining <= 0) {
    setText('pair-expiry', 'expired');
    return;
  }
  setText('pair-expiry', `expires in ${Math.floor(remaining / 60000)}m ${Math.floor((remaining % 60000) / 1000)}s`);
};

const loadStatus = async () => {
  if (state.loading) return;
  if (document.hidden) return;
  state.loading = true;
  try {
    const result = await request('GET', '/status');
    if (result.status === 200 && result.body.ok !== false) {
      state.error = null;
      renderStatus(result.body);
    } else {
      state.error = { message: result.body.error || `HTTP ${result.status}` };
      renderStatus(state.status);
    }
  } catch (error) {
    if (isTransientHostError(error) && state.status) {
      // A busy host must not replace a good snapshot with a red timeout banner;
      // the 3-second poll retries and the next answer restores the status.
      state.error = null;
      renderStatus(state.status);
    } else {
      state.error = error;
      renderStatus(state.status);
    }
  } finally {
    state.loading = false;
    state.lastLoadedAt = Date.now();
  }
};

const refreshServiceState = async () => {
  if (typeof host.serviceStatus !== 'function') {
    state.service = 'unknown';
    return;
  }
  try {
    const result = await host.serviceStatus();
    state.service = result?.status ?? 'unknown';
  } catch {
    state.service = 'unavailable';
  }
};

const sendTest = async () => {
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
  setBusy('pair', true);
  setResult('pair-result', '');
  try {
    const result = await request('POST', '/pair/code');
    if (result.status === 200 && result.body.ok) {
      if (state.status) state.status.pairing = { code: result.body.code, expiresAt: result.body.expiresAt };
      renderPairing(state.status);
      setResult('pair-result', `Send /start ${result.body.code} to the bot in a private chat.`);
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

const removeChat = async (id) => {
  try {
    const result = await request('POST', '/allowlist/remove', { id });
    if (result.status !== 200 || !result.body.ok) {
      setResult('pair-result', result.body.error || `HTTP ${result.status}`, true);
      return;
    }
    if (result.body.status) renderStatus(result.body.status);
    setResult('pair-result', `Removed ${id} from paired chats.`);
  } catch (error) {
    setResult('pair-result', serviceError(error), true);
  }
};

const changeNotifyMode = async () => {
  const mode = $('notify-mode').value;
  setBusy('notify', true);
  setResult('notify-result', 'Saving…');
  try {
    const result = await request('POST', '/notify-mode', { mode });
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
  }
};

const changeCrewNotify = async () => {
  if (state.crewNotifySaving) return;
  const toggle = $('crew-notify-toggle');
  const enabled = Boolean(toggle?.checked);
  state.crewNotifySaving = true;
  setBusy('crew-notify', true);
  setResult('crew-notify-result', 'Saving…');
  try {
    const result = await request('POST', '/crew-notify', { enabled });
    if (result.status === 200 && result.body.ok) {
      if (state.status) state.status.crewNotices = result.body.crewNotices;
      setResult('crew-notify-result', enabled
        ? 'On. The Telegram lead will be prompted when Crew tasks finish.'
        : 'Off. Crew completions stay in Crew.');
      renderCrewNotify(state.status);
      await loadStatus();
    } else {
      setResult('crew-notify-result', result.body.error || `HTTP ${result.status}`, true);
      if (toggle) toggle.checked = !enabled;
    }
  } catch (error) {
    setResult('crew-notify-result', serviceError(error), true);
    if (toggle) toggle.checked = !enabled;
  } finally {
    state.crewNotifySaving = false;
    setBusy('crew-notify', false);
  }
};

const bind = () => {
  $('test-button').addEventListener('click', () => void sendTest());
  $('pair-button').addEventListener('click', () => void createPairCode());
  $('notify-mode').addEventListener('change', () => void changeNotifyMode());
  $('crew-notify-toggle').addEventListener('change', () => void changeCrewNotify());
  $('lead-set-button').addEventListener('click', () => void setLead());
  $('lead-clear-button').addEventListener('click', () => void clearLead());
  $('lead-retry-button').addEventListener('click', () => void loadSessions());
  $('lead-session').addEventListener('change', () => { state.leadSelectionTouched = true; });
  $('voice-refresh-button').addEventListener('click', () => void loadVoiceStatus());
  // The guest panel is a sandboxed iframe without allow-forms, so a <form>
  // submit is blocked before any listener runs. Save is a plain button, and an
  // Enter press in the URL field calls the same path.
  const saveVoiceFromInput = () => {
    const input = $('voice-sidecar-url');
    void saveVoiceConfig(input ? input.value.trim() || null : null);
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
  $('voice-sidecar-url').addEventListener('input', () => { state.voiceConfigDirty = true; });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      void loadStatus();
      void loadSessions();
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
});

if (typeof host.onServiceEvent === 'function') {
  host.onServiceEvent((event) => {
    if (event?.topic === 'status') void loadStatus();
  });
}

bind();
void refreshServiceState().then(() => loadStatus());
void loadSessions();
void loadVoiceStatus();
setInterval(() => void loadStatus(), 3000);
setInterval(() => void loadSessions(), 30_000);
setInterval(() => void loadVoiceStatus(), 30_000);
setInterval(() => updateExpiry(), 1000);
