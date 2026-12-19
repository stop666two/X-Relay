// Shared by the browser and the Node server. Keep this file free of DOM/Node-only APIs.

export const DEFAULT_PORT = 8081;
export const INTERNAL_ROOM_ID = 'internal';
export const ROUTES = Object.freeze({
  WS: '/ws',
  API_ROOMS: '/api/rooms',
  HEALTH: '/healthz',
});
export const CRYPTO = Object.freeze({
  V1: 1,
  V2: 2,
  V1_KDF_ITERATIONS: 100000,
  V2_KDF_ITERATIONS: 600000,
  AUTH_SALT_PREFIX: 'x-relay:auth:',
  ENC_SALT_PREFIX: 'x-relay:enc:',
  V1_ENC_SALT_PREFIX: 'x-relay:',
  V2_AAD_PREFIX: 'x-relay:v2:',
});

export const S = {
  REG: '1001',
  ROOM_INFO: '1002',
  JOINED: '1003',
  CANDIDATE: '1004',
  CONNECTION: '1005',
  CONNECTED: '1006',
  NICKNAME: '1007',
  DEVICE: '1008',
  TYPING: '1009',
  CHAT_MSG: '1010',
  CHAT_HISTORY: '1011',
  CHAT_EDIT: '1012',
  CHAT_DELETE: '1013',
  CHAT_CLEAR: '1014',
  CHAT_MSG_ACK: '1015',
  AUTH_CHALLENGE: '1016',
  AUTH_ERROR: '1017',
  ERROR: '1018',
  CHAT_RESTORE: '1019',
};

export const R = {
  HELLO: '9000',
  CANDIDATE: '9001',
  CONNECTION: '9002',
  CONNECTED: '9003',
  NICKNAME: '9004',
  DEVICE: '9005',
  TYPING: '9006',
  CHAT_MSG: '9007',
  AUTH: '9008',
  CHAT_EDIT: '9010',
  CHAT_DELETE: '9011',
  CHAT_RESTORE: '9012',
  KEEPALIVE: '9999',
};

export const LIMITS = {
  MAX_TEXT_CHARS: 4000,
  MAX_ENCRYPTED_BYTES: 49152,
  WS_MESSAGE_BYTES: 65536,
  HTTP_BODY_BYTES: 16384,
  MAX_FILE_BYTES: 256 * 1024 * 1024,
  FILE_CHUNK_BYTES: 32 * 1024,
  MAX_HISTORY: 100,
  MAX_MSGS_PER_ROOM: 500,
  UNDO_WINDOW_MS: 5000,
  DELETE_RETENTION_MS: 60000,
  TOMBSTONE_RETENTION_MS: 7 * 24 * 60 * 60 * 1000,
  AUTH_TIMEOUT_MS: 15000,
  SESSION_TTL_MS: 10 * 60 * 1000,
  MAX_NICKNAME_CHARS: 24,
  MAX_DEVICE_CHARS: 64,
  MAX_NAME_CHARS: 32,
  MAX_DELETION_PASSWORD_CHARS: 128,
  MAX_CONTROL_BYTES: 4096,
  MAX_ID_LENGTH: 96,
  MAX_SDP_CHARS: 32768,
  FILE_HIGH_WATER_BYTES: 1024 * 1024,
  FILE_LOW_WATER_BYTES: 256 * 1024,
  FILE_ACCEPT_TIMEOUT_MS: 30000,
  FILE_DONE_TIMEOUT_MS: 60000,
};

export const DEFAULT_ICE_SERVERS = [
  {
    urls: [
      'stun:stun.l.google.com:19302',
      'stun:stun1.l.google.com:19302',
      'stun:stun2.l.google.com:19302',
      'stun:stun3.l.google.com:19302',
      'stun:stun4.l.google.com:19302',
    ],
  },
];

export function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  globalThis.crypto.getRandomValues(arr);
  let out = '';
  for (let i = 0; i < arr.length; i++) out += arr[i].toString(16).padStart(2, '0');
  return out;
}

export function slugRoomName(name) {
  const base = String(name ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  return base || 'room';
}

const ROOM_ID_NEW_RE = /^[a-z0-9\u4e00-\u9fff]+(?:-[a-z0-9\u4e00-\u9fff]+)*-[0-9a-f]{32}$/;
const ROOM_ID_LOOKUP_RE = /^[A-Za-z0-9\u4e00-\u9fff_-]{1,96}$/;

export function makeRoomId(name) {
  return `${slugRoomName(name)}-${randomHex(16)}`;
}

export function validateRoomId(roomId, { forCreate = false } = {}) {
  if (typeof roomId !== 'string' || !roomId) return false;
  if (forCreate) return ROOM_ID_NEW_RE.test(roomId);
  return ROOM_ID_LOOKUP_RE.test(roomId);
}

export function roomIdMatchesName(roomId, name) {
  return validateRoomId(roomId, { forCreate: true }) && roomId.slice(0, -33) === slugRoomName(name);
}
