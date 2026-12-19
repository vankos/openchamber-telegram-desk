'use strict';

const { spawn } = require('node:child_process');

const { discoverAppBases } = require('./app-discovery');
const { redactString, safeError } = require('./log');

const PCM_FORMAT = 'audio/pcm;rate=16000;bits=16';
const PCM_RATE = 16_000;
const PCM_BYTES_PER_SECOND = PCM_RATE * 2;
const MAX_PCM_SECONDS = 10 * 60;
const DEFAULT_MAX_VOICE_BYTES = 20 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const STATUS_TIMEOUT_MS = 5_000;
const HEALTH_TIMEOUT_MS = 2_000;
const FINAL_TIMEOUT_MS = 120_000;
const DEFAULT_SIDECAR_URL = 'http://127.0.0.1:8077';
const MAX_SIDECAR_URL_CHARS = 300;
const LAST_TRANSCRIPT_CHARS = 1_000;

class VoiceError extends Error {
  constructor(message, code = 'VOICE_FAILED', { cause = null } = {}) {
    super(redactString(message));
    this.name = 'VoiceError';
    this.code = code;
    if (cause && typeof cause === 'object') this.cause = cause;
  }
}

const trim = (value) => String(value ?? '').trim();

/**
 * The safe part of a Telegram failure for logs and for the command layer: the
 * original code/status/transient and a redacted description. The bot token is
 * part of the download URL, so it must never reach an error or a log line.
 */
const voiceFailureCause = (error) => {
  if (error?.cause && typeof error.cause === 'object' && !(error.cause instanceof Error)) {
    const cause = error.cause;
    return {
      code: cause.code ?? null,
      status: typeof cause.status === 'number' ? cause.status : null,
      transient: cause.transient === true,
      description: cause.description ? redactString(cause.description) : null,
    };
  }
  const safe = safeError(error);
  const numericCode = typeof error?.code === 'number' ? error.code : null;
  return {
    code: error?.code ?? safe.code ?? null,
    status: typeof error?.status === 'number' ? error.status : numericCode,
    transient: error?.transient === true,
    description: safe.message ?? null,
  };
};

/**
 * The sidecar URL is stored in the extension state (or comes from the env), so
 * validate it before it reaches a fetch or the panel: a full http(s) URL, no
 * credentials, no query or hash (which could carry a token). An empty value
 * clears the stored setting; null/undefined mean the same.
 */
const normalizeSidecarUrl = (value) => {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new VoiceError('The sidecar URL must be a string or null.', 'VOICE_CONFIG_INVALID');
  }
  const raw = value.trim();
  if (!raw) return null;
  if (raw.length > MAX_SIDECAR_URL_CHARS) {
    throw new VoiceError('The sidecar URL is too long.', 'VOICE_CONFIG_INVALID');
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new VoiceError('Enter a full http:// or https:// URL for the sidecar.', 'VOICE_CONFIG_INVALID');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new VoiceError('The sidecar URL must use http:// or https://.', 'VOICE_CONFIG_INVALID');
  }
  if (parsed.username || parsed.password) {
    throw new VoiceError('The sidecar URL must not contain a username or password.', 'VOICE_CONFIG_INVALID');
  }
  parsed.search = '';
  parsed.hash = '';
  const pathname = parsed.pathname.replace(/\/+$/, '');
  parsed.pathname = pathname || '/';
  return parsed.toString().replace(/\/+$/, '');
};

const modelProgress = (status) => {
  const models = Array.isArray(status?.models) ? status.models : [];
  const model = models.find((entry) => entry?.id === status?.activeModel);
  const progress = Number(model?.downloadProgress);
  return Number.isFinite(progress) ? Math.max(0, Math.min(100, Math.round(progress))) : null;
};

