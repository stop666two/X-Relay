import { ROUTES } from './protocol.js';

export class ApiError extends Error {
  constructor(status, code, message) {
    super(message || code || 'Request failed');
    this.name = 'ApiError';
    this.status = status;
    this.code = code || 'HTTP_ERROR';
  }
}

async function request(method, path, body) {
  const headers = { Accept: 'application/json' };
  const init = { method, headers, credentials: 'same-origin' };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch (err) {
    throw new ApiError(0, 'NETWORK_ERROR', err.message);
  }
  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch (_) { data = null; }
  }
  if (!res.ok) {
    const err = data && data.error ? data.error : {};
    throw new ApiError(res.status, err.code || 'HTTP_ERROR', err.message || `HTTP ${res.status}`);
  }
  return data;
}

export const api = {
  getRooms() {
    return request('GET', ROUTES.API_ROOMS);
  },
  createRoom(payload) {
    return request('POST', ROUTES.API_ROOMS, payload);
  },
  deleteRoom(roomId, deletionPassword) {
    return request('DELETE', `${ROUTES.API_ROOMS}/${encodeURIComponent(roomId)}`, { deletionPassword });
  },
  clearRoom(roomId, deletionPassword) {
    const body = deletionPassword === undefined ? {} : { deletionPassword };
    return request('POST', `${ROUTES.API_ROOMS}/${encodeURIComponent(roomId)}/clear`, body);
  },
  health() {
    return request('GET', ROUTES.HEALTH);
  },
};
