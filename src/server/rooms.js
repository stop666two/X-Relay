import { S, LIMITS } from '../../www/js/protocol.js';

export function createRooms({ repo, auth, logger = console } = {}) {
  const sockets = new Map(); // roomId -> [{id, socket, nickname, device}]
  const sessions = new Map(); // token -> {uid, roomId, ip, expiresAt}

  function registerUser(roomId, socket, uid) {
    const user = { id: uid, socket, nickname: '', device: '' };
    const list = sockets.get(roomId);
    if (list) list.push(user);
    else sockets.set(roomId, [user]);
    return user;
  }

  function unregisterUser(roomId, uid, socket = null) {
    const list = sockets.get(roomId);
    if (!list) return false;
    const idx = list.findIndex(user => user.id === uid && (!socket || user.socket === socket));
    if (idx === -1) return false;
    list.splice(idx, 1);
    if (list.length === 0) sockets.delete(roomId);
    return true;
  }

  function getUserList(roomId) {
    return sockets.get(roomId) || [];
  }

  function getUser(roomId, uid) {
    return getUserList(roomId).find(user => user.id === uid) || null;
  }

  function updateNickname(roomId, uid, nickname) {
    const user = getUser(roomId, uid);
    if (!user) return false;
    user.nickname = nickname;
    return true;
  }

  function updateDevice(roomId, uid, device) {
    const user = getUser(roomId, uid);
    if (!user) return false;
    user.device = device;
    return true;
  }

  function getUserListPayload(roomId) {
    return getUserList(roomId).map(user => ({ id: user.id, nickname: user.nickname, device: user.device || '' }));
  }

  function sendToSocket(socket, type, data) {
    try {
      if (socket.readyState !== 1) return false;
      socket.send(JSON.stringify({ type, data }));
      return true;
    } catch (err) {
      logger.error?.(`[rooms] send failed type=${type}: ${err.message}`);
      return false;
    }
  }

  function broadcast(roomId, type, data, excludeUid = null) {
    for (const user of getUserList(roomId)) {
      if (excludeUid && user.id === excludeUid) continue;
      sendToSocket(user.socket, type, data);
    }
  }

  function broadcastUserList(roomId) {
    broadcast(roomId, S.ROOM_INFO, { users: getUserListPayload(roomId) });
  }

  function getRoomList() {
    const activity = repo.batchGetLastActivity();
    const byId = new Map();
    for (const row of repo.listVisibleRooms()) {
      const encrypted = !!row.hasPassword;
      byId.set(row.roomKey, {
        id: row.roomKey,
        name: row.name,
        encrypted,
        cryptoVersion: encrypted ? Number(row.cryptoVersion ?? 1) : 0,
        online: getUserList(row.roomKey).length,
        lastActivity: activity[row.roomKey] || 0,
        createdAt: Number(row.createdAt || 0),
      });
    }
    for (const cfg of auth.getConfigRooms()) {
      const existing = byId.get(cfg.roomId);
      const item = {
        id: cfg.roomId,
        name: cfg.remark || cfg.roomId,
        encrypted: true,
        cryptoVersion: cfg.cryptoVersion,
        online: getUserList(cfg.roomId).length,
        lastActivity: activity[cfg.roomId] || 0,
        createdAt: existing ? existing.createdAt : 0,
      };
      byId.set(cfg.roomId, item);
    }
    return [...byId.values()].sort((a, b) =>
      b.online - a.online ||
      b.lastActivity - a.lastActivity ||
      a.name.localeCompare(b.name)
    );
  }

  function closeRoomSockets(roomId, code = 1001, reason = 'room deleted') {
    const list = sockets.get(roomId);
    if (!list) return;
    sockets.delete(roomId);
    for (const user of [...list]) {
      try { user.socket.close(code, reason); } catch (_) {}
    }
  }

  function deleteRoom(roomId) {
    const deleted = repo.deleteRoom(roomId);
    if (!deleted) return false;
    closeRoomSockets(roomId);
    for (const [token, session] of sessions) {
      if (session.roomId === roomId) sessions.delete(token);
    }
    return true;
  }

  function clearMessages(roomId) {
    const cleared = repo.clearMessages(roomId);
    broadcast(roomId, S.CHAT_CLEAR, {});
    return cleared;
  }

  function createSession(token, { uid, roomId, ip, ttlMs = LIMITS.SESSION_TTL_MS }) {
    sessions.set(token, { uid, roomId, ip, expiresAt: Date.now() + ttlMs });
  }

  function getSession(token) {
    if (typeof token !== 'string') return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (Date.now() >= session.expiresAt) {
      sessions.delete(token);
      return null;
    }
    return session;
  }

  function deleteSession(token) {
    sessions.delete(token);
  }

  function deleteSessionsForSocket(roomId, uid) {
    for (const [token, session] of sessions) {
      if (session.roomId === roomId && session.uid === uid) sessions.delete(token);
    }
  }

  function pruneSessions(now = Date.now()) {
    let removed = 0;
    for (const [token, session] of sessions) {
      if (session.expiresAt <= now) {
        sessions.delete(token);
        removed++;
      }
    }
    return removed;
  }

  function clearSessionsForRoom(roomId) {
    for (const [token, session] of sessions) {
      if (session.roomId === roomId) sessions.delete(token);
    }
  }

  function closeAll() {
    for (const roomId of [...sockets.keys()]) closeRoomSockets(roomId, 1001, 'server shutting down');
    sessions.clear();
  }

  return {
    registerUser,
    unregisterUser,
    getUserList,
    getUser,
    updateNickname,
    updateDevice,
    getUserListPayload,
    sendToSocket,
    broadcast,
    broadcastUserList,
    getRoomList,
    deleteRoom,
    closeRoomSockets,
    clearMessages,
    createSession,
    getSession,
    deleteSession,
    deleteSessionsForSocket,
    pruneSessions,
    clearSessionsForRoom,
    closeAll,
  };
}