const unavailable = (status) => {
  if (status?.reasonCode === 'model_download_in_progress') {
    const progress = modelProgress(status);
    return new VoiceError(
      `The local dictation model is still downloading${progress === null ? '' : ` (${progress}%)`}. Try again when it finishes.`,
      'VOICE_MODEL_DOWNLOADING',
    );
  }
  if (status?.reasonCode === 'model_download_failed') {
    return new VoiceError('The local dictation model could not be downloaded. Retry it in OpenChamber Settings → Voice.', 'VOICE_MODEL_FAILED');
  }
  if (status?.reasonCode === 'models_missing') {
    return new VoiceError('No local dictation model is installed. Install one in OpenChamber Settings → Voice.', 'VOICE_MODEL_MISSING');
  }
  return new VoiceError('Local dictation is not available in OpenChamber.', 'VOICE_STT_UNAVAILABLE');
};

const wireError = (message) => {
  const reasonCode = message?.reasonCode;
  if (reasonCode === 'model_download_in_progress' || reasonCode === 'model_download_failed' || reasonCode === 'models_missing') {
    return unavailable({ reasonCode });
  }
  if (reasonCode === 'model_corrupt') {
    return new VoiceError('The local dictation model is corrupt. Download it again in OpenChamber Settings → Voice.', 'VOICE_MODEL_CORRUPT');
  }
  return new VoiceError('Could not transcribe the voice note.', 'VOICE_STT_FAILED');
};

const ffmpegMissing = () => new VoiceError(
  'Voice notes need ffmpeg on the machine running OpenChamber.',
  'VOICE_FFMPEG_MISSING',
);

/**
 * Decode an OGG/Opus voice note to the PCM16 mono 16 kHz stream the dictation
 * socket expects. ffmpeg reads stdin and writes stdout; nothing is written to
 * disk and no shell is involved.
 */
