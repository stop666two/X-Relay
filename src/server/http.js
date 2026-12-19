import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { CRYPTO, INTERNAL_ROOM_ID, LIMITS, ROUTES, S, validateRoomId, roomIdMatchesName } from '../../www/js/protocol.js';
import { createLimiter } from './rate-limit.js';
import {
  resolveClient,
  canAccessPublicChannel,
  sameOriginCheck,
  normalizeRoomName,
  validateDeletionPassword,
} from './net.js';
import { hashDeletionPassword, verifyDeletionPassword } from './auth.js';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

const TEXT_EXT = new Set(['.html', '.js', '.mjs', '.css', '.svg', '.json', '.txt']);
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; font-src 'self'; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";

export class HttpError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function securityHeaders(config) {
  const headers = {
    'Content-Security-Policy': CSP,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
  };
  if (config.hsts) headers['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  return headers;
}

function safeDecodeSegment(raw) {
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded.includes('\0')) throw new Error('nul');
    return decoded;
  } catch (_) {
    throw new HttpError(400, 'BAD_REQUEST', 'Invalid URL encoding');
  }
}

function splitUrl(rawUrl) {
  const value = rawUrl || '/';
  const q = value.indexOf('?');
  const pathname = q === -1 ? value : value.slice(0, q);
  return pathname || '/';
}

