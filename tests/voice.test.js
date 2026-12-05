'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  createVoiceTranscriber,
  decodeWithFfmpeg,
  normalizeSidecarUrl,
} = require('../service/lib/voice');
const { TelegramError } = require('../service/lib/telegram');
const { silentLogger } = require('../service/lib/log');

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghi';

const APP = 'http://127.0.0.1:57123';
const PCM = Buffer.from([1, 0, 2, 0, 3, 0, 4, 0]);
const AVAILABLE = {
  provider: 'local',
  available: true,
  activeModel: 'parakeet-ultra-int8',
  models: [
    { id: 'parakeet-ultra-int8', installed: true, downloading: false, downloadProgress: null },
  ],
};

const SIDECAR = 'http://127.0.0.1:8077';
const GIGAAM = {
  provider: 'local',
  available: true,
  activeModel: 'gigaam-v3-e2e-rnnt',
  models: [
    { id: 'gigaam-v3-e2e-rnnt', installed: true, downloading: false, downloadProgress: null },
  ],
};
const WHISPER = {
  provider: 'local',
  available: true,
  activeModel: 'whisper-large-v3-turbo-int8',
  models: [
    { id: 'whisper-large-v3-turbo-int8', installed: true, downloading: false, downloadProgress: null },
  ],
};

const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json' },
});

const statusFetch = (status) => async (url) => {
  assert.equal(url, `${APP}/api/dictation/status?provider=local`);
  return jsonResponse(status);
};

const makeTelegram = ({ file = { file_path: 'voice/file_1.oga' }, audio = Buffer.from('ogg') } = {}) => {
  const calls = [];
  return {
    calls,
    async getFile(fileId) {
      calls.push(['getFile', fileId]);
      return file;
    },
    async downloadFile(filePath, options) {
      calls.push(['downloadFile', filePath, options]);
      return audio;
    },
  };
};

const makeSocketClass = (mode = 'ok', finalText = 'hello from voice') => {
  const instances = [];
  class FakeWebSocket {
    constructor(url) {
      this.url = url;
      this.listeners = {};
      this.sent = [];
      this.closed = false;
      instances.push(this);
      queueMicrotask(() => this.dispatch('open'));
    }

    addEventListener(type, listener) {
      (this.listeners[type] ??= []).push(listener);
    }

    dispatch(type, event = {}) {
      for (const listener of this.listeners[type] ?? []) listener(event);
    }

    send(data) {
      const message = JSON.parse(data);
      this.sent.push(message);
      if (message.type === 'start') {
        const reply = mode === 'error'
          ? { type: 'error', dictationId: message.dictationId, error: 'nope', reasonCode: 'model_download_in_progress' }
          : { type: 'ack', dictationId: message.dictationId, ackSeq: -1 };
        queueMicrotask(() => this.dispatch('message', { data: JSON.stringify(reply) }));
      }
      if (message.type === 'finish') {
        const final = { type: 'final', dictationId: message.dictationId, text: finalText };
        queueMicrotask(() => this.dispatch('message', { data: JSON.stringify(final) }));
      }
    }

    close() {
      this.closed = true;
    }
  }
  return { FakeWebSocket, instances };
};

const makeTranscriber = ({
  status = AVAILABLE,
  telegram = makeTelegram(),
  sockets = makeSocketClass(),
  decodeAudio = async () => PCM,
  fetchImpl = null,
  appBase = APP,
  env = {},
  localModel = null,
  fallbackToApp = false,
  logger = silentLogger,
} = {}) => {
  const transcriber = createVoiceTranscriber({
    telegram,
    appBase,
    env,
    localModel,
    fallbackToApp,
    fetchImpl: fetchImpl ?? statusFetch(status),
    WebSocketImpl: sockets.FakeWebSocket,
    decodeAudio,
    logger,
    clock: () => 0x1234,
  });
  return { transcriber, telegram, sockets };
};

