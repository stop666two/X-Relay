import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { CRYPTO, LIMITS } from '../../www/js/protocol.js';

const { MAX_MSGS_PER_ROOM, MAX_HISTORY, UNDO_WINDOW_MS, DELETE_RETENTION_MS, TOMBSTONE_RETENTION_MS } = LIMITS;

function mapMessage(row) {
  return {
    msgId: Number(row.id),
    uid: row.uid,
    text: row.text,
    nickname: row.nickname || '',
    ts: Number(row.ts),
    replyTo: row.reply_to == null ? null : Number(row.reply_to),
    editedAt: row.edited_at == null ? null : Number(row.edited_at),
  };
}

function mapRoom(row) {
  if (!row) return null;
  return {
    roomKey: row.room_key,
    name: row.name,
    password: row.password || '',
    deletionPassword: row.deletion_password || '',
    visible: !!row.visible,
    createdAt: Number(row.created_at),
    createdBy: row.created_by || '',
    cryptoVersion: Number(row.crypto_version ?? 1),
    kdfIterations: Number(row.kdf_iterations ?? CRYPTO.V1_KDF_ITERATIONS),
  };
}

export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);

  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_key TEXT NOT NULL,
      uid TEXT NOT NULL,
      text TEXT NOT NULL,
      nickname TEXT DEFAULT '',
      ts INTEGER NOT NULL,
      deleted INTEGER DEFAULT 0,
      reply_to INTEGER,
      edited_at INTEGER,
      deleted_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_messages_room ON messages(room_key, ts);
    CREATE TABLE IF NOT EXISTS rooms (
      room_key TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      password TEXT DEFAULT '',
      deletion_password TEXT NOT NULL,
      visible INTEGER DEFAULT 1,
      created_at INTEGER NOT NULL,
      created_by TEXT DEFAULT '',
      crypto_version INTEGER NOT NULL DEFAULT 1,
      kdf_iterations INTEGER NOT NULL DEFAULT ${CRYPTO.V1_KDF_ITERATIONS}
    );
    CREATE INDEX IF NOT EXISTS idx_rooms_visible ON rooms(visible, created_at);
    CREATE TABLE IF NOT EXISTS nicknames (
      room_key TEXT NOT NULL,
      ip TEXT NOT NULL,
      nickname TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (room_key, ip)
    );
  `);

  function columnsOf(table) {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(r => r.name));
  }
  function ensureColumn(table, column, definition) {
    if (!columnsOf(table).has(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  ensureColumn('messages', 'reply_to', 'INTEGER');
  ensureColumn('messages', 'edited_at', 'INTEGER');
  ensureColumn('messages', 'deleted_at', 'INTEGER');
  ensureColumn('rooms', 'crypto_version', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('rooms', 'kdf_iterations', `INTEGER NOT NULL DEFAULT ${CRYPTO.V1_KDF_ITERATIONS}`);

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_room_ts ON messages(room_key, deleted, ts);
    CREATE INDEX IF NOT EXISTS idx_messages_deleted_at ON messages(deleted, deleted_at);
    UPDATE rooms SET crypto_version = 0, kdf_iterations = 0 WHERE password IS NULL OR password = '';
  `);
  const version = db.prepare('PRAGMA user_version').get();
  if (Number(version?.user_version ?? 0) < 1) db.exec('PRAGMA user_version = 1');

  const stmts = {
    insertMessage: db.prepare(
      'INSERT INTO messages (room_key, uid, text, nickname, ts, reply_to) VALUES (?, ?, ?, ?, ?, ?)'
    ),
    getMessage: db.prepare(
      'SELECT id, uid, text, nickname, ts, reply_to, edited_at FROM messages WHERE room_key = ? AND id = ? AND deleted = 0'
    ),
    history: db.prepare(
      'SELECT id, uid, text, nickname, ts, reply_to, edited_at FROM messages WHERE room_key = ? AND deleted = 0 ORDER BY ts DESC, id DESC LIMIT ?'
    ),
    editMessage: db.prepare(
      'UPDATE messages SET text = ?, edited_at = ? WHERE room_key = ? AND id = ? AND uid = ? AND deleted = 0'
    ),
    deleteMessage: db.prepare(
      'UPDATE messages SET deleted = 1, deleted_at = ? WHERE room_key = ? AND id = ? AND uid = ? AND deleted = 0'
    ),
    restoreCheck: db.prepare(
      'SELECT id FROM messages WHERE room_key = ? AND id = ? AND uid = ? AND deleted = 1 AND deleted_at IS NOT NULL AND deleted_at >= ?'
    ),
    restoreMessage: db.prepare(
      'UPDATE messages SET deleted = 0, deleted_at = NULL WHERE room_key = ? AND id = ? AND uid = ? AND deleted = 1'
    ),
    roomTotalCount: db.prepare('SELECT COUNT(*) AS cnt FROM messages WHERE room_key = ?'),
    pruneRoom: db.prepare(
      `DELETE FROM messages WHERE room_key = ? AND id NOT IN (
        SELECT id FROM messages WHERE room_key = ? AND deleted = 0 ORDER BY ts DESC, id DESC LIMIT ?
      )`
    ),
    pruneOldDeletedLegacy: db.prepare(
      'DELETE FROM messages WHERE deleted = 1 AND deleted_at IS NULL AND ts < ?'
    ),
    blankDeleted: db.prepare(
      'UPDATE messages SET text = \'\', nickname = \'\' WHERE deleted = 1 AND deleted_at IS NOT NULL AND deleted_at < ?'
    ),
    removeDeleted: db.prepare(
      'DELETE FROM messages WHERE deleted = 1 AND deleted_at IS NOT NULL AND deleted_at < ?'
    ),
    createRoom: db.prepare(
      'INSERT INTO rooms (room_key, name, password, deletion_password, visible, created_at, created_by, crypto_version, kdf_iterations) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    ),
    getRoom: db.prepare('SELECT * FROM rooms WHERE room_key = ?'),
    listVisibleRooms: db.prepare(
      "SELECT room_key, name, CASE WHEN LENGTH(password) > 0 THEN 1 ELSE 0 END AS has_password, crypto_version, visible, created_at FROM rooms WHERE visible = 1 ORDER BY created_at DESC"
    ),
    deleteRoomMessages: db.prepare('DELETE FROM messages WHERE room_key = ?'),
    deleteRoom: db.prepare('DELETE FROM rooms WHERE room_key = ?'),
    clearMessages: db.prepare('DELETE FROM messages WHERE room_key = ?'),
    batchActivity: db.prepare(
      'SELECT room_key, MAX(ts) AS lastTs FROM messages WHERE deleted = 0 GROUP BY room_key'
    ),
  };

  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch (_) { /* ignore rollback failure */ }
      throw err;
    }
  }

  function addMessage({ roomKey, uid, text, nickname = '', ts = Date.now(), replyTo = null }) {
    const result = stmts.insertMessage.run(roomKey, uid, text, nickname || '', ts, replyTo ?? null);
    const msgId = Number(result.lastInsertRowid);
    const total = Number(stmts.roomTotalCount.get(roomKey)?.cnt ?? 0);
    if (total > MAX_MSGS_PER_ROOM + 50) {
      stmts.pruneRoom.run(roomKey, roomKey, MAX_MSGS_PER_ROOM);
    }
    return { msgId, ts };
  }

  function getMessages(roomKey, limit = MAX_HISTORY) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || MAX_HISTORY, 500));
    const rows = stmts.history.all(roomKey, safeLimit);
    return rows.reverse().map(mapMessage);
  }

  function getMessage(roomKey, msgId) {
    const row = stmts.getMessage.get(roomKey, Number(msgId));
    return row ? mapMessage(row) : null;
  }

  function editMessage(roomKey, msgId, uid, text, now = Date.now()) {
    const result = stmts.editMessage.run(text, now, roomKey, Number(msgId), uid);
    return result.changes > 0;
  }

  function deleteMessage(roomKey, msgId, uid, now = Date.now()) {
    const result = stmts.deleteMessage.run(now, roomKey, Number(msgId), uid);
    return result.changes > 0;
  }

  function restoreMessage(roomKey, msgId, uid, now = Date.now(), windowMs = UNDO_WINDOW_MS) {
    return transaction(() => {
      const id = Number(msgId);
      const found = stmts.restoreCheck.get(roomKey, id, uid, now - windowMs);
      if (!found) return null;
      const result = stmts.restoreMessage.run(roomKey, id, uid);
      if (result.changes <= 0) return null;
      return getMessage(roomKey, id);
    });
  }

  function purgeDeleted(now = Date.now()) {
    const blanked = stmts.blankDeleted.run(now - DELETE_RETENTION_MS).changes;
    const removedNew = stmts.removeDeleted.run(now - TOMBSTONE_RETENTION_MS).changes;
    const removedLegacy = stmts.pruneOldDeletedLegacy.run(now - TOMBSTONE_RETENTION_MS).changes;
    return { blanked: Number(blanked), removed: Number(removedNew) + Number(removedLegacy) };
  }

  function createRoom({ roomKey, name, passwordVerifier = '', cryptoVersion = 0, kdfIterations = 0, deletionVerifier, visible = true, createdBy = '' }) {
    try {
      stmts.createRoom.run(
        roomKey,
        name,
        passwordVerifier || '',
        deletionVerifier,
        visible ? 1 : 0,
        Date.now(),
        createdBy || '',
        Number(cryptoVersion) || 0,
        Number(kdfIterations) || 0
      );
    } catch (err) {
      if (/UNIQUE constraint failed/i.test(String(err?.message || ''))) {
        const conflict = new Error('room already exists');
        conflict.code = 'ROOM_EXISTS';
        throw conflict;
      }
      throw err;
    }
    return { roomKey, name };
  }

  function getRoom(roomKey) {
    return mapRoom(stmts.getRoom.get(roomKey));
  }

  function listVisibleRooms() {
    return stmts.listVisibleRooms.all().map(row => ({
      roomKey: row.room_key,
      name: row.name,
      hasPassword: !!row.has_password,
      cryptoVersion: Number(row.crypto_version ?? 1),
      visible: !!row.visible,
      createdAt: Number(row.created_at),
    }));
  }

  function deleteRoom(roomKey) {
    return transaction(() => {
      stmts.deleteRoomMessages.run(roomKey);
      const result = stmts.deleteRoom.run(roomKey);
      return result.changes > 0;
    });
  }

  function clearMessages(roomKey) {
    const result = stmts.clearMessages.run(roomKey);
    return Number(result.changes || 0);
  }

  function batchGetLastActivity() {
    const map = {};
    for (const row of stmts.batchActivity.all()) map[row.room_key] = Number(row.lastTs);
    return map;
  }

  let closed = false;
  const onExit = () => {
    if (closed) return;
    closed = true;
    try { if (dbPath !== ':memory:') db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch (_) {}
    try { db.close(); } catch (_) {}
  };
  process.on('exit', onExit);

  function close() {
    if (closed) return;
    closed = true;
    process.off('exit', onExit);
    try {
      if (dbPath !== ':memory:') db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (_) { /* checkpoint is best effort */ }
    try { db.close(); } catch (_) { /* already closed */ }
  }

  return {
    close,
    addMessage,
    getMessages,
    getMessage,
    editMessage,
    deleteMessage,
    restoreMessage,
    purgeDeleted,
    createRoom,
    getRoom,
    listVisibleRooms,
    deleteRoom,
    clearMessages,
    batchGetLastActivity,
  };
}