export function createHttpHandler(ctx) {
  const { config, repo, auth, rooms, logger = console } = ctx;
  const wwwRoot = path.resolve(config.root, 'www');
  const baseHeaders = securityHeaders(config);

  const limiters = {
    createRoom: createLimiter(config.limits.api.createRoom),
    listRooms: createLimiter(config.limits.api.listRooms),
    deleteRoom: createLimiter(config.limits.api.deleteRoom),
    clearRoom: createLimiter(config.limits.api.clearRoom),
  };

  function applyHeaders(res, extra = {}) {
    for (const [key, value] of Object.entries(baseHeaders)) res.setHeader(key, value);
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) continue;
      res.setHeader(key, value);
    }
  }

  function sendJson(res, status, data, headers = {}) {
    const body = JSON.stringify(data);
    applyHeaders(res, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': Buffer.byteLength(body),
      ...headers,
    });
    res.writeHead(status);
    res.end(body);
  }

  function sendError(res, status, code, message, headers = {}) {
    sendJson(res, status, { error: { code, message } }, headers);
  }

  function enforceRate(limiter, key, res) {
    if (limiter.take(key)) return true;
    const seconds = Math.max(1, Math.ceil(limiter.retryAfterMs(key) / 1000));
    sendError(res, 429, 'RATE_LIMITED', 'Too many requests', { 'Retry-After': String(seconds) });
    return false;
  }

  function rejectCrossOrigin(req, res) {
    if (sameOriginCheck(req, { requireOrigin: false })) return false;
    sendError(res, 403, 'FORBIDDEN', 'Cross-origin request rejected');
    return true;
  }

  function readJsonBody(req, maxBytes = LIMITS.HTTP_BODY_BYTES) {
    const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      req.resume();
      return Promise.reject(new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json'));
    }
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return Promise.reject(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large'));
    }
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      let settled = false;
      const fail = err => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      req.on('data', chunk => {
        if (settled) return;
        size += chunk.length;
        if (size > maxBytes) {
          req.resume();
          fail(new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (settled) return;
        settled = true;
        try {
          const text = Buffer.concat(chunks).toString('utf8');
          const parsed = JSON.parse(text);
          resolve(parsed);
        } catch (_) {
          reject(new HttpError(400, 'BAD_REQUEST', 'Invalid JSON body'));
        }
      });
      req.on('error', err => fail(new HttpError(400, 'BAD_REQUEST', err.message)));
    });
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  async function handleApi(req, res, pathname, client) {
    const method = req.method || 'GET';
    const rawSegments = pathname.split('/').filter(Boolean);
    // rawSegments[0] === 'api'
    const segments = rawSegments.map((seg, index) => (index === 0 ? seg : safeDecodeSegment(seg)));

    if (segments.length === 2 && segments[1] === 'rooms') {
      if (method === 'GET') {
        if (!enforceRate(limiters.listRooms, client.ip, res)) return;
        return sendJson(res, 200, {
          rooms: rooms.getRoomList(),
          publicChannel: canAccessPublicChannel(client, config),
        });
      }
      if (method === 'POST') {
        if (rejectCrossOrigin(req, res)) return;
        if (!enforceRate(limiters.createRoom, client.ip, res)) return;
        const body = await readJsonBody(req, config.limits.bodyBytes);
        if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', 'Body must be an object');
        const name = normalizeRoomName(body.name);
        if (!name) throw new HttpError(400, 'BAD_REQUEST', 'Invalid room name');
        if (typeof body.roomId !== 'string' || !roomIdMatchesName(body.roomId, name)) {
          throw new HttpError(400, 'BAD_REQUEST', 'Invalid roomId');
        }
        const deletionPassword = validateDeletionPassword(body.deletionPassword);
        if (deletionPassword === null) throw new HttpError(400, 'BAD_REQUEST', 'Invalid deletion password');
        if (body.visibleInLobby !== undefined && typeof body.visibleInLobby !== 'boolean') {
          throw new HttpError(400, 'BAD_REQUEST', 'visibleInLobby must be boolean');
        }
        let cryptoVersion = 0;
        let kdfIterations = 0;
        let passwordVerifier = '';
        if (typeof body.passwordVerifier !== 'string') throw new HttpError(400, 'BAD_REQUEST', 'Invalid passwordVerifier');
        if (body.passwordVerifier !== '') {
          if (!/^[0-9a-f]{64}$/.test(body.passwordVerifier)) throw new HttpError(400, 'BAD_REQUEST', 'Invalid passwordVerifier');
          if (body.cryptoVersion !== CRYPTO.V2 || body.kdfIterations !== CRYPTO.V2_KDF_ITERATIONS) {
            throw new HttpError(400, 'BAD_REQUEST', 'Unsupported crypto parameters');
          }
          cryptoVersion = CRYPTO.V2;
          kdfIterations = CRYPTO.V2_KDF_ITERATIONS;
          passwordVerifier = body.passwordVerifier;
        } else {
          if (body.cryptoVersion !== undefined && body.cryptoVersion !== 0) throw new HttpError(400, 'BAD_REQUEST', 'Unsupported crypto parameters');
          if (body.kdfIterations !== undefined && body.kdfIterations !== 0) throw new HttpError(400, 'BAD_REQUEST', 'Unsupported crypto parameters');
        }
        const visible = body.visibleInLobby !== false;
        const deletionVerifier = hashDeletionPassword(deletionPassword, body.roomId);
        try {
          repo.createRoom({
            roomKey: body.roomId,
            name,
            passwordVerifier,
            cryptoVersion,
            kdfIterations,
            deletionVerifier,
            visible,
            createdBy: 'web',
          });
        } catch (err) {
          if (err.code === 'ROOM_EXISTS') throw new HttpError(409, 'CONFLICT', 'Room already exists');
          throw err;
        }
        return sendJson(res, 201, {
          room: {
            id: body.roomId,
            name,
            encrypted: !!passwordVerifier,
            cryptoVersion,
            kdfIterations,
            visible,
          },
        });
      }
      sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method Not Allowed', { Allow: 'GET, POST' });
      return;
    }

    if (segments.length === 3 && segments[1] === 'rooms') {
      const key = segments[2];
      if (!validateRoomId(key, { forCreate: false })) throw new HttpError(400, 'BAD_REQUEST', 'Invalid room id');
      if (method !== 'DELETE') {
        sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method Not Allowed', { Allow: 'DELETE' });
        return;
      }
      if (rejectCrossOrigin(req, res)) return;
      if (!enforceRate(limiters.deleteRoom, `${client.ip}|${key}`, res)) return;
      const body = await readJsonBody(req, config.limits.bodyBytes);
      const rawPassword = isPlainObject(body) ? body.deletionPassword : null;
      if (typeof rawPassword !== 'string') throw new HttpError(403, 'FORBIDDEN', 'Wrong deletion password');
      const room = repo.getRoom(key);
      if (!room || !verifyDeletionPassword(room.deletionPassword, rawPassword, key)) {
        throw new HttpError(403, 'FORBIDDEN', 'Wrong deletion password');
      }
      rooms.deleteRoom(key);
      return sendJson(res, 200, { ok: true });
    }

    if (segments.length === 4 && segments[1] === 'rooms' && segments[3] === 'clear') {
      const key = segments[2];
      if (method !== 'POST') {
        sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method Not Allowed', { Allow: 'POST' });
        return;
      }
      if (rejectCrossOrigin(req, res)) return;
      if (!enforceRate(limiters.clearRoom, client.ip, res)) return;
      if (key !== INTERNAL_ROOM_ID && !validateRoomId(key, { forCreate: false })) {
        throw new HttpError(400, 'BAD_REQUEST', 'Invalid room id');
      }
      const body = await readJsonBody(req, config.limits.bodyBytes);
      if (!isPlainObject(body)) throw new HttpError(400, 'BAD_REQUEST', 'Body must be an object');
      if (key === INTERNAL_ROOM_ID) {
        if (!canAccessPublicChannel(client, config)) throw new HttpError(403, 'FORBIDDEN', 'Public channel is not available');
      } else {
        const rawPassword = body.deletionPassword;
        if (typeof rawPassword !== 'string') throw new HttpError(403, 'FORBIDDEN', 'Wrong deletion password');
        const room = repo.getRoom(key);
        if (!room || !verifyDeletionPassword(room.deletionPassword, rawPassword, key)) {
          throw new HttpError(403, 'FORBIDDEN', 'Wrong deletion password');
        }
      }
      const cleared = rooms.clearMessages(key);
      return sendJson(res, 200, { cleared });
    }

    // Any other /api path, including removed export/stats endpoints.
    sendError(res, 404, 'NOT_FOUND', 'API endpoint not found');
  }

  function resolveNavigationOrAsset(pathname) {
    // Returns {kind:'redirect'|'spa'|'file'|'notfound', filePath?}
    if (pathname === '/lobby.html') return { kind: 'redirect', location: '/' };
    if (pathname === '/' || pathname === '/chat') return { kind: 'spa' };
    const rawSegments = pathname.split('/').filter(Boolean);
    if (rawSegments.length === 0) return { kind: 'spa' };
    const decodedSegments = rawSegments.map(raw => safeDecodeSegment(raw));
    for (const seg of decodedSegments) {
      if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || seg.includes('/') || seg.includes('\\') || seg.includes(':')) {
        return { kind: 'bad' };
      }
    }
    const joined = decodedSegments.join('/');
    const ext = path.extname(decodedSegments[decodedSegments.length - 1]);
    if (rawSegments.length === 1 && !ext && !pathname.endsWith('/')) {
      return { kind: 'spa' };
    }
    const resolved = path.resolve(wwwRoot, ...decodedSegments);
    if (resolved !== wwwRoot && !resolved.startsWith(wwwRoot + path.sep)) return { kind: 'bad' };
    return { kind: 'file', filePath: resolved, ext };
  }

  async function serveFile(req, res, filePath, { noStore = false } = {}) {
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch (_) {
      throw new HttpError(404, 'NOT_FOUND', 'Not Found');
    }
    if (!stat.isFile()) throw new HttpError(404, 'NOT_FOUND', 'Not Found');
    const ext = path.extname(filePath).toLowerCase();
    const mime = MIME[ext] || 'application/octet-stream';
    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    const cacheControl = noStore ? 'no-store' : 'no-cache';
    const headers = {
      'Content-Type': mime,
      'Cache-Control': cacheControl,
      ETag: etag,
    };
    if (noStore) delete headers.ETag;
    const inm = req.headers['if-none-match'];
    if (!noStore && inm && inm === etag) {
      applyHeaders(res, headers);
      res.writeHead(304);
      res.end();
      return;
    }
    const acceptGzip = /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
    const canGzip = TEXT_EXT.has(ext) && stat.size > 512;
    if (canGzip) headers.Vary = 'Accept-Encoding';
    if (canGzip && acceptGzip) headers['Content-Encoding'] = 'gzip';
    else headers['Content-Length'] = stat.size;
    applyHeaders(res, headers);
    res.writeHead(200);
    if ((req.method || 'GET') === 'HEAD') {
      res.end();
      return;
    }
    try {
      const fileStream = fs.createReadStream(filePath);
      if (canGzip && acceptGzip) await pipeline(fileStream, zlib.createGzip(), res);
      else await pipeline(fileStream, res);
    } catch (err) {
      logger.error?.(`[http] static stream error: ${err.message}`);
      if (!res.destroyed) res.destroy();
    }
  }

  async function handler(req, res) {
    const pathname = splitUrl(req.url);
    const client = resolveClient(req, config);
    const method = req.method || 'GET';
    try {
      if (pathname === ROUTES.HEALTH) {
        if (method !== 'GET' && method !== 'HEAD') {
          sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method Not Allowed', { Allow: 'GET, HEAD' });
          return;
        }
        return sendJson(res, 200, { ok: true });
      }
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        await handleApi(req, res, pathname, client);
        return;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        sendError(res, 405, 'METHOD_NOT_ALLOWED', 'Method Not Allowed', { Allow: 'GET, HEAD' });
        return;
      }
      const target = resolveNavigationOrAsset(pathname);
      if (target.kind === 'redirect') {
        applyHeaders(res, { Location: target.location, 'Cache-Control': 'no-store' });
        res.writeHead(302);
        res.end();
        return;
      }
      if (target.kind === 'bad') {
        sendError(res, 400, 'BAD_REQUEST', 'Invalid path');
        return;
      }
      if (target.kind === 'spa') {
        await serveFile(req, res, path.join(wwwRoot, 'index.html'), { noStore: true });
        return;
      }
      if (target.kind === 'file') {
        await serveFile(req, res, target.filePath);
        return;
      }
      sendError(res, 404, 'NOT_FOUND', 'Not Found');
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (err instanceof HttpError) {
        const headers = { ...(err.headers || {}) };
        if (err.status === 413 || err.status === 415) headers.Connection = 'close';
        sendError(res, err.status, err.code, err.message, headers);
        return;
      }
      logger.error?.(`[http] ${method} ${pathname} failed: ${err?.stack || err}`);
      sendError(res, 500, 'INTERNAL', 'Internal server error');
    }
  }

  handler.dispose = () => {
    for (const limiter of Object.values(limiters)) limiter.dispose();
  };

  return handler;
}