const makeCapturingLogger = () => {
  const entries = [];
  const record = (level) => (message, meta) => {
    entries.push({ level, message, meta });
  };
  return {
    entries,
    debug: record('debug'),
    info: record('info'),
    warn: record('warn'),
    error: record('error'),
  };
};

test('a voice note is downloaded, decoded and transcribed over the dictation socket', async () => {
  const { transcriber, telegram, sockets } = makeTranscriber();

  const text = await transcriber.transcribe({
    voice: { file_id: 'voice_file_1', file_size: 128 },
  });
  assert.equal(text, 'hello from voice');
  assert.deepEqual(telegram.calls[0], ['getFile', 'voice_file_1']);
  assert.deepEqual(telegram.calls[1], ['downloadFile', 'voice/file_1.oga', { maxBytes: 20 * 1024 * 1024 }]);

  const socket = sockets.instances[0];
  assert.equal(socket.url, 'ws://127.0.0.1:57123/api/dictation/ws');
  const start = socket.sent[0];
  assert.equal(start.type, 'start');
  assert.equal(start.format, 'audio/pcm;rate=16000;bits=16');
  assert.deepEqual(start.options, { provider: 'local', correct: false, localModel: 'parakeet-ultra-int8' });
  const chunk = socket.sent[1];
  assert.equal(chunk.type, 'chunk');
  assert.equal(chunk.seq, 0);
  assert.equal(chunk.audio, PCM.toString('base64'));
  assert.deepEqual(socket.sent[2], { type: 'finish', dictationId: start.dictationId, finalSeq: 0 });
  assert.equal(socket.closed, true);
});

test('a downloading model is a clear fallback and never downloads the voice note', async () => {
  const status = {
    provider: 'local',
    available: false,
    reasonCode: 'model_download_in_progress',
    activeModel: 'parakeet-ultra-int8',
    models: [{ id: 'parakeet-ultra-int8', installed: false, downloading: true, downloadProgress: 12 }],
  };
  const { transcriber, telegram } = makeTranscriber({ status });

  await assert.rejects(
    () => transcriber.transcribe({ voice: { file_id: 'voice_file_1' } }),
    (error) => {
      assert.equal(error.code, 'VOICE_MODEL_DOWNLOADING');
      assert.match(error.message, /still downloading/);
      assert.match(error.message, /12%/);
      return true;
    },
  );
  assert.deepEqual(telegram.calls, []);
});

test('the dictation socket error for a missing model becomes a friendly error', async () => {
  const { transcriber } = makeTranscriber({ sockets: makeSocketClass('error') });

  await assert.rejects(
    () => transcriber.transcribe({ voice: { file_id: 'voice_file_1' } }),
    (error) => {
      assert.equal(error.code, 'VOICE_MODEL_DOWNLOADING');
      assert.match(error.message, /still downloading/);
      return true;
    },
  );
});

test('an unreachable dictation status never crashes the voice path', async () => {
  const { transcriber, telegram } = makeTranscriber({
    fetchImpl: async () => {
      throw new Error('connection refused');
    },
  });

  await assert.rejects(
    () => transcriber.transcribe({ voice: { file_id: 'voice_file_1' } }),
    (error) => {
      assert.equal(error.code, 'VOICE_STT_UNAVAILABLE');
      assert.match(error.message, /did not answer/);
      return true;
    },
  );
  assert.deepEqual(telegram.calls, []);
});

test('a Telegram download failure is reported without the bot token', async () => {
  const telegram = makeTelegram();
  telegram.downloadFile = async () => {
    const error = new Error('download failed');
    error.code = 500;
    throw error;
  };
  const { transcriber } = makeTranscriber({ telegram });

  await assert.rejects(
    () => transcriber.transcribe({ voice: { file_id: 'voice_file_1' } }),
    (error) => {
      assert.equal(error.code, 'VOICE_TELEGRAM_FAILED');
      assert.ok(!error.message.includes('123456:'));
      return true;
    },
  );
});

