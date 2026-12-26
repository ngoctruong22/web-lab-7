import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const OPEN = 1;
const TTS_DEBUG = true;
const ttsLog = (...a) => { if (TTS_DEBUG) console.log('[TTS]', ...a); };
const MAX_BUFFERED_BYTES = 4_000_000;

export class VoiceHub {
  constructor({
    verifier,
    piperDir = fileURLToPath(new URL('../../../data/piper/', import.meta.url)),
    path = '/ws/voice',
    authTimeoutMs = 5_000,
    revalidateMs = 60_000,
    pingMs = 25_000,
    maxConnections = 50,
  }) {
    this.verifier = verifier;
    this.piperDir = resolve(piperDir);
    this.piperExe = resolve(
      this.piperDir,
      process.platform === 'win32' ? 'piper.exe' : 'piper',
    );

    this.ruModel = resolve(this.piperDir, 'ru_RU-irina-medium.onnx');
    this.enModel = resolve(this.piperDir, 'en_US-lessac-medium.onnx');

    this.modelsDir = resolve(this.piperDir, 'models');

    this.path = path;
    this.authTimeoutMs = authTimeoutMs;
    this.revalidateMs = revalidateMs;
    this.pingMs = pingMs;
    this.maxConnections = maxConnections;

    this.sockets = new Set();
    this.timers = new Set();

    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 64 * 1024,
      perMessageDeflate: false,
    });
  }

  #modelExists(model) {
    return existsSync(model);
  }

  #pickModel(text) {
    const ru = /[а-яА-ЯёЁ]/.test(text);

    const candidates = ru
      ? [
          this.ruModel,
          resolve(this.modelsDir, 'ru_RU-irina-medium.onnx'),
          this.enModel,
        ]
      : [
          this.enModel,
          resolve(this.modelsDir, 'en_US-lessac-medium.onnx'),
          this.ruModel,
        ];

    return candidates.find((model) => this.#modelExists(model)) ?? null;
  }

  isAvailable() {
    return (
      existsSync(this.piperExe) &&
      Boolean(this.#pickModel('Привет'))
    );
  }

  attach(server) {
    server.on('upgrade', (request, socket, head) => {
      let pathname;

      try {
        pathname = new URL(
          request.url ?? '/',
          'http://localhost',
        ).pathname;
      } catch {
        socket.destroy();
        return;
      }

      if (pathname !== this.path) return;
      request.upgradeHandled = true;

      if (this.sockets.size >= this.maxConnections) {
        socket.write(
          'HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n',
        );
        socket.destroy();
        return;
      }

      this.wss.handleUpgrade(
        request,
        socket,
        head,
        (ws) => this.#onConnection(ws),
      );
    });
  }

  #onConnection(ws) {
    const state = {
      ws,
      token: null,
      identity: null,
      alive: true,
      busy: Promise.resolve(),
      runId: 0,
      queue: [],
      processing: false,
      activeProc: null,
    };

    this.sockets.add(state);

    const authTimer = setTimeout(() => {
      if (!state.identity) {
        this.#close(state, 4401, 'Authentication timeout');
      }
    }, this.authTimeoutMs);

    const revalidate = setInterval(async () => {
      if (!state.token) return;

      try {
        await this.verifier.verify(state.token, { fresh: true });
      } catch (error) {
        if (error.statusCode === 503) return;

        this.#sendJson(state, {
          type: 'error',
          code: 'unauthorized',
          message: 'Access token is no longer valid',
        });

        this.#close(state, 4401, 'Unauthorized');
      }
    }, this.revalidateMs);

    const ping = setInterval(() => {
      if (!state.alive) {
        ws.terminate();
        return;
      }

      state.alive = false;
      ws.ping();
    }, this.pingMs);

    for (const timer of [authTimer, revalidate, ping]) {
      timer.unref?.();
      this.timers.add(timer);
    }

    ws.on('pong', () => {
      state.alive = true;
    });

    ws.on('message', (data) => {
      state.busy = state.busy
        .then(() => this.#onMessage(state, data))
        .catch(() => undefined);
    });

    ws.on('close', () => {
      this.#cancelSpeech(state);
      this.sockets.delete(state);

      for (const timer of [authTimer, revalidate, ping]) {
        clearTimeout(timer);
        clearInterval(timer);
        this.timers.delete(timer);
      }
    });

    ws.on('error', () => {
      this.#cancelSpeech(state);
      ws.terminate();
    });
  }

  async #onMessage(state, data) {
    let message;

    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      this.#sendJson(state, {
        type: 'error',
        code: 'bad_message',
        message: 'Messages must be JSON',
      });
      return;
    }

    if (
      typeof message !== 'object' ||
      message === null ||
      typeof message.type !== 'string'
    ) {
      return;
    }

    if (message.type === 'auth') {
      try {
        const token =
          typeof message.token === 'string'
            ? message.token
            : '';

        const identity = await this.verifier.verify(token, {
          fresh: true,
        });

        if (
          state.identity &&
          state.identity.username !== identity.username
        ) {
          this.#close(state, 4403, 'Identity changed');
          return;
        }

        const first = !state.identity;

        state.token = token;
        state.identity = identity;

        if (first) {
          this.#sendJson(state, {
            type: 'ready',
            identity,
            available: this.isAvailable(),
            sampleRate: 22050,
          });
        }
      } catch (error) {
        this.#sendJson(state, {
          type: 'error',
          code: 'unauthorized',
          message: error.message,
        });

        this.#close(state, 4401, 'Unauthorized');
      }

      return;
    }

    if (!state.identity) {
      this.#sendJson(state, {
        type: 'error',
        code: 'unauthorized',
        message: 'Authentication required',
      });

      this.#close(state, 4401, 'Unauthorized');
      return;
    }

    switch (message.type) {
      case 'ping':
        this.#sendJson(state, { type: 'pong' });
        break;

      case 'cancel':
        this.#cancelSpeech(state);
        this.#sendJson(state, { type: 'cancelled' });
        break;

      case 'speak': {
        const text =
          typeof message.text === 'string'
            ? message.text.trim()
            : '';

        if (!text || text.length > 5_000) return;

        const id = Number.isFinite(message.id)
          ? message.id
          : 0;

        const rate = Number.isFinite(message.rate)
          ? Math.min(3, Math.max(0.25, message.rate))
          : 1;

        if (message.reset) {
          this.#cancelSpeech(state);
        }

        ttsLog('CP6 speak', id, message.lang, text);
        state.queue.push({
          id,
          text,
          rate,
          runId: state.runId,
          lang: message.lang,
        });

        void this.#drainQueue(state);
        break;
      }

      default:
        this.#sendJson(state, {
          type: 'error',
          code: 'unknown_type',
          message: 'Unknown message type',
        });
    }
  }

  #cancelSpeech(state) {
    ttsLog('CP8 cancel', state.runId);
    state.runId++;
    state.queue.length = 0;

    const proc = state.activeProc;
    state.activeProc = null;

    if (proc) {
      try {
        proc.kill();
      } catch {
      }
    }
  }

  async #drainQueue(state) {
    if (state.processing) return;

    state.processing = true;

    try {
      while (
        state.queue.length > 0 &&
        state.ws.readyState === OPEN
      ) {
        const item = state.queue.shift();

        if (!item || item.runId !== state.runId) continue;

        await this.#synthesizeChunk(state, item);
      }
    } finally {
      state.processing = false;

      if (
        state.queue.length > 0 &&
        state.ws.readyState === OPEN
      ) {
        void this.#drainQueue(state);
      }
    }
  }

  #synthesizeChunk(state, item) {
    return new Promise((resolveDone) => {
      const modelPath = this.#pickModel(item.lang === 'ru' ? '\u0430' : item.lang === 'en' ? 'a' : item.text);
      ttsLog('CP7 model', item.id, modelPath?.split(/[\\/]/).pop());

      if (!modelPath || !existsSync(this.piperExe)) {
        this.#sendJson(state, {
          type: 'tts.unavailable',
          id: item.id,
        });

        resolveDone();
        return;
      }

      const args = [
        '--model',
        modelPath,
        '--length_scale',
        (1 / item.rate).toFixed(3),
        '--output-raw',
        '--noise_scale', '0.333',
        '--noise_w', '0.333',
      ];

      let settled = false;
      let failed = false;

      const finish = () => {
        if (settled) return;
        settled = true;

        if (state.activeProc === proc) {
          state.activeProc = null;
        }

        if (
          item.runId === state.runId &&
          state.ws.readyState === OPEN
        ) {
          if (failed) {
            this.#sendJson(state, {
              type: 'tts.unavailable',
              id: item.id,
            });
          }

          this.#sendJson(state, {
            type: 'audio.end',
            id: item.id,
          });
        }

        resolveDone();
      };

      this.#sendJson(state, {
        type: 'audio.start',
        id: item.id,
        text: item.text,
        sampleRate: 22050,
      });

      let proc;

      try {
        proc = spawn(this.piperExe, args, {
          cwd: dirname(this.piperExe),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'ignore'],
        });
      } catch {
        failed = true;
        finish();
        return;
      }

      state.activeProc = proc;

      proc.stdout.on('data', (chunk) => {
        if (
          item.runId !== state.runId ||
          state.ws.readyState !== OPEN
        ) {
          return;
        }

        if (state.ws.bufferedAmount > MAX_BUFFERED_BYTES) {
          failed = true;

          try {
            proc.kill();
          } catch {
          }

          return;
        }

        state.ws.send(chunk, {
          binary: true,
        });
      });

      proc.on('error', () => {
        failed = true;
        finish();
      });

      proc.on('close', (code) => {
        if (code !== 0) failed = true;
        finish();
      });

      try {
        proc.stdin.end(`${item.text}\n`);
      } catch {
        failed = true;

        try {
          proc.kill();
        } catch {
        }
      }
    });
  }

  #sendJson(state, payload) {
    if (
      state.ws.readyState !== OPEN ||
      state.ws.bufferedAmount > MAX_BUFFERED_BYTES
    ) {
      return;
    }

    state.ws.send(JSON.stringify(payload));
  }

  #close(state, code, reason) {
    if (state.ws.readyState === OPEN) {
      state.ws.close(code, reason);
    }
  }

  async close() {
    for (const timer of this.timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }

    for (const state of this.sockets) {
      this.#cancelSpeech(state);
      state.ws.terminate();
    }

    this.sockets.clear();

    await new Promise((resolveClose) => {
      this.wss.close(resolveClose);
    });
  }
}
