import { S, R, LIMITS, ROUTES } from './protocol.js';
import { createAuthProof, decryptText, deriveKeys } from './crypto.js';

export class RoomClient {
  constructor(options) {
    this.options = options || {};
    this.roomId = this.options.roomId ?? null;
    this.ws = null;
    this.ready = false;
    this.closedByUser = false;
    this.terminal = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.pendingChallenge = null;
    this.pendingPassword = null;
    this.authKeyHex = null;
    this.encKey = null;
    this.keyInfo = null;
    this.resumeToken = null;
    this.uid = null;
    this.meta = null;
    this.iceServers = [];
    this.status = 'disconnected';
  }

  _emit(name, ...args) {
    const fn = this.options[name];
    if (typeof fn === 'function') return fn(...args);
    return undefined;
  }

  _setStatus(status) {
    this.status = status;
    this._emit('onStatus', status);
  }

  _sendRaw(type, data) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify({ type, data }));
      return true;
    } catch (_) {
      return false;
    }
  }

  send(type, data) {
    if (!this.ready) return false;
    return this._sendRaw(type, data);
  }

  connect() {
    if (this.closedByUser || this.terminal) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    if (!this.ready) this._setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws;
    try {
      ws = new WebSocket(`${proto}://${location.host}${ROUTES.WS}`);
    } catch (err) {
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      if (ws !== this.ws) return;
      const hello = { roomId: this.roomId };
      if (this.resumeToken) hello.resumeToken = this.resumeToken;
      this._sendRaw(R.HELLO, hello);
    };

    ws.onmessage = event => {
      if (ws !== this.ws) return;
      let msg;
      try { msg = JSON.parse(event.data); } catch (_) { return; }
      if (!msg || typeof msg.type !== 'string') return;
      this._handleMessage(msg).catch(err => {
        this._emit('onError', { code: 'CLIENT_ERROR', message: err?.message || 'Unexpected client error' });
      });
    };

    ws.onerror = () => {
      // onclose handles reconnection
    };

    ws.onclose = event => {
      if (ws !== this.ws) return;
      this.ws = null;
      if (this.closedByUser || this.terminal) return;
      if (event.code === 4000) {
        this.terminal = true;
        this.ready = false;
        this._setStatus('disconnected');
        this._emit('onTerminalError', { code: 'session_replaced', message: 'Session resumed in another tab' });
        return;
      }
      this.ready = false;
      this.pendingChallenge = null;
      this.pendingPassword = null;
      this._setStatus('reconnecting');
      this._scheduleReconnect();
    };
  }

  _scheduleReconnect() {
    if (this.closedByUser || this.terminal) return;
    clearTimeout(this.reconnectTimer);
    const base = Math.min(30000, 1000 * Math.pow(2, this.reconnectAttempt));
    const delay = base + Math.floor(Math.random() * 300);
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  retryNow() {
    if (this.closedByUser || this.terminal) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.ws) {
      try { this.ws.close(); } catch (_) {}
      this.ws = null;
    }
    this.connect();
  }

  async authenticate(password) {
    if (typeof password !== 'string' || password.length === 0) throw new Error('Password is required');
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) throw new Error('Not connected');
    if (!this.pendingChallenge) {
      this.pendingPassword = password;
      if (!this._sendRaw(R.HELLO, { roomId: this.roomId })) {
        this.pendingPassword = null;
        throw new Error('Not connected');
      }
      return;
    }
    await this._deriveAndProve(password, this.pendingChallenge);
  }

  async _deriveAndProve(password, challenge) {
    const effectiveRoomId = challenge.roomId;
    const keys = await deriveKeys(password, effectiveRoomId, {
      cryptoVersion: challenge.cryptoVersion,
      kdfIterations: challenge.kdfIterations,
    });
    this.authKeyHex = keys.authKeyHex;
    this.encKey = keys.encKey;
    this.keyInfo = { roomId: effectiveRoomId, cryptoVersion: challenge.cryptoVersion };
    const proof = await createAuthProof(keys.authKeyHex, challenge.nonce, effectiveRoomId);
    this.pendingChallenge = null;
    this.pendingPassword = null;
    if (!this._sendRaw(R.AUTH, { proof })) throw new Error('Not connected');
  }

  async _decryptText(text) {
    if (this.meta && this.meta.cryptoVersion === 0) return typeof text === 'string' ? text : null;
    if (!this.encKey || !this.meta) return null;
    return decryptText(this.encKey, this.keyInfo?.roomId || this.meta.roomId, this.meta.cryptoVersion, text);
  }

  async _handleMessage(msg) {
    const { type, data } = msg;
    if (type === S.AUTH_CHALLENGE) {
      if (!data || typeof data !== 'object') return;
      this.pendingChallenge = data;
      this.iceServers = Array.isArray(data.iceServers) ? data.iceServers : [];
      if (this.pendingPassword !== null) {
        const pw = this.pendingPassword;
        this.pendingPassword = null;
        try {
          await this._deriveAndProve(pw, data);
        } catch (err) {
          this._emit('onAuthError', { code: err.code || 'AUTH_ERROR', message: err.message });
        }
        return;
      }
      if (this.authKeyHex && this.encKey && this.keyInfo &&
          this.keyInfo.roomId === data.roomId && this.keyInfo.cryptoVersion === data.cryptoVersion) {
        try {
          const proof = await createAuthProof(this.authKeyHex, data.nonce, data.roomId);
          this.pendingChallenge = null;
          this._sendRaw(R.AUTH, { proof });
          return;
        } catch (_) {
          // fall through to prompt
        }
      }
      this._setStatus('auth');
      this._emit('onChallenge', data);
      return;
    }

    if (type === S.AUTH_ERROR) {
      const code = data?.code || 'AUTH_ERROR';
      if (code === 'bad_password') {
        this.pendingChallenge = null;
        this.pendingPassword = null;
        this.authKeyHex = null;
        this.encKey = null;
        this.keyInfo = null;
        this._emit('onAuthError', { code, attemptsLeft: data.attemptsLeft, message: data.message });
        return;
      }
      this.terminal = true;
      this.ready = false;
      this._setStatus('disconnected');
      this._emit('onTerminalError', { code, message: data?.message || code });
      try { this.ws?.close(); } catch (_) {}
      return;
    }

    if (type === S.REG) {
      if (!data || typeof data !== 'object') return;
      this.uid = data.id;
      this.meta = {
        id: data.id,
        roomId: data.roomId,
        roomName: data.roomName || '',
        isPublic: !!data.isPublic,
        cryptoVersion: Number(data.cryptoVersion) || 0,
        kdfIterations: Number(data.kdfIterations) || 0,
        historyLimit: Number(data.historyLimit) || LIMITS.MAX_HISTORY,
      };
      this.resumeToken = data.resumeToken || null;
      this.iceServers = Array.isArray(data.iceServers) ? data.iceServers : [];
      this.ready = true;
      this.reconnectAttempt = 0;
      this.pendingChallenge = null;
      this.pendingPassword = null;
      this._setStatus('connected');
      const nickname = this.options.getNickname?.();
      if (nickname) this.send(R.NICKNAME, { nickname });
      const device = this.options.getDevice?.();
      if (device) this.send(R.DEVICE, { device });
      this._emit('onReady', { ...this.meta, iceServers: this.iceServers });
      return;
    }

    if (!this.ready) return;

    if (type === S.ROOM_INFO) {
      this._emit('onUsers', Array.isArray(data?.users) ? data.users : []);
      return;
    }
    if (type === S.JOINED) {
      this._emit('onJoined', data);
      return;
    }
    if (type === S.CHAT_HISTORY) {
      const list = Array.isArray(data?.messages) ? data.messages : [];
      const out = [];
      for (const m of list) {
        out.push({ ...m, text: await this._decryptText(m.text) });
      }
      this._emit('onHistory', out);
      return;
    }
    if (type === S.CHAT_MSG) {
      const text = await this._decryptText(data?.text);
      this._emit('onMessage', { ...data, text });
      return;
    }
    if (type === S.CHAT_MSG_ACK) {
      this._emit('onAck', data);
      return;
    }
    if (type === S.CHAT_EDIT) {
      const text = await this._decryptText(data?.text);
      this._emit('onEdit', { ...data, text });
      return;
    }
    if (type === S.CHAT_DELETE) {
      this._emit('onDelete', data);
      return;
    }
    if (type === S.CHAT_RESTORE) {
      const message = data?.message ? { ...data.message, text: await this._decryptText(data.message.text) } : null;
      this._emit('onRestore', { message });
      return;
    }
    if (type === S.CHAT_CLEAR) {
      this._emit('onClear', data);
      return;
    }
    if (type === S.NICKNAME) {
      this._emit('onUserUpdate', { type: 'nickname', id: data?.id, value: data?.nickname || '' });
      return;
    }
    if (type === S.DEVICE) {
      this._emit('onUserUpdate', { type: 'device', id: data?.id, value: data?.device || '' });
      return;
    }
    if (type === S.TYPING) {
      this._emit('onTyping', { id: data?.id, typing: !!data?.typing });
      return;
    }
    if (type === S.CANDIDATE) {
      this._emit('onSignal', { fromId: data?.fromId, kind: 'candidate', payload: data?.candidate });
      return;
    }
    if (type === S.CONNECTION) {
      this._emit('onSignal', { fromId: data?.fromId, kind: 'offer', payload: data?.offer });
      return;
    }
    if (type === S.CONNECTED) {
      this._emit('onSignal', { fromId: data?.fromId, kind: 'answer', payload: data?.answer });
      return;
    }
    if (type === S.ERROR) {
      this._emit('onError', data || {});
    }
  }

  destroy() {
    this.closedByUser = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.ready = false;
    this.pendingChallenge = null;
    this.pendingPassword = null;
    this.encKey = null;
    this.authKeyHex = null;
    this.keyInfo = null;
    if (this.ws) {
      try { this.ws.close(1000, 'leaving room'); } catch (_) {}
      this.ws = null;
    }
  }
}