test('a failed getFile carries the retry hint and logs the safe cause', async () => {
  const telegram = makeTelegram();
  telegram.getFile = async () => {
    throw new TelegramError(`getFile: network error ${TOKEN}`, {
      method: 'getFile',
      code: 500,
      transient: true,
    });
  };
  const logger = makeCapturingLogger();
  const { transcriber } = makeTranscriber({ telegram, logger });

  await assert.rejects(
    () => transcriber.transcribe({ voice: { file_id: 'voice_file_1' } }),
    (error) => {
      assert.equal(error.code, 'VOICE_TELEGRAM_FAILED');
      assert.match(error.message, /Could not read the voice note from Telegram\. Try again\./);
      assert.equal(error.cause.code, 500);
      assert.equal(error.cause.status, 500);
      assert.equal(error.cause.transient, true);
      assert.match(error.cause.description, /redacted-token/);
      return true;
    },
  );
  const entry = logger.entries.find((item) => item.message === 'Voice note getFile failed');
  assert.ok(entry);
  assert.equal(entry.meta.code, 500);
  assert.equal(entry.meta.status, 500);
  assert.equal(entry.meta.transient, true);
  assert.ok(!JSON.stringify(logger.entries).includes(TOKEN));
});

test('a failed download logs code/status/transient and never the token', async () => {
  const telegram = makeTelegram();
  telegram.downloadFile = async () => {
    const error = new Error(`download failed for bot${TOKEN}`);
    error.code = 500;
    error.status = 502;
    error.transient = true;
    throw error;
  };
  const logger = makeCapturingLogger();
  const { transcriber } = makeTranscriber({ telegram, logger });

  await assert.rejects(
    () => transcriber.transcribe({ voice: { file_id: 'voice_file_1' } }),
    (error) => {
      assert.equal(error.code, 'VOICE_TELEGRAM_FAILED');
      assert.equal(error.message, 'Could not download the voice note from Telegram. Try again.');
      assert.equal(error.cause.code, 500);
      assert.equal(error.cause.status, 502);
      assert.equal(error.cause.transient, true);
      return true;
    },
  );
  const entry = logger.entries.find((item) => item.message === 'Voice note download failed');
  assert.ok(entry);
  assert.equal(entry.meta.code, 500);
  assert.equal(entry.meta.status, 502);
  assert.equal(entry.meta.transient, true);
  assert.match(String(entry.meta.description), /redacted-token/);
  assert.ok(!JSON.stringify(logger.entries).includes(TOKEN));
});

test('ffmpeg missing is a clear decode fallback', async () => {
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdin = { on() {}, end() {} };
    queueMicrotask(() => child.emit('error', Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' })));
    return child;
  };

  await assert.rejects(
    () => decodeWithFfmpeg(Buffer.from('ogg'), { spawnImpl }),
    (error) => {
      assert.equal(error.code, 'VOICE_FFMPEG_MISSING');
      assert.match(error.message, /ffmpeg/);
      return true;
    },
  );
});

test('a configured GigaAM sidecar supplies the active model and socket', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    assert.equal(url, `${SIDECAR}/api/dictation/status?provider=local`);
    return jsonResponse(GIGAAM);
  };
  const { transcriber, sockets } = makeTranscriber({ appBase: SIDECAR, fetchImpl });

  const text = await transcriber.transcribe({ voice: { file_id: 'voice_file_1' } });
  assert.equal(text, 'hello from voice');
  assert.deepEqual(calls, [`${SIDECAR}/api/dictation/status?provider=local`]);
  const socket = sockets.instances[0];
  assert.equal(socket.url, 'ws://127.0.0.1:8077/api/dictation/ws');
  assert.deepEqual(socket.sent[0].options, {
    provider: 'local',
    correct: false,
    localModel: 'gigaam-v3-e2e-rnnt',
  });
});

