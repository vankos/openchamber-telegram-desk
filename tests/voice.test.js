'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const {
  createVoiceTranscriber,
  decodeWithFfmpeg,
} = require('../service/lib/voice');
const { silentLogger } = require('../service/lib/log');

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

const statusFetch = (status) => async (url) => {
  assert.equal(url, `${APP}/api/dictation/status?provider=local`);
  return new Response(JSON.stringify(status), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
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

const makeSocketClass = (mode = 'ok') => {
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
        const final = { type: 'final', dictationId: message.dictationId, text: 'hello from voice' };
        queueMicrotask(() => this.dispatch('message', { data: JSON.stringify(final) }));
      }
    }

    close() {
      this.closed = true;
    }
  }
  return { FakeWebSocket, instances };
};

const makeTranscriber = ({ status = AVAILABLE, telegram = makeTelegram(), sockets = makeSocketClass(), decodeAudio = async () => PCM, fetchImpl = null } = {}) => {
  const transcriber = createVoiceTranscriber({
    telegram,
    appBase: APP,
    fetchImpl: fetchImpl ?? statusFetch(status),
    WebSocketImpl: sockets.FakeWebSocket,
    decodeAudio,
    logger: silentLogger,
    clock: () => 0x1234,
  });
  return { transcriber, telegram, sockets };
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
