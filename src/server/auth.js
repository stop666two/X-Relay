import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CRYPTO, INTERNAL_ROOM_ID, validateRoomId } from '../../www/js/protocol.js';

const HEX64 = /^[0-9a-f]{64}$/;

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}

export function legacyAuthKey(password, roomId) {
  return crypto.createHmac('sha256', String(roomId)).update(sha256Hex(password), 'utf8').digest('hex');
}

export function hashDeletionPassword(raw, roomId) {
  return crypto.createHmac('sha256', String(roomId)).update(String(raw), 'utf8').digest('hex');
}

export function legacySanitize(value) {
  return String(value ?? '').replace(/[<>"']/g, '').trim().slice(0, 64);
}

export function timingSafeHexEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !HEX64.test(a) || !HEX64.test(b)) return false;
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

export function verifyAuthProof(storedKeyHex, nonce, roomId, proofHex) {
  if (typeof storedKeyHex !== 'string' || !HEX64.test(storedKeyHex)) return false;
  if (typeof nonce !== 'string' || !nonce || typeof roomId !== 'string') return false;
  if (typeof proofHex !== 'string' || !HEX64.test(proofHex)) return false;
  const expected = crypto.createHmac('sha256', Buffer.from(storedKeyHex, 'hex'))
    .update(`${nonce}:${roomId}`, 'utf8')
    .digest();
  const actual = Buffer.from(proofHex, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function verifyDeletionPassword(storedHex, raw, roomId) {
  if (typeof storedHex !== 'string' || !HEX64.test(storedHex)) return false;
  if (typeof raw !== 'string') return false;
  const stored = Buffer.from(storedHex, 'hex');
  const candidates = [hashDeletionPassword(raw, roomId)];
  const legacy = legacySanitize(raw);
  if (legacy !== raw) candidates.push(hashDeletionPassword(legacy, roomId));
  let matched = false;
  for (const hex of candidates) {
    const candidate = Buffer.from(hex, 'hex');
    if (candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored)) matched = true;
  }
  return matched;
}

export function randomToken(bytes = 16) {
  return crypto.randomBytes(bytes).toString('hex');
}

function validateTurns(turns) {
  if (turns === undefined) return { ok: true, turns: [] };
  if (!Array.isArray(turns)) return { ok: false, reason: 'turns must be an array' };
  if (turns.length > 10) return { ok: false, reason: 'turns supports at most 10 entries' };
  const out = [];
  for (let i = 0; i < turns.length; i++) {
    const entry = turns[i];
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: `turns[${i}] must be an object` };
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    if (urls.length === 0 || urls.length > 5) return { ok: false, reason: `turns[${i}].urls must have 1-5 URLs` };
    const cleanUrls = [];
    for (const u of urls) {
      if (typeof u !== 'string' || u.length === 0 || u.length > 512 || !/^(stun|stuns|turn|turns):/i.test(u.trim())) {
        return { ok: false, reason: `turns[${i}].urls contains an invalid URL` };
      }
      cleanUrls.push(u.trim());
    }
    const clean = { urls: Array.isArray(entry.urls) ? cleanUrls : cleanUrls[0] };
    for (const field of ['username', 'credential']) {
      if (entry[field] !== undefined) {
        if (typeof entry[field] !== 'string' || entry[field].length > 256) {
          return { ok: false, reason: `turns[${i}].${field} is invalid` };
        }
        clean[field] = entry[field];
      }
    }
    out.push(clean);
  }
  return { ok: true, turns: out };
}

export function validateRoomConfigEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return { ok: false, reason: 'entry must be an object' };
  if (typeof entry.roomId !== 'string' || !validateRoomId(entry.roomId, { forCreate: false }) || entry.roomId === INTERNAL_ROOM_ID) {
    return { ok: false, reason: 'roomId is invalid or reserved' };
  }
  if (typeof entry.pwd !== 'string' || !HEX64.test(entry.pwd)) return { ok: false, reason: 'pwd must be 64 lowercase hex characters' };
  const cryptoVersion = entry.cryptoVersion === undefined ? CRYPTO.V1 : entry.cryptoVersion;
  if (cryptoVersion !== CRYPTO.V1 && cryptoVersion !== CRYPTO.V2) return { ok: false, reason: 'cryptoVersion must be 1 or 2' };
  const expectedIterations = cryptoVersion === CRYPTO.V2 ? CRYPTO.V2_KDF_ITERATIONS : CRYPTO.V1_KDF_ITERATIONS;
  if (entry.kdfIterations !== undefined && entry.kdfIterations !== expectedIterations) {
    return { ok: false, reason: `kdfIterations must be ${expectedIterations} for cryptoVersion ${cryptoVersion}` };
  }
  if (entry.remark !== undefined && (typeof entry.remark !== 'string' || [...entry.remark].length > 64)) {
    return { ok: false, reason: 'remark must be a string of at most 64 characters' };
  }
  const turnsResult = validateTurns(entry.turns);
  if (!turnsResult.ok) return turnsResult;
  return {
    ok: true,
    room: {
      roomId: entry.roomId,
      pwd: entry.pwd,
      cryptoVersion,
      kdfIterations: expectedIterations,
      remark: (entry.remark || '').replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim(),
      turns: turnsResult.turns,
    },
  };
}

