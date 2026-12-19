import WebSocket from 'ws';
import { loadConfig } from '../src/server/config.js';
import { createApp } from '../src/server/app.js';
import { makeRoomId, randomHex } from '../www/js/protocol.js';
import { createRoomAuthKey } from '../www/js/crypto.js';

export const silentLogger = { log() {}, error() {} };

export async function startTestApp({ env = {}, configure } = {}) {
  const cfg = loadConfig({
    XRELAY_DB_PATH: ':memory:',
    XRELAY_PUBLIC_CHANNEL: 'on',
    XRELAY_ROOM_CONFIG: 'test/tmp/nonexistent-room-config.json',
    ...env,
  }, []);
  cfg.watchConfig = false;
  configure?.(cfg);
  const app = await createApp(cfg, { logger: silentLogger });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const port = app.server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    app,
    cfg,
    port,
    baseUrl,
    wsUrl: `ws://127.0.0.1:${port}/ws`,
    close: () => app.close(),
  };
}

export async function api(baseUrl, path, { method = 'GET', body, headers = {}, rawBody } = {}) {
  const finalHeaders = { ...headers };
  let payload;
  if (rawBody !== undefined) {
    payload = rawBody;
  } else if (body !== undefined) {
    payload = JSON.stringify(body);
    if (!Object.keys(finalHeaders).some(k => k.toLowerCase() === 'content-type')) {
      finalHeaders['Content-Type'] = 'application/json';
    }
  }
  const res = await fetch(baseUrl + path, { method, headers: finalHeaders, body: payload });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, headers: res.headers, text, json };
}

export async function createRoom(baseUrl, {
  name = 'Test Room',
  password = '',
  deletionPassword = 'delete-pass',
  visibleInLobby = true,
  roomId,
  headers = {},
} = {}) {
  const id = roomId || makeRoomId(name);
  const verifier = password ? await createRoomAuthKey(password, id) : '';
  const res = await api(baseUrl, '/api/rooms', {
    method: 'POST',
    headers,
    body: {
      roomId: id,
      name,
      passwordVerifier: verifier,
      cryptoVersion: password ? 2 : 0,
      kdfIterations: password ? 600000 : 0,
      deletionPassword,
      visibleInLobby,
    },
  });
  return { res, roomId: id, room: res.json?.room };
}

export class TestWs {
  constructor(url, { headers = {}, origin = null } = {}) {
    this.url = url;
    this.headers = { ...headers };
    if (origin !== null) this.headers.Origin = origin;
    this.ws = null;
    this.messages = [];
    this.waiters = [];
    this.closed = null;
    this.closeInfo = null;
  }

  static connect(url, options = {}) {
    const client = new TestWs(url, options);
    return client.open();
  }

  open() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.url, { headers: this.headers });
      this.ws = ws;
      this.closed = new Promise(res => {
        ws.on('close', (code, reason) => {
          this.closeInfo = { code, reason: reason?.toString?.() || '' };
          res(this.closeInfo);
          for (const waiter of this.waiters.splice(0)) waiter.reject(new Error(`socket closed (${code})`));
        });
      });
      const onOpen = () => {
        ws.off('error', onError);
        resolve(this);
      };
      const onError = err => {
        ws.off('open', onOpen);
        reject(err);
      };
      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.on('message', data => {
        let parsed;
        try { parsed = JSON.parse(data.toString()); } catch (_) { return; }
        const msg = { type: parsed.type, data: parsed.data };
        this.messages.push(msg);
        for (let i = 0; i < this.waiters.length; i++) {
          const waiter = this.waiters[i];
          if (waiter.match(msg)) {
            this.waiters.splice(i, 1);
            clearTimeout(waiter.timer);
            const idx = this.messages.indexOf(msg);
            if (idx !== -1) this.messages.splice(idx, 1);
            waiter.resolve(msg);
            i--;
          }
        }
      });
    });
  }

  sendRaw(data) {
    this.ws.send(data);
  }

  send(type, data) {
    this.ws.send(JSON.stringify({ type, data }));
  }

  waitFor(type, predicate = () => true, timeoutMs = 3000) {
    const match = msg => msg.type === type && predicate(msg);
    const existing = this.messages.find(match);
    if (existing) {
      this.messages.splice(this.messages.indexOf(existing), 1);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`timeout waiting for ${type}`));
      }, timeoutMs);
      const waiter = { match, resolve, reject, timer };
      this.waiters.push(waiter);
    });
  }

  drain(type) {
    if (!type) { this.messages.length = 0; return; }
    this.messages = this.messages.filter(m => m.type !== type);
  }

  async close() {
    if (!this.ws) return;
    try { this.ws.close(); } catch (_) {}
    await Promise.race([this.closed, new Promise(r => setTimeout(r, 500))]);
  }
}

export function uniqueClientId() {
  return randomHex(16);
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