test('the selected local model is read from OpenChamber settings', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === `${APP}/api/config/settings`) {
      return jsonResponse({ sttLocalModel: 'whisper-large-v3-turbo-int8' });
    }
    if (url === `${APP}/api/dictation/status?provider=local&localModel=whisper-large-v3-turbo-int8`) {
      return jsonResponse(WHISPER);
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber, sockets } = makeTranscriber({
    appBase: null,
    env: { OPENCHAMBER_APP_URL: APP },
    fetchImpl,
  });

  const text = await transcriber.transcribe({ voice: { file_id: 'voice_file_1' } });
  assert.equal(text, 'hello from voice');
  assert.deepEqual(calls, [
    `${APP}/api/config/settings`,
    `${APP}/api/dictation/status?provider=local&localModel=whisper-large-v3-turbo-int8`,
  ]);
  assert.equal(sockets.instances[0].url, 'ws://127.0.0.1:57123/api/dictation/ws');
  assert.equal(sockets.instances[0].sent[0].options.localModel, 'whisper-large-v3-turbo-int8');
});

test('an explicit localModel is sent to status and the socket', async () => {
  const fetchImpl = async (url) => {
    assert.equal(url, `${APP}/api/dictation/status?provider=local&localModel=whisper-large-v3-turbo-int8`);
    return jsonResponse(WHISPER);
  };
  const { transcriber, sockets } = makeTranscriber({
    appBase: APP,
    localModel: 'whisper-large-v3-turbo-int8',
    fetchImpl,
  });

  const text = await transcriber.transcribe({ voice: { file_id: 'voice_file_1' } });
  assert.equal(text, 'hello from voice');
  assert.equal(sockets.instances[0].sent[0].options.localModel, 'whisper-large-v3-turbo-int8');
});

test('an unavailable sidecar falls back to the selected OpenChamber model', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.startsWith(SIDECAR)) throw new Error('sidecar is down');
    if (url === `${APP}/api/config/settings`) {
      return jsonResponse({ sttLocalModel: 'parakeet-ultra-int8' });
    }
    if (url === `${APP}/api/dictation/status?provider=local&localModel=parakeet-ultra-int8`) {
      return jsonResponse(AVAILABLE);
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber, sockets } = makeTranscriber({
    appBase: SIDECAR,
    env: { OPENCHAMBER_APP_URL: APP },
    fallbackToApp: true,
    fetchImpl,
  });

  const text = await transcriber.transcribe({ voice: { file_id: 'voice_file_1' } });
  assert.equal(text, 'hello from voice');
  assert.ok(calls.some((url) => url === `${SIDECAR}/api/dictation/status?provider=local`));
  assert.ok(calls.includes(`${APP}/api/config/settings`));
  assert.equal(sockets.instances[0].url, 'ws://127.0.0.1:57123/api/dictation/ws');
  assert.equal(sockets.instances[0].sent[0].options.localModel, 'parakeet-ultra-int8');
});

