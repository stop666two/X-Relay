import { WebSocketServer } from 'ws';
import { S, R, LIMITS, CRYPTO, INTERNAL_ROOM_ID, ROUTES, validateRoomId } from '../../www/js/protocol.js';
import { createLimiter } from './rate-limit.js';
import {
  resolveClient,
  canAccessPublicChannel,
  sameOriginCheck,
  sanitizeDisplayName,
  sanitizeDevice,
} from './net.js';
import { randomToken, verifyAuthProof } from './auth.js';

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function mergeIceServers(base, extra) {
  const out = [];
  const seen = new Set();
  for (const list of [base || [], extra || []]) {
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
      const key = urls.map(u => String(u)).join('|');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(structuredClone(entry));
    }
  }
  return out;
}

function isValidEncryptedEnvelope(text) {
  if (typeof text !== 'string') return false;
  if (Buffer.byteLength(text, 'utf8') > LIMITS.MAX_ENCRYPTED_BYTES) return false;
  let parsed;
  try { parsed = JSON.parse(text); } catch (_) { return false; }
  if (!isPlainObject(parsed)) return false;
  if (parsed.v !== 1 && parsed.v !== 2) return false;
  if (typeof parsed.iv !== 'string' || typeof parsed.ct !== 'string') return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(parsed.iv) || !/^[A-Za-z0-9+/]+={0,2}$/.test(parsed.ct)) return false;
  if (parsed.iv.length !== 16 || parsed.ct.length < 24 || parsed.ct.length % 4 !== 0) return false;
  return true;
}

function validPublicText(text) {
  return typeof text === 'string' && text.trim().length > 0 && [...text].length <= LIMITS.MAX_TEXT_CHARS;
}

function rejectUpgrade(socket, status, reason) {
  const line = status === 403 ? 'Forbidden' : status === 429 ? 'Too Many Requests' : status === 404 ? 'Not Found' : 'Bad Request';
  try {
    socket.write(`HTTP/1.1 ${status} ${line}\r\nConnection: close\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(reason)}\r\n\r\n${reason}`);
  } catch (_) {}
  socket.destroy();
}