const decodeWithFfmpeg = (audio, {
  bin = 'ffmpeg',
  maxPcmBytes = PCM_BYTES_PER_SECOND * MAX_PCM_SECONDS,
  spawnImpl = spawn,
} = {}) => new Promise((resolve, reject) => {
  let child;
  let settled = false;
  const finish = (error, value) => {
    if (settled) return;
    settled = true;
    if (error) {
      try { child?.kill?.(); } catch { /* already gone */ }
      reject(error);
      return;
    }
    resolve(value);
  };
  try {
    child = spawnImpl(bin, [
      '-hide_banner',
      '-loglevel', 'error',
      '-i', 'pipe:0',
      '-f', 's16le',
      '-acodec', 'pcm_s16le',
      '-ac', '1',
      '-ar', String(PCM_RATE),
      'pipe:1',
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    finish(error?.code === 'ENOENT'
      ? ffmpegMissing()
      : new VoiceError('Could not start ffmpeg to decode the voice note.', 'VOICE_DECODE_FAILED'));
    return;
  }
  const chunks = [];
  let total = 0;
  child.on?.('error', (error) => {
    finish(error?.code === 'ENOENT'
      ? ffmpegMissing()
      : new VoiceError('Could not run ffmpeg to decode the voice note.', 'VOICE_DECODE_FAILED'));
  });
  child.stdout?.on('data', (chunk) => {
    total += chunk.length;
    if (total > maxPcmBytes) {
      finish(new VoiceError('That voice note is too long to transcribe.', 'VOICE_TOO_LONG'));
      return;
    }
    chunks.push(chunk);
  });
  child.on?.('close', (code) => {
    if (settled) return;
    if (code === 0) finish(null, Buffer.concat(chunks));
    else finish(new VoiceError('Could not decode the voice note.', 'VOICE_DECODE_FAILED'));
  });
  child.stdin?.on?.('error', () => {});
  try {
    child.stdin?.end?.(audio);
  } catch {
    finish(new VoiceError('Could not decode the voice note.', 'VOICE_DECODE_FAILED'));
  }
});

const createVoiceTranscriber = ({
  telegram = null,
  env = process.env,
  fetchImpl = globalThis.fetch,
  WebSocketImpl = globalThis.WebSocket,
  spawnImpl = spawn,
  logger = null,
  clock = Date.now,
  appBase = null,
  localModel = null,
  fallbackToApp = false,
  storedSidecarUrl = null,
  ffmpegPath = null,
  decodeAudio = null,
  maxVoiceBytes = DEFAULT_MAX_VOICE_BYTES,
  chunkBytes = CHUNK_BYTES,
  finalTimeoutMs = FINAL_TIMEOUT_MS,
  statusTimeoutMs = STATUS_TIMEOUT_MS,
  healthTimeoutMs = HEALTH_TIMEOUT_MS,
} = {}) => {
  let storedBase = trim(storedSidecarUrl);
  const configuredModel = trim(localModel);
  let discovered = null;
  let lastTranscript = null;
  const discoveredBase = () => {
    if (discovered === null) discovered = discoverAppBases({ env });
    return discovered[0] ?? null;
  };

  // Resolution order: the setting saved in this panel, then VOICE_STT_URL (the
  // appBase option is the env value in the service), then the default loopback
  // URL. Only the first two count as configured; the default is probed for the
  // card but voice notes stay with OpenChamber until a sidecar is chosen.
  const envSidecarBase = () => trim(appBase) || trim(env.VOICE_STT_URL);
  const resolveSidecar = () => {
    const envUrl = envSidecarBase();
    const base = storedBase || envUrl;
    return {
      url: (base || DEFAULT_SIDECAR_URL).replace(/\/+$/, ''),
      configured: Boolean(base),
      source: storedBase ? 'setting' : envUrl ? 'env' : 'default',
    };
  };
  const setSidecarUrl = (value) => {
    storedBase = trim(value);
  };
  const displayUrl = (value) => {
    try {
      const parsed = new URL(value);
      parsed.username = '';
      parsed.password = '';
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString().replace(/\/+$/, '');
    } catch {
      return String(value ?? '');
    }
  };

  const statusUrl = (origin, model) => {
    const params = new URLSearchParams({ provider: 'local' });
    if (model) params.set('localModel', model);
    return `${origin}/api/dictation/status?${params.toString()}`;
  };

  const fetchStatus = async (origin, model = null) => {
    let response;
    try {
      response = await fetchImpl(statusUrl(origin, model), {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(statusTimeoutMs),
      });
    } catch {
      throw new VoiceError('The dictation service did not answer the status request.', 'VOICE_STT_UNAVAILABLE');
    }
    if (!response.ok) {
      throw new VoiceError(`The dictation service answered HTTP ${response.status}.`, 'VOICE_STT_UNAVAILABLE');
    }
    try {
      return await response.json();
    } catch {
      throw new VoiceError('The dictation service returned an unreadable status.', 'VOICE_STT_UNAVAILABLE');
    }
  };

  // The core reports the default local model unless the client names the
  // selected one. The web dictation client reads sttLocalModel from settings;
  // a Telegram voice note has to do the same to use Whisper/Parakeet instead of
  // silently falling back to the core default.
  const readSettingsModel = async (origin) => {
    try {
      const response = await fetchImpl(`${origin}/api/config/settings`, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(statusTimeoutMs),
      });
      if (!response.ok) return null;
      const body = await response.json();
      return trim(body?.sttLocalModel) || null;
    } catch (error) {
      logger?.debug?.('Could not read sttLocalModel from OpenChamber settings', { code: error?.code ?? null });
      return null;
    }
  };

  const pickModel = (status, requested) => {
    const active = trim(status?.activeModel);
    if (!requested) return active || null;
    const models = Array.isArray(status?.models) ? status.models : [];
    const entry = models.find((item) => item?.id === requested);
    if (entry && entry.installed === false) return active || null;
    return requested;
  };

  const resolveAppTarget = async (origin) => {
    const model = configuredModel || await readSettingsModel(origin);
    const status = await fetchStatus(origin, model);
    return {
      origin,
      target: 'openchamber',
      status,
      model: pickModel(status, model),
    };
  };

  // A sidecar is chosen by the saved setting or VOICE_STT_URL. Without one, use
  // the OpenChamber app and its selected sttLocalModel. If a sidecar is
  // configured but down, fall back to OpenChamber when asked so voice notes
  // keep working.
  const resolveTarget = async () => {
    const sidecar = resolveSidecar();
    if (sidecar.configured) {
      let status = null;
      let failure = null;
      try {
        status = await fetchStatus(sidecar.url, configuredModel || null);
      } catch (error) {
        failure = error;
      }
      if (status?.available === true) {
        return {
          origin: sidecar.url,
          target: 'sidecar',
          status,
          model: trim(configuredModel) || trim(status.activeModel) || null,
        };
      }
      if (!fallbackToApp) {
        if (status) throw unavailable(status);
        throw failure;
      }
      const fallback = discoveredBase();
      if (!fallback || fallback === sidecar.url) {
        if (status) throw unavailable(status);
        throw failure;
      }
      logger?.warn?.('Voice sidecar is unavailable; falling back to OpenChamber', {
        code: failure?.code ?? null,
        reason: status?.reasonCode ?? null,
      });
      return resolveAppTarget(fallback);
    }
    const origin = discoveredBase();
    if (!origin) {
      throw new VoiceError('OpenChamber address is not known, so local dictation cannot be reached.', 'VOICE_STT_UNAVAILABLE');
    }
    return resolveAppTarget(origin);
  };

  const status = async () => (await resolveTarget()).status;

  const sidecarHealth = async () => {
    const sidecar = resolveSidecar();
    const url = displayUrl(sidecar.url);
    const healthUrl = `${url}/health`;
    const configured = sidecar.configured;
    const source = sidecar.source;
    const startedAt = clock();
    try {
      const response = await fetchImpl(healthUrl, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(healthTimeoutMs),
      });
      const latencyMs = Math.max(0, clock() - startedAt);
      if (!response.ok) {
        return { configured, source, url, healthUrl, up: false, latencyMs, error: `HTTP ${response.status}` };
      }
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      const reported = trim(body?.status);
      return {
        configured,
        source,
        url,
        healthUrl,
        up: reported === 'ok' || reported === '',
        status: reported || null,
        model: trim(body?.model) || null,
        description: trim(body?.description) || null,
        uptimeSeconds: Number.isFinite(Number(body?.uptimeSeconds)) ? Number(body.uptimeSeconds) : null,
        latencyMs,
        error: null,
      };
    } catch (error) {
      return {
        configured,
        source,
        url,
        healthUrl,
        up: false,
        latencyMs: Math.max(0, clock() - startedAt),
        error: redactString(error?.message || 'The sidecar did not answer.'),
      };
    }
  };

  const configInfo = () => {
    const sidecar = resolveSidecar();
    const envUrl = envSidecarBase();
    return {
      url: displayUrl(sidecar.url),
      source: sidecar.source,
      configured: sidecar.configured,
      stored: storedBase ? displayUrl(storedBase) : null,
      envSet: Boolean(envUrl),
      defaultUrl: DEFAULT_SIDECAR_URL,
      fallbackToApp: Boolean(fallbackToApp),
    };
  };

  const statusInfo = async () => {
    const sidecar = await sidecarHealth();
    const sidecarChoice = resolveSidecar();
    let target = null;
    let status = null;
    let model = null;
    let error = null;
    try {
      if (sidecar.configured && sidecar.up === false) {
        if (!fallbackToApp) {
          throw new VoiceError(sidecar.error || 'The voice sidecar is down.', 'VOICE_STT_UNAVAILABLE');
        }
        const fallback = discoveredBase();
        if (!fallback || fallback === sidecarChoice.url) {
          throw new VoiceError(sidecar.error || 'The voice sidecar is down.', 'VOICE_STT_UNAVAILABLE');
        }
        logger?.warn?.('Voice sidecar is down; voice status uses OpenChamber', { code: sidecar.error ?? null });
        const resolved = await resolveAppTarget(fallback);
        target = resolved.target;
        status = resolved.status;
        model = resolved.model;
      } else {
        const resolved = await resolveTarget();
        target = resolved.target;
        status = resolved.status;
        model = resolved.model;
      }
    } catch (failure) {
      error = redactString(failure?.message || 'Voice status is unavailable.');
    }
    return {
      sidecar,
      target: target ?? 'unavailable',
      targetLabel: target === 'sidecar' ? 'GigaAM sidecar'
        : target === 'openchamber' ? 'OpenChamber local' : 'Unavailable',
      model: model ?? null,
      fallback: Boolean(target === 'openchamber' && sidecar.configured),
      status: status ? {
        available: status.available === true,
        provider: status.provider ?? null,
        activeModel: trim(status.activeModel) || null,
        reasonCode: status.reasonCode ?? null,
      } : null,
      error,
      lastTranscript: lastTranscript ? { ...lastTranscript } : null,
    };
  };

  const transcribePcm = (pcm, { origin, localModel = null } = {}) => new Promise((resolve, reject) => {
    if (typeof WebSocketImpl !== 'function') {
      reject(new VoiceError('This OpenChamber runtime cannot reach local dictation.', 'VOICE_STT_UNAVAILABLE'));
      return;
    }
    const url = new URL('/api/dictation/ws', origin);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    const dictationId = `dic_${clock().toString(16)}${Math.random().toString(36).slice(2, 8)}`;
    const options = { provider: 'local', correct: false };
    if (localModel) options.localModel = localModel;

    let socket = null;
    let timer = null;
    let started = false;
    let settled = false;
    const settle = (error, text) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { socket?.close?.(1000, 'done'); } catch { /* already closed */ }
      if (error) reject(error);
      else resolve(text);
    };
    try {
      socket = new WebSocketImpl(url.toString());
    } catch {
      settle(new VoiceError('Could not connect to OpenChamber dictation.', 'VOICE_STT_UNAVAILABLE'));
      return;
    }
    timer = setTimeout(() => {
      settle(new VoiceError('Timed out waiting for the transcription.', 'VOICE_TIMEOUT'));
    }, finalTimeoutMs);
    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify({ type: 'start', dictationId, format: PCM_FORMAT, options }));
      } catch {
        settle(new VoiceError('Could not start OpenChamber dictation.', 'VOICE_STT_UNAVAILABLE'));
      }
    });
    socket.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(String(event?.data));
      } catch {
        return;
      }
      if (!message || (message.dictationId && message.dictationId !== dictationId)) return;
      if (message.type === 'ack') {
        if (message.ackSeq === -1 && !started) {
          started = true;
          try {
            let seq = 0;
            for (let offset = 0; offset < pcm.length; offset += chunkBytes) {
              const chunk = pcm.subarray(offset, Math.min(offset + chunkBytes, pcm.length));
              socket.send(JSON.stringify({
                type: 'chunk',
                dictationId,
                seq,
                audio: chunk.toString('base64'),
              }));
              seq += 1;
            }
            socket.send(JSON.stringify({ type: 'finish', dictationId, finalSeq: seq - 1 }));
          } catch {
            settle(new VoiceError('OpenChamber dictation connection failed.', 'VOICE_STT_UNAVAILABLE'));
          }
        }
        return;
      }
      if (message.type === 'final') {
        settle(null, String(message.text ?? ''));
        return;
      }
      if (message.type === 'error') {
        settle(wireError(message));
      }
    });
    socket.addEventListener('error', () => {
      settle(new VoiceError('OpenChamber dictation connection failed.', 'VOICE_STT_UNAVAILABLE'));
    });
    socket.addEventListener('close', () => {
      settle(new VoiceError('OpenChamber dictation closed before the transcript arrived.', 'VOICE_STT_UNAVAILABLE'));
    });
  });

  const transcribe = async ({ voice } = {}) => {
    if (!telegram || typeof telegram.getFile !== 'function' || typeof telegram.downloadFile !== 'function') {
      throw new VoiceError('Voice notes are not configured.', 'VOICE_UNAVAILABLE');
    }
    const startedAt = clock();
    const target = await resolveTarget();
    if (target.status?.available !== true) throw unavailable(target.status);

    const fileId = trim(voice?.file_id);
    if (!fileId) throw new VoiceError('The voice note has no file.', 'VOICE_BAD_FILE');
    const declaredSize = Number(voice?.file_size);
    if (Number.isFinite(declaredSize) && declaredSize > maxVoiceBytes) {
      throw new VoiceError('That voice note is too large to transcribe.', 'VOICE_TOO_LARGE');
    }

    let file;
    try {
      file = await telegram.getFile(fileId);
    } catch (error) {
      const cause = voiceFailureCause(error);
      logger?.warn?.('Voice note getFile failed', cause);
      throw new VoiceError('Could not read the voice note from Telegram. Try again.', 'VOICE_TELEGRAM_FAILED', { cause });
    }
    const filePath = trim(file?.file_path);
    if (!filePath) throw new VoiceError('Telegram returned no file path for the voice note.', 'VOICE_TELEGRAM_FAILED');

    let audio;
    try {
      audio = await telegram.downloadFile(filePath, { maxBytes: maxVoiceBytes });
    } catch (error) {
      if (error?.code === 'TOO_LARGE') {
        throw new VoiceError('That voice note is too large to transcribe.', 'VOICE_TOO_LARGE');
      }
      const cause = voiceFailureCause(error);
      logger?.warn?.('Voice note download failed', cause);
      throw new VoiceError('Could not download the voice note from Telegram. Try again.', 'VOICE_TELEGRAM_FAILED', { cause });
    }

    const decode = decodeAudio ?? decodeWithFfmpeg;
    const pcm = await decode(audio, {
      bin: ffmpegPath || env.FFMPEG_PATH || 'ffmpeg',
      maxPcmBytes: PCM_BYTES_PER_SECOND * MAX_PCM_SECONDS,
      spawnImpl,
    });
    if (!pcm?.length) throw new VoiceError('The voice note is empty.', 'VOICE_EMPTY_AUDIO');

    const text = await transcribePcm(pcm, {
      origin: target.origin,
      localModel: target.model,
    });
    const clean = String(text ?? '').trim();
    if (!clean) throw new VoiceError('No speech was recognized in that voice note.', 'VOICE_NO_SPEECH');
    const finishedAt = clock();
    const bounded = clean.length > LAST_TRANSCRIPT_CHARS
      ? `${clean.slice(0, LAST_TRANSCRIPT_CHARS - 1)}…`
      : clean;
    lastTranscript = {
      text: bounded,
      chars: clean.length,
      truncated: bounded.length < clean.length,
      at: finishedAt,
      model: target.model,
      target: target.target,
      durationMs: Math.max(0, finishedAt - startedAt),
    };
    logger?.debug?.('Voice note transcribed', { bytes: pcm.length, chars: clean.length, model: target.model });
    return clean;
  };

  return {
    status,
    statusInfo,
    configInfo,
    setSidecarUrl,
    transcribe,
  };
};

module.exports = {
  VoiceError,
  createVoiceTranscriber,
  decodeWithFfmpeg,
  normalizeSidecarUrl,
  voiceFailureCause,
  DEFAULT_MAX_VOICE_BYTES,
  DEFAULT_SIDECAR_URL,
  LAST_TRANSCRIPT_CHARS,
  PCM_FORMAT,
};
