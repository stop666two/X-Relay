import { CRYPTO } from './protocol.js';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function assertCrypto() {
  if (!globalThis.crypto?.subtle) {
    const err = new Error('WebCrypto is unavailable');
    err.code = 'CRYPTO_UNAVAILABLE';
    throw err;
  }
}

export function isCryptoAvailable() {
  return !!globalThis.crypto?.subtle;
}

export function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex) {
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) throw new Error('invalid hex');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToB64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function b64ToBytes(value) {
  const binary = atob(value);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(value)));
  return bytesToHex(new Uint8Array(digest));
}

async function hmacHex(data, keyText) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(String(keyText)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(String(data)));
  return bytesToHex(new Uint8Array(sig));
}

async function pbkdf2Bits(password, salt, iterations, bits = 256) {
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bitsBuf = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: encoder.encode(String(salt)), iterations, hash: 'SHA-256' },
    keyMaterial,
    bits
  );
  return new Uint8Array(bitsBuf);
}

async function pbkdf2AesKey(password, salt, iterations) {
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(String(password)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: encoder.encode(String(salt)), iterations, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

export async function createRoomAuthKey(password, roomId) {
  assertCrypto();
  const authBytes = await pbkdf2Bits(password, `${CRYPTO.AUTH_SALT_PREFIX}${roomId}`, CRYPTO.V2_KDF_ITERATIONS, 256);
  return bytesToHex(authBytes);
}

export async function deriveKeys(password, roomId, { cryptoVersion, kdfIterations } = {}) {
  assertCrypto();
  const version = Number(cryptoVersion);
  if (version === CRYPTO.V1) {
    const iterations = Number(kdfIterations) || CRYPTO.V1_KDF_ITERATIONS;
    const authKeyHex = await hmacHex(await sha256Hex(password), roomId);
    const encKey = await pbkdf2AesKey(password, `${CRYPTO.V1_ENC_SALT_PREFIX}${roomId}`, iterations);
    return { authKeyHex, encKey, kdfIterations: iterations };
  }
  if (version === CRYPTO.V2) {
    const iterations = Number(kdfIterations) || CRYPTO.V2_KDF_ITERATIONS;
    const authBytes = await pbkdf2Bits(password, `${CRYPTO.AUTH_SALT_PREFIX}${roomId}`, iterations, 256);
    const encKey = await pbkdf2AesKey(password, `${CRYPTO.ENC_SALT_PREFIX}${roomId}`, iterations);
    return { authKeyHex: bytesToHex(authBytes), encKey, kdfIterations: iterations };
  }
  throw new Error('unsupported cryptoVersion');
}

export async function createAuthProof(authKeyHex, nonce, roomId) {
  assertCrypto();
  const key = await crypto.subtle.importKey('raw', hexToBytes(authKeyHex), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(`${nonce}:${roomId}`));
  return bytesToHex(new Uint8Array(sig));
}

export async function encryptText(encKey, roomId, cryptoVersion, text) {
  assertCrypto();
  const version = Number(cryptoVersion);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const params = { name: 'AES-GCM', iv };
  if (version === CRYPTO.V2) params.additionalData = encoder.encode(`${CRYPTO.V2_AAD_PREFIX}${roomId}`);
  const ctBuf = await crypto.subtle.encrypt(params, encKey, encoder.encode(String(text)));
  return JSON.stringify({ v: version, iv: bytesToB64(iv), ct: bytesToB64(new Uint8Array(ctBuf)) });
}

export async function decryptText(encKey, roomId, cryptoVersion, payload) {
  if (!encKey || typeof payload !== 'string') return null;
  try {
    const parsed = JSON.parse(payload);
    const version = Number(cryptoVersion);
    if (!parsed || typeof parsed !== 'object' || parsed.v !== version || typeof parsed.iv !== 'string' || typeof parsed.ct !== 'string') return null;
    const params = { name: 'AES-GCM', iv: b64ToBytes(parsed.iv) };
    if (version === CRYPTO.V2) params.additionalData = encoder.encode(`${CRYPTO.V2_AAD_PREFIX}${roomId}`);
    const plain = await crypto.subtle.decrypt(params, encKey, b64ToBytes(parsed.ct));
    return decoder.decode(plain);
  } catch (_) {
    return null;
  }
}
