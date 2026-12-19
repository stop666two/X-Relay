import { LIMITS } from '../../www/js/protocol.js';

export function normalizeIp(ip) {
  let value = String(ip || '').trim();
  if (!value) return 'unknown';
  const zone = value.indexOf('%');
  if (zone !== -1) value = value.slice(0, zone);
  if (value.toLowerCase().startsWith('::ffff:')) value = value.slice(7);
  return value;
}

export function isLoopback(ip) {
  const value = normalizeIp(ip).toLowerCase();
  return value === '::1' || value === '127.0.0.1' || value.startsWith('127.');
}

export function isPrivateIp(ip) {
  const value = normalizeIp(ip).toLowerCase();
  if (value.startsWith('10.')) return true;
  if (value.startsWith('172.')) {
    const second = Number(value.split('.')[1]);
    if (Number.isInteger(second) && second >= 16 && second <= 31) return true;
  }
  if (value.startsWith('192.168.')) return true;
  if (value.startsWith('127.')) return true;
  if (value === '::1') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(value)) return true;
  if (value.startsWith('fe80:')) return true;
  if (value.startsWith('169.254.')) return true;
  return false;
}

export function resolveClient(req, config) {
  const remote = normalizeIp(req.socket?.remoteAddress || 'unknown');
  let ip = remote;
  let proxied = false;
  const header = req.headers?.['x-forwarded-for'];
  const hasXff = typeof header === 'string' && header.trim() !== '';
  if (hasXff) {
    if (config.trustProxy && isLoopback(remote)) {
      const parts = header.split(',').map(part => normalizeIp(part)).filter(part => part && part !== 'unknown');
      if (parts.length > 0) {
        ip = parts[parts.length - 1];
        proxied = true;
      }
    } else if (config.trustProxy) {
      proxied = true; // proxy header from a non-loopback socket is not trusted
    } else {
      proxied = true; // untrusted proxy header present: fail closed for local-only access
    }
  }
  return { ip, proxied };
}

export function canAccessPublicChannel(client, config) {
  if (config.publicChannel === 'on') return true;
  if (config.publicChannel === 'off') return false;
  return isPrivateIp(client.ip) && (config.trustProxy || !client.proxied);
}

export function sameOriginCheck(req, { requireOrigin = false } = {}) {
  const origin = req.headers?.origin;
  const fetchSite = String(req.headers?.['sec-fetch-site'] || '').toLowerCase();
  if (fetchSite === 'cross-site') return false;
  if (!origin) return !requireOrigin;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = String(req.headers?.host || '').trim().toLowerCase();
    return !!host && parsed.host.toLowerCase() === host;
  } catch (_) {
    return false;
  }
}

const CONTROL_AND_INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;

export function sanitizeDisplayName(raw, max = LIMITS.MAX_NICKNAME_CHARS) {
  const clean = String(raw ?? '')
    .normalize('NFC')
    .replace(CONTROL_AND_INVISIBLE, '')
    .replace(/\s+/g, ' ')
    .trim();
  return [...clean].slice(0, max).join('');
}

export function sanitizeDevice(raw) {
  return sanitizeDisplayName(raw, LIMITS.MAX_DEVICE_CHARS);
}

export function normalizeRoomName(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.normalize('NFC').replace(CONTROL_AND_INVISIBLE, '').replace(/\s+/g, ' ').trim();
  const length = [...clean].length;
  if (length < 1 || length > LIMITS.MAX_NAME_CHARS) return null;
  return clean;
}

export function validateDeletionPassword(raw) {
  if (typeof raw !== 'string') return null;
  const length = [...raw].length;
  if (length < 1 || length > LIMITS.MAX_DELETION_PASSWORD_CHARS) return null;
  if (/[\u0000-\u001f\u007f-\u009f]/.test(raw)) return null;
  return raw;
}