function parseConfigText(text, logger) {
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return { ok: false, reason: `JSON parse error: ${err.message}` };
  }
  if (!Array.isArray(raw)) return { ok: false, reason: 'top-level value must be an array' };
  const rooms = new Map();
  for (let i = 0; i < raw.length; i++) {
    const result = validateRoomConfigEntry(raw[i]);
    if (!result.ok) {
      logger.error(`[auth] invalid config entry ${i}: ${result.reason}`);
      continue;
    }
    if (rooms.has(result.room.roomId)) {
      logger.error(`[auth] invalid config entry ${i}: duplicate roomId ${result.room.roomId}`);
      continue;
    }
    rooms.set(result.room.roomId, result.room);
  }
  return { ok: true, rooms };
}

export function createAuth({ configPath = path.resolve('room_pwd.json'), watch = true, logger = console } = {}) {
  let rooms = new Map();
  let lastSignature = null;
  let watcher = null;
  let watchedDir = null;
  let debounce = null;
  let closed = false;

  function readWithSignature() {
    let stat;
    try {
      stat = fs.statSync(configPath);
    } catch (err) {
      if (err.code === 'ENOENT') return { missing: true, signature: 'missing' };
      throw err;
    }
    const signature = `${stat.mtimeMs}:${stat.size}`;
    return { missing: false, signature, text: fs.readFileSync(configPath, 'utf8') };
  }

  function reload({ initial = false, force = false } = {}) {
    if (closed) return rooms.size;
    let info;
    try {
      info = readWithSignature();
    } catch (err) {
      logger.error(`[auth] unable to read room config: ${err.message}`);
      return rooms.size;
    }
    if (info.missing) {
      if (!initial) logger.error('[auth] room config file is missing; keeping previous configuration');
      else lastSignature = info.signature;
      if (initial) { rooms = new Map(); lastSignature = info.signature; }
      return rooms.size;
    }
    if (!force && info.signature === lastSignature) return rooms.size;
    const parsed = parseConfigText(info.text, logger);
    if (!parsed.ok) {
      logger.error(`[auth] room_pwd.json invalid: ${parsed.reason}`);
      if (initial || !lastSignature) lastSignature = info.signature;
      return rooms.size;
    }
    rooms = parsed.rooms;
    lastSignature = info.signature;
    if (!initial) logger.log(`[auth] room_pwd.json hot-reloaded: ${rooms.size} rooms`);
    return rooms.size;
  }

  function scheduleReload() {
    if (closed) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => { reload(); }, 300);
    debounce.unref?.();
  }

  reload({ initial: true, force: true });

  if (watch) {
    try {
      watcher = fs.watch(configPath, () => scheduleReload());
      watcher.on('error', () => {});
    } catch (err) {
      if (err.code === 'ENOENT') {
        try {
          const dir = path.dirname(configPath);
          const base = path.basename(configPath);
          watcher = fs.watch(dir, (_event, filename) => {
            if (!filename || filename === base) scheduleReload();
          });
          watcher.on('error', () => {});
          watchedDir = dir;
        } catch (watchErr) {
          logger.error(`[auth] unable to watch room config directory: ${watchErr.message}`);
        }
      } else {
        logger.error(`[auth] unable to watch room config: ${err.message}`);
      }
    }
  }

  function getConfigRoom(roomId) {
    const room = rooms.get(roomId);
    return room ? { ...room, turns: structuredClone(room.turns) } : null;
  }

  function getConfigRooms() {
    return [...rooms.values()].map(room => ({ ...room, turns: structuredClone(room.turns) }));
  }

  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(debounce);
    try { watcher?.close(); } catch (_) {}
    watcher = null;
    watchedDir = null;
  }

  return {
    getConfigRoom,
    getConfigRooms,
    reload: () => reload({ force: true }),
    count: () => rooms.size,
    close,
  };
}