export function attachWebSocket(server, ctx) {
  const { config, repo, auth, rooms, logger = console } = ctx;
  const wss = new WebSocketServer({ noServer: true, maxPayload: config.limits.wsMessageBytes });
  const connectLimiter = createLimiter(config.limits.api.wsConnect);
  const ipConnections = new Map();
  const cleanupTimers = new Set();
  const connections = new Set();
  let closed = false;

  const heartbeat = setInterval(() => {
    for (const socket of wss.clients) {
      if (socket.isAlive === false) {
        try { socket.terminate(); } catch (_) {}
        continue;
      }
      socket.isAlive = false;
      try { socket.ping(); } catch (_) { try { socket.terminate(); } catch (_) {} }
    }
  }, 30000);
  heartbeat.unref?.();

  function onUpgrade(req, socket, head) {
    if (closed) {
      rejectUpgrade(socket, 503, 'Server is shutting down');
      return;
    }
    const pathname = String(req.url || '/').split('?')[0];
    if (pathname !== ROUTES.WS) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    if ((req.method || 'GET') !== 'GET') {
      rejectUpgrade(socket, 405, 'Method Not Allowed');
      return;
    }
    if (!sameOriginCheck(req, { requireOrigin: true })) {
      rejectUpgrade(socket, 403, 'Forbidden origin');
      return;
    }
    const client = resolveClient(req, config);
    if (!connectLimiter.take(client.ip)) {
      rejectUpgrade(socket, 429, 'Too many connection attempts');
      return;
    }
    const perIp = ipConnections.get(client.ip) || 0;
    if (wss.clients.size >= config.limits.maxWsTotal || perIp >= config.limits.maxWsPerIp) {
      rejectUpgrade(socket, 429, 'Connection limit reached');
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      wss.emit('connection', ws, req, client);
    });
  }
  server.on('upgrade', onUpgrade);

  wss.on('connection', (socket, _req, client) => {
    if (closed) {
      try { socket.close(1001, 'Server is shutting down'); } catch (_) {}
      return;
    }
    ipConnections.set(client.ip, (ipConnections.get(client.ip) || 0) + 1);
    connections.add(socket);
    socket.isAlive = true;
    socket.on('pong', () => { socket.isAlive = true; });

    const wsCfg = config.limits.ws;
    const state = {
      uid: null,
      roomId: null,
      roomMeta: null,
      registered: false,
      client,
      nonce: null,
      pending: null,
      authAttempts: 0,
      resumeToken: null,
      authTimer: null,
      rateErrorAt: 0,
      limiters: {
        global: createLimiter({ windowMs: 1000, max: wsCfg.globalPerSec }),
        unauth: createLimiter({ windowMs: 1000, max: wsCfg.unauthPerSec }),
        chat: createLimiter(wsCfg.chat),
        mutations: createLimiter(wsCfg.mutations),
        typing: createLimiter(wsCfg.typing),
        profile: createLimiter(wsCfg.profile),
        signal: createLimiter(wsCfg.signal),
      },
    };

    const resetAuthTimer = () => {
      clearTimeout(state.authTimer);
      state.authTimer = setTimeout(() => {
        if (!state.registered) {
          try { socket.close(1008, 'Authentication timed out'); } catch (_) {}
        }
      }, LIMITS.AUTH_TIMEOUT_MS);
      state.authTimer.unref?.();
    };
    resetAuthTimer();

    const send = (type, data) => rooms.sendToSocket(socket, type, data);
    const sendError = (code, message, ref) => {
      const data = { code, message };
      if (ref) data.ref = ref;
      send(S.ERROR, data);
    };
    const noteRateError = (ref) => {
      const now = Date.now();
      if (now - state.rateErrorAt < 1000) return;
      state.rateErrorAt = now;
      sendError('RATE_LIMITED', 'Too many requests', ref);
    };

    function failPending(code, message, closeReason = code) {
      send(S.AUTH_ERROR, { code, message });
      try { socket.close(1008, closeReason); } catch (_) {}
    }

    function finishRegistration(roomMeta, resumeSession = null, oldToken = null) {
      if (state.registered) return;
      const roomId = roomMeta.roomId;
      const uid = resumeSession?.uid || randomToken(16);
      const token = randomToken(16);
      if (oldToken) rooms.deleteSession(oldToken);

      // Close any stale sockets still using the resumed uid without letting their close handlers remove the new user.
      for (const existing of [...rooms.getUserList(roomId)]) {
        if (existing.id !== uid) continue;
        rooms.unregisterUser(roomId, uid, existing.socket);
        try { existing.socket.close(4000, 'Session resumed elsewhere'); } catch (_) {}
      }

      rooms.registerUser(roomId, socket, uid);
      rooms.createSession(token, { uid, roomId, ip: client.ip, ttlMs: LIMITS.SESSION_TTL_MS });
      state.uid = uid;
      state.roomId = roomId;
      state.roomMeta = roomMeta;
      state.registered = true;
      state.pending = null;
      state.nonce = null;
      state.resumeToken = token;
      if (state.authTimer) {
        clearTimeout(state.authTimer);
        state.authTimer = null;
      }

      send(S.REG, {
        id: uid,
        roomId,
        roomName: roomMeta.roomName,
        isPublic: roomMeta.isPublic,
        cryptoVersion: roomMeta.cryptoVersion,
        kdfIterations: roomMeta.kdfIterations,
        iceServers: roomMeta.iceServers,
        resumeToken: token,
        historyLimit: LIMITS.MAX_HISTORY,
      });
      rooms.broadcastUserList(roomId);
      send(S.JOINED, { id: uid });
      send(S.CHAT_HISTORY, { messages: repo.getMessages(roomId, LIMITS.MAX_HISTORY) });
    }

    function resolveRoomMeta(rawRoomId, resumeToken) {
      if (rawRoomId === null) {
        if (!canAccessPublicChannel(client, config)) return { error: 'public_unavailable' };
        return {
          roomMeta: {
            roomId: INTERNAL_ROOM_ID,
            roomName: '',
            isPublic: true,
            password: '',
            cryptoVersion: 0,
            kdfIterations: 0,
            iceServers: config.iceServers,
          },
          resumeRoomId: INTERNAL_ROOM_ID,
        };
      }
      if (typeof rawRoomId !== 'string' || !validateRoomId(rawRoomId, { forCreate: false })) {
        return { error: 'not_found' };
      }
      const configRoom = auth.getConfigRoom(rawRoomId);
      const dbRoom = configRoom ? null : repo.getRoom(rawRoomId);
      if (!configRoom && !dbRoom) return { error: 'not_found' };
      if (configRoom) {
        return {
          roomMeta: {
            roomId: rawRoomId,
            roomName: configRoom.remark || rawRoomId,
            isPublic: false,
            password: configRoom.pwd,
            cryptoVersion: configRoom.cryptoVersion,
            kdfIterations: configRoom.kdfIterations,
            iceServers: mergeIceServers(config.iceServers, configRoom.turns),
          },
          resumeRoomId: rawRoomId,
        };
      }
      const isPublic = !dbRoom.password;
      const cryptoVersion = isPublic ? 0 : (dbRoom.cryptoVersion || CRYPTO.V1);
      const kdfIterations = isPublic ? 0 : (dbRoom.kdfIterations || (cryptoVersion === CRYPTO.V2 ? CRYPTO.V2_KDF_ITERATIONS : CRYPTO.V1_KDF_ITERATIONS));
      return {
        roomMeta: {
          roomId: rawRoomId,
          roomName: dbRoom.name,
          isPublic,
          password: dbRoom.password,
          cryptoVersion,
          kdfIterations,
          iceServers: config.iceServers,
        },
        resumeRoomId: rawRoomId,
      };
    }

    function handleHello(msg) {
      if (state.registered) return;
      const data = msg.data;
      if (!isPlainObject(data) || !('roomId' in data)) return;
      const rawRoomId = data.roomId;
      const resumeToken = typeof data.resumeToken === 'string' ? data.resumeToken : null;
      const resolved = resolveRoomMeta(rawRoomId, resumeToken);
      if (resolved.error === 'not_found') return failPending('not_found', 'Room not found');
      if (resolved.error === 'public_unavailable') return failPending('public_unavailable', 'Public channel is not available');

      state.pending = null;
      state.nonce = null;

      const session = resumeToken ? rooms.getSession(resumeToken) : null;
      if (session && session.roomId === resolved.resumeRoomId && session.ip === client.ip) {
        return finishRegistration(resolved.roomMeta, session, resumeToken);
      }

      const meta = resolved.roomMeta;
      if (meta.isPublic) {
        return finishRegistration(meta);
      }
      state.pending = meta;
      state.nonce = randomToken(16);
      resetAuthTimer();
      send(S.AUTH_CHALLENGE, {
        roomId: meta.roomId,
        roomName: meta.roomName,
        cryptoVersion: meta.cryptoVersion,
        kdfIterations: meta.kdfIterations,
        nonce: state.nonce,
        iceServers: meta.iceServers,
      });
    }

    function handleAuth(msg) {
      if (state.registered || !state.pending || !state.nonce) return;
      const data = msg.data;
      const proof = isPlainObject(data) ? data.proof : null;
      const meta = state.pending;
      if (typeof proof !== 'string' || !/^[0-9a-f]{64}$/.test(proof) || !verifyAuthProof(meta.password, state.nonce, meta.roomId, proof)) {
        state.authAttempts++;
        const attemptsLeft = Math.max(0, 5 - state.authAttempts);
        state.pending = null;
        state.nonce = null;
        if (attemptsLeft <= 0) return failPending('rate_limited', 'Too many authentication attempts');
        send(S.AUTH_ERROR, { code: 'bad_password', message: 'Wrong password', attemptsLeft });
        resetAuthTimer();
        return;
      }
      finishRegistration(meta);
    }

    function currentNickname() {
      return rooms.getUser(state.roomId, state.uid)?.nickname || '';
    }

    function handleRegistered(msg) {
      const type = msg.type;
      const data = msg.data;
      const roomId = state.roomId;

      if (type === R.KEEPALIVE) return;

      if (type === R.CHAT_MSG) {
        if (!isPlainObject(data)) return;
        const clientId = typeof data.clientId === 'string' && /^[0-9a-f]{32}$/.test(data.clientId) ? data.clientId : null;
        if (!clientId) return sendError('INVALID', 'Invalid clientId', { type: 'chat' });
        if (!state.limiters.chat.take('c')) {
          noteRateError({ type: 'chat', clientId });
          return;
        }
        let text = data.text;
        if (!state.roomMeta.isPublic) {
          if (!isValidEncryptedEnvelope(text)) return sendError('INVALID', 'Invalid encrypted payload', { type: 'chat', clientId });
        } else {
          if (!validPublicText(text)) return sendError('INVALID', 'Invalid message text', { type: 'chat', clientId });
          text = text.normalize('NFC');
        }
        let replyTo = null;
        if (Number.isInteger(data.replyTo) && data.replyTo > 0) {
          const target = repo.getMessage(roomId, data.replyTo);
          if (target) replyTo = target.msgId;
        }
        const ts = Date.now();
        const saved = repo.addMessage({
          roomKey: roomId,
          uid: state.uid,
          text,
          nickname: currentNickname(),
          ts,
          replyTo,
        });
        rooms.broadcast(roomId, S.CHAT_MSG, {
          uid: state.uid,
          text,
          msgId: saved.msgId,
          nickname: currentNickname(),
          ts: saved.ts,
          replyTo,
        }, state.uid);
        send(S.CHAT_MSG_ACK, { clientId, msgId: saved.msgId, ts: saved.ts });
        return;
      }

      if (type === R.CHAT_EDIT) {
        if (!isPlainObject(data) || !Number.isInteger(data.msgId) || data.msgId <= 0) {
          return sendError('INVALID', 'Invalid edit payload', { type: 'edit', msgId: data?.msgId });
        }
        if (!state.limiters.mutations.take('m')) return noteRateError({ type: 'edit', msgId: data.msgId });
        let text = data.text;
        if (!state.roomMeta.isPublic) {
          if (!isValidEncryptedEnvelope(text)) return sendError('INVALID', 'Invalid encrypted payload', { type: 'edit', msgId: data.msgId });
        } else {
          if (!validPublicText(text)) return sendError('INVALID', 'Invalid message text', { type: 'edit', msgId: data.msgId });
          text = text.normalize('NFC');
        }
        const editedAt = Date.now();
        if (repo.editMessage(roomId, data.msgId, state.uid, text, editedAt)) {
          rooms.broadcast(roomId, S.CHAT_EDIT, { msgId: data.msgId, text, editedAt, uid: state.uid });
        } else {
          sendError('FORBIDDEN', 'Message not found or not owned by you', { type: 'edit', msgId: data.msgId });
        }
        return;
      }

      if (type === R.CHAT_DELETE) {
        if (!isPlainObject(data) || !Number.isInteger(data.msgId) || data.msgId <= 0) {
          return sendError('INVALID', 'Invalid delete payload', { type: 'delete' });
        }
        if (!state.limiters.mutations.take('m')) return noteRateError({ type: 'delete', msgId: data.msgId });
        if (repo.deleteMessage(roomId, data.msgId, state.uid, Date.now())) {
          rooms.broadcast(roomId, S.CHAT_DELETE, { msgId: data.msgId });
        } else {
          sendError('FORBIDDEN', 'Message not found or not owned by you', { type: 'delete', msgId: data.msgId });
        }
        return;
      }

      if (type === R.CHAT_RESTORE) {
        if (!isPlainObject(data) || !Number.isInteger(data.msgId) || data.msgId <= 0) {
          return sendError('INVALID', 'Invalid restore payload', { type: 'restore' });
        }
        if (!state.limiters.mutations.take('m')) return noteRateError({ type: 'restore', msgId: data.msgId });
        const restored = repo.restoreMessage(roomId, data.msgId, state.uid, Date.now(), LIMITS.UNDO_WINDOW_MS);
        if (restored) {
          rooms.broadcast(roomId, S.CHAT_RESTORE, { message: restored });
        } else {
          sendError('UNDO_EXPIRED', 'Undo window expired or message not owned by you', { type: 'restore', msgId: data.msgId });
        }
        return;
      }

      if (type === R.NICKNAME) {
        if (!isPlainObject(data) || typeof data.nickname !== 'string') return;
        if (!state.limiters.profile.take('p')) return noteRateError({ type: 'profile' });
        const nickname = sanitizeDisplayName(data.nickname, LIMITS.MAX_NICKNAME_CHARS);
        if (rooms.updateNickname(roomId, state.uid, nickname)) {
          rooms.broadcast(roomId, S.NICKNAME, { id: state.uid, nickname });
        }
        return;
      }

      if (type === R.DEVICE) {
        if (!isPlainObject(data) || typeof data.device !== 'string') return;
        if (!state.limiters.profile.take('p')) return noteRateError({ type: 'profile' });
        const device = sanitizeDisplayName(data.device, LIMITS.MAX_DEVICE_CHARS);
        if (rooms.updateDevice(roomId, state.uid, device)) {
          rooms.broadcast(roomId, S.DEVICE, { id: state.uid, device });
        }
        return;
      }

      if (type === R.TYPING) {
        if (!isPlainObject(data) || typeof data.typing !== 'boolean') return;
        if (!state.limiters.typing.take('t')) return;
        rooms.broadcast(roomId, S.TYPING, { id: state.uid, typing: data.typing }, state.uid);
        return;
      }

      if (type === R.CANDIDATE || type === R.CONNECTION || type === R.CONNECTED) {
        if (!isPlainObject(data)) return;
        const targetId = data.targetId;
        if (typeof targetId !== 'string' || !targetId || targetId === state.uid) return;
        if (!state.limiters.signal.take('s')) return;
        const target = rooms.getUser(roomId, targetId);
        if (!target) return;
        if (type === R.CANDIDATE) {
          if (!isPlainObject(data.candidate)) return;
          sendToUser(target, S.CANDIDATE, { fromId: state.uid, candidate: data.candidate });
          return;
        }
        let desc = data.offer;
        if (type === R.CONNECTED) desc = data.answer;
        if (!isPlainObject(desc) || desc.type !== (type === R.CONNECTION ? 'offer' : 'answer') || typeof desc.sdp !== 'string' || desc.sdp.length === 0 || desc.sdp.length > LIMITS.MAX_SDP_CHARS) {
          return;
        }
        if (type === R.CONNECTION) sendToUser(target, S.CONNECTION, { fromId: state.uid, offer: { type: 'offer', sdp: desc.sdp } });
        else sendToUser(target, S.CONNECTED, { fromId: state.uid, answer: { type: 'answer', sdp: desc.sdp } });
        return;
      }
    }

    function sendToUser(user, type, data) {
      rooms.sendToSocket(user.socket, type, data);
    }

    socket.on('message', (raw, isBinary) => {
      if (isBinary) return;
      try {
        if (!state.limiters.global.take('g')) {
          try { socket.close(1008, 'Too many messages'); } catch (_) {}
          return;
        }
        if (!state.registered && !state.limiters.unauth.take('u')) {
          try { socket.close(1008, 'Too many messages'); } catch (_) {}
          return;
        }
        const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
        let msg;
        try { msg = JSON.parse(text); } catch (_) { return; }
        if (!isPlainObject(msg) || typeof msg.type !== 'string') return;
        if (!state.registered) {
          if (msg.type === R.HELLO) return handleHello(msg);
          if (msg.type === R.AUTH) return handleAuth(msg);
          return;
        }
        handleRegistered(msg);
      } catch (err) {
        logger.error?.(`[ws] message handler error: ${err?.message || err}`);
        if (state.registered) sendError('INVALID', 'Invalid message');
      }
    });

    socket.on('close', () => {
      const wasRegistered = state.registered;
      const roomId = state.roomId;
      const uid = state.uid;
      const token = state.resumeToken;
      if (state.authTimer) clearTimeout(state.authTimer);
      for (const limiter of Object.values(state.limiters)) limiter.dispose();
      connections.delete(socket);
      const count = (ipConnections.get(client.ip) || 1) - 1;
      if (count <= 0) ipConnections.delete(client.ip);
      else ipConnections.set(client.ip, count);

      if (wasRegistered) {
        rooms.unregisterUser(roomId, uid, socket);
        rooms.broadcastUserList(roomId);
        if (token && rooms.getSession(token)) {
          const timer = setTimeout(() => {
            rooms.deleteSession(token);
            cleanupTimers.delete(timer);
          }, LIMITS.SESSION_TTL_MS);
          timer.unref?.();
          cleanupTimers.add(timer);
        }
        logger.log?.(`[ws] ${uid.slice(0, 8)} left ${roomId}`);
      }
    });

    socket.on('error', err => {
      logger.error?.(`[ws] socket error: ${err?.message || err}`);
      try { socket.close(); } catch (_) {}
    });
  });

  function close() {
    if (closed) return;
    closed = true;
    server.off('upgrade', onUpgrade);
    clearInterval(heartbeat);
    connectLimiter.dispose();
    for (const timer of cleanupTimers) clearTimeout(timer);
    cleanupTimers.clear();
    for (const socket of connections) {
      try { socket.close(1001, 'Server shutting down'); } catch (_) {}
    }
    for (const socket of wss.clients) {
      try { socket.terminate(); } catch (_) {}
    }
    try { wss.close(); } catch (_) {}
  }

  return { wss, close };
}
