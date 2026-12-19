import test from 'node:test';
import assert from 'node:assert/strict';
import { api, createRoom, startTestApp } from './helpers.js';
import { makeRoomId } from '../www/js/protocol.js';

test('security headers, API errors, origin protection and static path safety', async () => {
  const t = await startTestApp();
  try {
    const root = await api(t.baseUrl, '/');
    assert.equal(root.status, 200);
    assert.match(root.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(root.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(root.headers.get('x-frame-options'), 'DENY');
    assert.equal(root.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(root.headers.get('cache-control'), 'no-store');

    const missing = await api(t.baseUrl, '/api/nope');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.error.code, 'NOT_FOUND');

    const badOrigin = await api(t.baseUrl, '/api/rooms', {
      method: 'POST',
      headers: { Origin: 'http://evil.test', 'Content-Type': 'application/json' },
      rawBody: '{}',
    });
    assert.equal(badOrigin.status, 403);

    const badType = await api(t.baseUrl, '/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      rawBody: JSON.stringify({}),
    });
    assert.equal(badType.status, 415);

    const huge = await api(t.baseUrl, '/api/rooms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      rawBody: JSON.stringify({ name: 'x'.repeat(20000) }),
    });
    assert.equal(huge.status, 413);

    const exportRes = await api(t.baseUrl, '/api/rooms/x/export');
    assert.equal(exportRes.status, 404);

    const nul = await api(t.baseUrl, '/a%00b');
    assert.ok([400, 404].includes(nul.status));
    const health = await api(t.baseUrl, '/healthz');
    assert.equal(health.status, 200);
    assert.deepEqual(health.json, { ok: true });

    const redirect = await fetch(t.baseUrl + '/lobby.html', { redirect: 'manual' });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get('location'), '/');
  } finally {
    await t.close();
  }
});

test('room create/list/delete and public channel gating', async () => {
  const t = await startTestApp();
  try {
    const pub = await createRoom(t.baseUrl, { name: 'Public One' });
    assert.equal(pub.res.status, 201);
    assert.equal(pub.res.json.room.encrypted, false);
    assert.equal(JSON.stringify(pub.res.json).includes('deletionPassword'), false);
    assert.equal(JSON.stringify(pub.res.json).includes('passwordVerifier'), false);

    const enc = await createRoom(t.baseUrl, { name: '加密 房间', password: 'secret' });
    assert.equal(enc.res.status, 201);
    assert.equal(enc.res.json.room.encrypted, true);
    assert.equal(enc.res.json.room.cryptoVersion, 2);

    const list = await api(t.baseUrl, '/api/rooms');
    assert.equal(list.status, 200);
    assert.equal(list.json.publicChannel, true);
    assert.equal(list.json.rooms.length, 2);
    assert.ok(list.json.rooms.some(r => r.id === pub.roomId && r.encrypted === false));
    const encItem = list.json.rooms.find(r => r.id === enc.roomId);
    assert.equal(encItem.encrypted, true);
    assert.equal(encItem.cryptoVersion, 2);

    const conflict = await createRoom(t.baseUrl, { name: 'Public One', roomId: pub.roomId });
    assert.equal(conflict.res.status, 409);

    const wrongDel = await api(t.baseUrl, `/api/rooms/${encodeURIComponent(pub.roomId)}`, {
      method: 'DELETE',
      body: { deletionPassword: 'wrong' },
    });
    assert.equal(wrongDel.status, 403);
    const del = await api(t.baseUrl, `/api/rooms/${encodeURIComponent(pub.roomId)}`, {
      method: 'DELETE',
      body: { deletionPassword: 'delete-pass' },
    });
    assert.equal(del.status, 200);
    assert.equal(del.json.ok, true);
    const missingDel = await api(t.baseUrl, `/api/rooms/${encodeURIComponent(pub.roomId)}`, {
      method: 'DELETE',
      body: { deletionPassword: 'delete-pass' },
    });
    assert.equal(missingDel.status, 403);

    const clearInternal = await api(t.baseUrl, '/api/rooms/internal/clear', { method: 'POST', body: {} });
    assert.equal(clearInternal.status, 200);
    t.cfg.publicChannel = 'off';
    const denied = await api(t.baseUrl, '/api/rooms/internal/clear', { method: 'POST', body: {} });
    assert.equal(denied.status, 403);
    const listOff = await api(t.baseUrl, '/api/rooms');
    assert.equal(listOff.json.publicChannel, false);
  } finally {
    await t.close();
  }
});

test('proxy headers, public channel local policy and create rate limit', async () => {
  const proxy = await startTestApp({
    env: { XRELAY_TRUST_PROXY: '1', XRELAY_PUBLIC_CHANNEL: 'local' },
  });
  try {
    const pubIp = await api(proxy.baseUrl, '/api/rooms', { headers: { 'X-Forwarded-For': '203.0.113.9' } });
    assert.equal(pubIp.json.publicChannel, false);
    const lanIp = await api(proxy.baseUrl, '/api/rooms', { headers: { 'X-Forwarded-For': '192.168.1.5' } });
    assert.equal(lanIp.json.publicChannel, true);
    const spoofedRemote = await api(proxy.baseUrl, '/api/rooms', { headers: { 'X-Forwarded-For': '10.0.0.1, 203.0.113.9' } });
    assert.equal(spoofedRemote.json.publicChannel, false);
  } finally {
    await proxy.close();
  }

  const untrusted = await startTestApp({
    env: { XRELAY_TRUST_PROXY: '0', XRELAY_PUBLIC_CHANNEL: 'local' },
  });
  try {
    const proxied = await api(untrusted.baseUrl, '/api/rooms', { headers: { 'X-Forwarded-For': '192.168.1.5' } });
    assert.equal(proxied.json.publicChannel, false);
  } finally {
    await untrusted.close();
  }

  const limited = await startTestApp({
    configure(cfg) { cfg.limits.api.createRoom = { windowMs: 60000, max: 2 }; },
  });
  try {
    for (let i = 0; i < 2; i++) {
      const r = await createRoom(limited.baseUrl, { name: `Limit ${i}` });
      assert.equal(r.res.status, 201);
    }
    const third = await createRoom(limited.baseUrl, { name: 'Limit 3' });
    assert.equal(third.res.status, 429);
    assert.equal(third.res.json.error.code, 'RATE_LIMITED');
    assert.ok(third.res.headers.get('retry-after'));
  } finally {
    await limited.close();
  }
});