test('a sidecar with no model falls back to OpenChamber', async () => {
  const fetchImpl = async (url) => {
    if (url.startsWith(SIDECAR)) {
      return jsonResponse({ provider: 'local', available: false, reasonCode: 'models_missing', models: [] });
    }
    if (url === `${APP}/api/config/settings`) {
      return jsonResponse({ sttLocalModel: 'whisper-large-v3-turbo-int8' });
    }
    if (url === `${APP}/api/dictation/status?provider=local&localModel=whisper-large-v3-turbo-int8`) {
      return jsonResponse(WHISPER);
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber, sockets } = makeTranscriber({
    appBase: SIDECAR,
    env: { OPENCHAMBER_APP_URL: APP },
    fallbackToApp: true,
    fetchImpl,
  });

  const text = await transcriber.transcribe({ voice: { file_id: 'voice_file_1' } });
  assert.equal(text, 'hello from voice');
  assert.equal(sockets.instances[0].url, 'ws://127.0.0.1:57123/api/dictation/ws');
  assert.equal(sockets.instances[0].sent[0].options.localModel, 'whisper-large-v3-turbo-int8');
});

test('a failed settings read still uses the default local model', async () => {
  const fetchImpl = async (url) => {
    if (url === `${APP}/api/config/settings`) throw new Error('settings are unavailable');
    if (url === `${APP}/api/dictation/status?provider=local`) return jsonResponse(AVAILABLE);
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber, sockets } = makeTranscriber({
    appBase: null,
    env: { OPENCHAMBER_APP_URL: APP },
    fetchImpl,
  });

  const text = await transcriber.transcribe({ voice: { file_id: 'voice_file_1' } });
  assert.equal(text, 'hello from voice');
  assert.equal(sockets.instances[0].sent[0].options.localModel, 'parakeet-ultra-int8');
});

test('voice status reports sidecar health, target and no transcript', async () => {
  const fetchImpl = async (url) => {
    if (url === `${SIDECAR}/health`) {
      return jsonResponse({
        status: 'ok',
        model: 'gigaam-v3-e2e-rnnt',
        description: 'GigaAM v3 E2E RNN-T',
        uptimeSeconds: 42,
      });
    }
    if (url === `${SIDECAR}/api/dictation/status?provider=local`) return jsonResponse(GIGAAM);
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber } = makeTranscriber({ appBase: SIDECAR, fetchImpl });

  const info = await transcriber.statusInfo();
  assert.equal(info.sidecar.configured, true);
  assert.equal(info.sidecar.up, true);
  assert.equal(info.sidecar.model, 'gigaam-v3-e2e-rnnt');
  assert.equal(info.sidecar.uptimeSeconds, 42);
  assert.equal(info.sidecar.healthUrl, `${SIDECAR}/health`);
  assert.equal(info.target, 'sidecar');
  assert.equal(info.targetLabel, 'GigaAM sidecar');
  assert.equal(info.model, 'gigaam-v3-e2e-rnnt');
  assert.equal(info.fallback, false);
  assert.equal(info.lastTranscript, null);
});

test('voice status falls back when the configured sidecar is down', async () => {
  const fetchImpl = async (url) => {
    if (url.startsWith(SIDECAR)) throw new Error('sidecar is down');
    if (url === `${APP}/api/config/settings`) {
      return jsonResponse({ sttLocalModel: 'whisper-large-v3-turbo-int8' });
    }
    if (url === `${APP}/api/dictation/status?provider=local&localModel=whisper-large-v3-turbo-int8`) {
      return jsonResponse(WHISPER);
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber } = makeTranscriber({
    appBase: SIDECAR,
    env: { OPENCHAMBER_APP_URL: APP },
    fallbackToApp: true,
    fetchImpl,
  });

  const info = await transcriber.statusInfo();
  assert.equal(info.sidecar.configured, true);
  assert.equal(info.sidecar.up, false);
  assert.match(info.sidecar.error, /down/);
  assert.equal(info.target, 'openchamber');
  assert.equal(info.targetLabel, 'OpenChamber local');
  assert.equal(info.fallback, true);
  assert.equal(info.model, 'whisper-large-v3-turbo-int8');
});

test('voice status probes the default sidecar without configuring it', async () => {
  const fetchImpl = async (url) => {
    if (url === 'http://127.0.0.1:8077/health') {
      return jsonResponse({ status: 'ok', model: 'gigaam-v3-e2e-rnnt', uptimeSeconds: 3 });
    }
    if (url === `${APP}/api/config/settings`) {
      return jsonResponse({ sttLocalModel: 'whisper-large-v3-turbo-int8' });
    }
    if (url === `${APP}/api/dictation/status?provider=local&localModel=whisper-large-v3-turbo-int8`) {
      return jsonResponse(WHISPER);
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber } = makeTranscriber({
    appBase: null,
    env: { OPENCHAMBER_APP_URL: APP },
    fetchImpl,
  });

  const info = await transcriber.statusInfo();
  assert.equal(info.sidecar.configured, false);
  assert.equal(info.sidecar.up, true);
  assert.equal(info.sidecar.model, 'gigaam-v3-e2e-rnnt');
  assert.equal(info.target, 'openchamber');
  assert.equal(info.fallback, false);
  assert.equal(info.model, 'whisper-large-v3-turbo-int8');
});

test('voice status returns the last transcript after a note', async () => {
  const fetchImpl = async (url) => {
    if (url === `${SIDECAR}/health`) return jsonResponse({ status: 'ok', model: 'gigaam-v3-e2e-rnnt' });
    if (url === `${SIDECAR}/api/dictation/status?provider=local`) return jsonResponse(GIGAAM);
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber } = makeTranscriber({ appBase: SIDECAR, fetchImpl });

  let info = await transcriber.statusInfo();
  assert.equal(info.lastTranscript, null);
  const text = await transcriber.transcribe({ voice: { file_id: 'voice_file_1' } });
  assert.equal(text, 'hello from voice');

  info = await transcriber.statusInfo();
  assert.equal(info.lastTranscript.text, 'hello from voice');
  assert.equal(info.lastTranscript.chars, 16);
  assert.equal(info.lastTranscript.truncated, false);
  assert.equal(info.lastTranscript.model, 'gigaam-v3-e2e-rnnt');
  assert.equal(info.lastTranscript.target, 'sidecar');
  assert.equal(info.lastTranscript.at, 0x1234);
  assert.equal(info.lastTranscript.durationMs, 0);
});

test('the last transcript is bounded for the panel', async () => {
  const longText = 'ж'.repeat(1500);
  const fetchImpl = async (url) => {
    if (url === `${SIDECAR}/health`) return jsonResponse({ status: 'ok', model: 'gigaam-v3-e2e-rnnt' });
    if (url === `${SIDECAR}/api/dictation/status?provider=local`) return jsonResponse(GIGAAM);
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber } = makeTranscriber({
    appBase: SIDECAR,
    sockets: makeSocketClass('ok', longText),
    fetchImpl,
  });

  await transcriber.transcribe({ voice: { file_id: 'voice_file_1' } });
  const info = await transcriber.statusInfo();
  assert.equal(info.lastTranscript.chars, 1500);
  assert.equal(info.lastTranscript.truncated, true);
  assert.equal(info.lastTranscript.text.length, 1000);
  assert.ok(info.lastTranscript.text.endsWith('…'));
});

test('the sidecar URL setting is normalized and unsafe values are refused', () => {
  assert.equal(normalizeSidecarUrl('  http://127.0.0.1:8077/  '), 'http://127.0.0.1:8077');
  assert.equal(normalizeSidecarUrl('https://voice.local:9000/gigaam/'), 'https://voice.local:9000/gigaam');
  assert.equal(normalizeSidecarUrl('http://127.0.0.1:8077/?token=secret#frag'), 'http://127.0.0.1:8077');
  assert.equal(normalizeSidecarUrl(''), null);
  assert.equal(normalizeSidecarUrl(null), null);
  assert.equal(normalizeSidecarUrl(undefined), null);
  assert.throws(() => normalizeSidecarUrl('127.0.0.1:8077'), /full http/);
  assert.throws(() => normalizeSidecarUrl('ftp://127.0.0.1:8077'), /http/);
  assert.throws(() => normalizeSidecarUrl('http://user:pass@127.0.0.1:8077'), /username or password/);
  assert.throws(() => normalizeSidecarUrl(42), /string or null/);
});

test('a sidecar URL saved in the panel wins over VOICE_STT_URL', async () => {
  const envSidecar = 'http://127.0.0.1:9999';
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url === `${SIDECAR}/health`) return jsonResponse({ status: 'ok', model: 'gigaam-v3-e2e-rnnt' });
    if (url === `${SIDECAR}/api/dictation/status?provider=local`) return jsonResponse(GIGAAM);
    if (url.startsWith(envSidecar)) throw new Error('the env sidecar must not be used');
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber, sockets } = makeTranscriber({
    appBase: null,
    env: { VOICE_STT_URL: envSidecar, OPENCHAMBER_APP_URL: APP },
    fetchImpl,
  });

  transcriber.setSidecarUrl('http://127.0.0.1:8077/');
  const config = transcriber.configInfo();
  assert.equal(config.source, 'setting');
  assert.equal(config.configured, true);
  assert.equal(config.url, SIDECAR);
  assert.equal(config.stored, SIDECAR);
  assert.equal(config.envSet, true);

  const text = await transcriber.transcribe({ voice: { file_id: 'voice_file_1' } });
  assert.equal(text, 'hello from voice');
  assert.equal(sockets.instances[0].url, 'ws://127.0.0.1:8077/api/dictation/ws');
  assert.ok(calls.every((url) => !url.startsWith(envSidecar)));

  const info = await transcriber.statusInfo();
  assert.equal(info.sidecar.source, 'setting');
  assert.equal(info.sidecar.configured, true);
  assert.equal(info.target, 'sidecar');
  assert.equal(info.model, 'gigaam-v3-e2e-rnnt');
});

test('clearing the saved sidecar URL returns to VOICE_STT_URL', async () => {
  const envSidecar = 'http://127.0.0.1:9999';
  const fetchImpl = async (url) => {
    if (url === `${envSidecar}/health`) return jsonResponse({ status: 'ok', model: 'gigaam-v3-e2e-rnnt' });
    if (url === `${envSidecar}/api/dictation/status?provider=local`) return jsonResponse(GIGAAM);
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber } = makeTranscriber({
    appBase: null,
    env: { VOICE_STT_URL: envSidecar, OPENCHAMBER_APP_URL: APP },
    fetchImpl,
  });

  transcriber.setSidecarUrl(SIDECAR);
  assert.equal(transcriber.configInfo().source, 'setting');
  transcriber.setSidecarUrl(null);
  const config = transcriber.configInfo();
  assert.equal(config.source, 'env');
  assert.equal(config.url, envSidecar);
  assert.equal(config.stored, null);

  const info = await transcriber.statusInfo();
  assert.equal(info.sidecar.source, 'env');
  assert.equal(info.sidecar.url, envSidecar);
  assert.equal(info.target, 'sidecar');
});

test('without a saved or env sidecar the default URL is probed but not configured', async () => {
  const fetchImpl = async (url) => {
    if (url === 'http://127.0.0.1:8077/health') {
      return jsonResponse({ status: 'ok', model: 'gigaam-v3-e2e-rnnt' });
    }
    if (url === `${APP}/api/config/settings`) return jsonResponse({ sttLocalModel: 'whisper-large-v3-turbo-int8' });
    if (url === `${APP}/api/dictation/status?provider=local&localModel=whisper-large-v3-turbo-int8`) {
      return jsonResponse(WHISPER);
    }
    throw new Error(`unexpected URL: ${url}`);
  };
  const { transcriber } = makeTranscriber({
    appBase: null,
    env: { OPENCHAMBER_APP_URL: APP },
    fetchImpl,
  });

  const config = transcriber.configInfo();
  assert.equal(config.source, 'default');
  assert.equal(config.configured, false);
  assert.equal(config.url, 'http://127.0.0.1:8077');
  assert.equal(config.envSet, false);
  assert.equal(config.stored, null);

  const info = await transcriber.statusInfo();
  assert.equal(info.sidecar.source, 'default');
  assert.equal(info.sidecar.configured, false);
  assert.equal(info.sidecar.up, true);
  assert.equal(info.target, 'openchamber');
});
