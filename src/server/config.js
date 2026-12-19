import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_ICE_SERVERS, DEFAULT_PORT, LIMITS } from '../../www/js/protocol.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function fail(message) {
  throw new Error(`[config] ${message}`);
}

function parsePort(raw, source) {
  if (raw === undefined || raw === null || raw === '') return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0 || value > 65535) fail(`invalid ${source}: ${raw}`);
  return value;
}

function parseBoolean(raw) {
  return raw === '1' || raw === 'true';
}

function validateIceServers(value) {
  if (!Array.isArray(value) || value.length === 0) fail('XRELAY_ICE_SERVERS must be a non-empty JSON array');
  if (value.length > 20) fail('XRELAY_ICE_SERVERS supports at most 20 entries');
  return value.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`XRELAY_ICE_SERVERS[${index}] must be an object`);
    const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
    if (urls.length === 0 || urls.some(u => typeof u !== 'string' || !/^(stun|stuns|turn|turns):/i.test(u.trim()))) {
      fail(`XRELAY_ICE_SERVERS[${index}].urls must contain stun:/stuns:/turn:/turns: URLs`);
    }
    const out = { urls: Array.isArray(entry.urls) ? urls.map(u => u.trim()) : urls[0].trim() };
    if (entry.username !== undefined) {
      if (typeof entry.username !== 'string' || entry.username.length > 256) fail(`XRELAY_ICE_SERVERS[${index}].username is invalid`);
      out.username = entry.username;
    }
    if (entry.credential !== undefined) {
      if (typeof entry.credential !== 'string' || entry.credential.length > 256) fail(`XRELAY_ICE_SERVERS[${index}].credential is invalid`);
      out.credential = entry.credential;
    }
    return out;
  });
}

function loadTls(env, root) {
  const certPath = env.XRELAY_TLS_CERT;
  const keyPath = env.XRELAY_TLS_KEY;
  if (!certPath && !keyPath) return null;
  if (!certPath || !keyPath) fail('XRELAY_TLS_CERT and XRELAY_TLS_KEY must be provided together');
  const resolvePath = p => (path.isAbsolute(p) ? p : path.resolve(root, p));
  try {
    return { cert: fs.readFileSync(resolvePath(certPath)), key: fs.readFileSync(resolvePath(keyPath)) };
  } catch (err) {
    fail(`unable to read TLS files: ${err.message}`);
  }
}

export function loadConfig(env = process.env, argv = process.argv.slice(2)) {
  const root = ROOT;
  const port = parsePort(argv[0], 'port argument') ?? parsePort(env.XRELAY_PORT, 'XRELAY_PORT') ?? DEFAULT_PORT;
  const host = env.XRELAY_HOST || '0.0.0.0';
  const dbRaw = env.XRELAY_DB_PATH || 'xrelay.db';
  const dbPath = dbRaw === ':memory:' ? ':memory:' : path.resolve(root, dbRaw);
  const roomConfigPath = path.resolve(root, env.XRELAY_ROOM_CONFIG || 'room_pwd.json');
  const trustProxy = parseBoolean(env.XRELAY_TRUST_PROXY);
  const publicChannel = env.XRELAY_PUBLIC_CHANNEL || 'local';
  if (!['off', 'local', 'on'].includes(publicChannel)) fail('XRELAY_PUBLIC_CHANNEL must be off, local, or on');

  let iceServers = structuredClone(DEFAULT_ICE_SERVERS);
  if (env.XRELAY_ICE_SERVERS) {
    let parsed;
    try {
      parsed = JSON.parse(env.XRELAY_ICE_SERVERS);
    } catch {
      fail('XRELAY_ICE_SERVERS is not valid JSON');
    }
    iceServers = validateIceServers(parsed);
  }

  const tls = loadTls(env, root);
  const hsts = parseBoolean(env.XRELAY_HSTS) || Boolean(tls);

  const limits = {
    api: {
      createRoom: { windowMs: 10 * 60 * 1000, max: 20 },
      listRooms: { windowMs: 60 * 1000, max: 120 },
      deleteRoom: { windowMs: 15 * 60 * 1000, max: 10 },
      clearRoom: { windowMs: 60 * 1000, max: 10 },
      wsConnect: { windowMs: 60 * 1000, max: 30 },
    },
    maxWsPerIp: 20,
    maxWsTotal: 200,
    wsMessageBytes: LIMITS.WS_MESSAGE_BYTES,
    bodyBytes: LIMITS.HTTP_BODY_BYTES,
    ws: {
      globalPerSec: 100,
      unauthPerSec: 5,
      chat: { windowMs: 1000, max: 20 },
      mutations: { windowMs: 1000, max: 5 },
      typing: { windowMs: 1000, max: 5 },
      profile: { windowMs: 1000, max: 2 },
      signal: { windowMs: 1000, max: 50 },
    },
  };

  return {
    port,
    host,
    root,
    dbPath,
    roomConfigPath,
    trustProxy,
    publicChannel,
    tls,
    iceServers,
    hsts,
    limits,
  };
}
