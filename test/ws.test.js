import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TestWs,
  api,
  createRoom,
  sleep,
  startTestApp,
  uniqueClientId,
} from './helpers.js';
import { R, S, makeRoomId, randomHex } from '../www/js/protocol.js';
import { createAuthProof, deriveKeys } from '../www/js/crypto.js';
import { legacyAuthKey } from '../src/server/auth.js';

async function joinPublic(t, roomId) {
  const ws = await TestWs.connect(t.wsUrl, { origin: t.baseUrl });
  ws.send(R.HELLO, { roomId });
  const reg = await ws.waitFor(S.REG);
  const info = await ws.waitFor(S.ROOM_INFO);
  const joined = await ws.waitFor(S.JOINED);
  const history = await ws.waitFor(S.CHAT_HISTORY);
  assert.equal(reg.data.id, joined.data.id);
  assert.ok(Array.isArray(info.data.users));
  assert.ok(Array.isArray(history.data.messages));
  ws.drain();
  return { ws, id: reg.data.id, reg: reg.data };
}

test('public room WebSocket registration sends REG, ROOM_INFO, JOINED, CHAT_HISTORY in order', async () => {
  const t = await startTestApp();
  try {
    const { roomId } = await createRoom(t.baseUrl, { name: 'Public WS' });
    const ws = await TestWs.connect(t.wsUrl, { origin: t.baseUrl });
    ws.send(R.HELLO, { roomId });
    const reg = await ws.waitFor(S.REG);
    const info = await ws.waitFor(S.ROOM_INFO);
    const joined = await ws.waitFor(S.JOINED);
    const history = await ws.waitFor(S.CHAT_HISTORY);
    assert.equal(reg.data.roomId, roomId);
    assert.equal(reg.data.isPublic, true);
    assert.equal(reg.data.cryptoVersion, 0);
    assert.ok(Array.isArray(info.data.users));
    assert.equal(joined.data.id, reg.data.id);
    assert.deepEqual(history.data.messages, []);
    assert.ok(ws.messages.length === 0);
    await ws.close();
  } finally {
    await t.close();
  }
});

test('v2 encrypted room challenges, rejects bad proof, then registers', async () => {
  const t = await startTestApp();
  try {
    const { roomId } = await createRoom(t.baseUrl, { name: '加密 WS', password: 'secret-pass' });
    const ws = await TestWs.connect(t.wsUrl, { origin: t.baseUrl });
    ws.send(R.HELLO, { roomId });
    const challenge = await ws.waitFor(S.AUTH_CHALLENGE);
    assert.equal(challenge.data.roomId, roomId);
    assert.equal(challenge.data.cryptoVersion, 2);
    assert.equal(challenge.data.kdfIterations, 600000);
    assert.match(challenge.data.nonce, /^[0-9a-f]{32}$/);

    ws.send(R.AUTH, { proof: '0'.repeat(64) });
    const authError = await ws.waitFor(S.AUTH_ERROR);
    assert.equal(authError.data.code, 'bad_password');
    assert.equal(authError.data.attemptsLeft, 4);

    ws.send(R.HELLO, { roomId });
    const challenge2 = await ws.waitFor(S.AUTH_CHALLENGE);
    assert.notEqual(challenge2.data.nonce, challenge.data.nonce);
    const keys = await deriveKeys('secret-pass', roomId, { cryptoVersion: 2, kdfIterations: 600000 });
    const proof = await createAuthProof(keys.authKeyHex, challenge2.data.nonce, roomId);
    ws.send(R.AUTH, { proof });
    const reg = await ws.waitFor(S.REG);
    assert.equal(reg.data.roomId, roomId);
    assert.equal(reg.data.cryptoVersion, 2);
    assert.equal(reg.data.isPublic, false);
    assert.match(reg.data.resumeToken, /^[0-9a-f]{32}$/);
    await ws.close();
  } finally {
    await t.close();
  }
});

test('legacy v1 encrypted room still authenticates with v1 derivation', async () => {
  const t = await startTestApp();
  try {
    const roomId = 'legacy-room-1';
    t.app.ctx.repo.createRoom({
      roomKey: roomId,
      name: 'Legacy Room',
      passwordVerifier: legacyAuthKey('old-pass', roomId),
      cryptoVersion: 1,
      kdfIterations: 100000,
      deletionVerifier: 'unused',
      visible: true,
    });
    const ws = await TestWs.connect(t.wsUrl, { origin: t.baseUrl });
    ws.send(R.HELLO, { roomId });
    const challenge = await ws.waitFor(S.AUTH_CHALLENGE);
    assert.equal(challenge.data.cryptoVersion, 1);
    assert.equal(challenge.data.kdfIterations, 100000);
    const keys = await deriveKeys('old-pass', roomId, { cryptoVersion: 1, kdfIterations: 100000 });
    const proof = await createAuthProof(keys.authKeyHex, challenge.data.nonce, roomId);
    ws.send(R.AUTH, { proof });
    const reg = await ws.waitFor(S.REG);
    assert.equal(reg.data.roomId, roomId);
    assert.equal(reg.data.cryptoVersion, 1);
    await ws.close();
  } finally {
    await t.close();
  }
});

test('identity binding, edit/delete/restore, cross-room reply and malformed frames', async () => {
  const t = await startTestApp();
  try {
    const { roomId } = await createRoom(t.baseUrl, { name: 'Binding Room' });
    const a = await joinPublic(t, roomId);
    const b = await joinPublic(t, roomId);
    a.ws.drain();
    b.ws.drain();

    const clientId = uniqueClientId();
    a.ws.send(R.CHAT_MSG, { text: 'hello', clientId });
    const ack = await a.ws.waitFor(S.CHAT_MSG_ACK);
    const msgId = ack.data.msgId;
    const received = await b.ws.waitFor(S.CHAT_MSG);
    assert.equal(received.data.msgId, msgId);
    assert.equal(received.data.uid, a.id);

    // B cannot edit A's message even when spoofing uid in payload.
    b.ws.send(R.CHAT_EDIT, { uid: a.id, msgId, text: 'hacked' });
    const forbiddenEdit = await b.ws.waitFor(S.ERROR, m => m.data.ref?.msgId === msgId);
    assert.equal(forbiddenEdit.data.code, 'FORBIDDEN');
    await sleep(80);
    assert.equal(a.ws.messages.some(m => m.type === S.CHAT_EDIT), false);

    // B cannot edit or delete A's message; A can edit and both see the broadcast.
    b.ws.send(R.CHAT_DELETE, { uid: a.id, msgId });
    const forbiddenDelete = await b.ws.waitFor(S.ERROR, m => m.data.ref?.type === 'delete' && m.data.ref?.msgId === msgId);
    assert.equal(forbiddenDelete.data.code, 'FORBIDDEN');

    a.ws.send(R.CHAT_EDIT, { msgId, text: 'edited by A' });
    const [editA, editB] = await Promise.all([a.ws.waitFor(S.CHAT_EDIT), b.ws.waitFor(S.CHAT_EDIT)]);
    assert.equal(editA.data.text, 'edited by A');
    assert.equal(editB.data.msgId, msgId);
    assert.equal(editA.data.uid, a.id);

    // Nickname identity is socket-bound.
    b.ws.send(R.NICKNAME, { uid: a.id, nickname: 'Bob' });
    const nickB = await b.ws.waitFor(S.NICKNAME);
    assert.equal(nickB.data.id, b.id);
    assert.equal(nickB.data.nickname, 'Bob');
    const nickAseen = await a.ws.waitFor(S.NICKNAME);
    assert.equal(nickAseen.data.id, b.id);

    // Signaling sender id comes from the socket, not payload.
    b.ws.send(R.CANDIDATE, { uid: a.id, targetId: a.id, candidate: { candidate: 'fake' } });
    const cand = await a.ws.waitFor(S.CANDIDATE);
    assert.equal(cand.data.fromId, b.id);

    // Delete + restore within undo window broadcasts both events.
    a.ws.send(R.CHAT_DELETE, { msgId });
    const [delA, delB] = await Promise.all([a.ws.waitFor(S.CHAT_DELETE), b.ws.waitFor(S.CHAT_DELETE)]);
    assert.equal(delA.data.msgId, msgId);
    assert.equal(delB.data.msgId, msgId);
    a.ws.send(R.CHAT_RESTORE, { msgId });
    const restored = await b.ws.waitFor(S.CHAT_RESTORE);
    assert.equal(restored.data.message.msgId, msgId);
    assert.equal(restored.data.message.text, 'edited by A');
    const restoredA = await a.ws.waitFor(S.CHAT_RESTORE);
    assert.equal(restoredA.data.message.msgId, msgId);

    // Restore after the 5s window fails (simulate an older deletion directly in the repository).
    t.app.ctx.repo.deleteMessage(roomId, msgId, a.id, Date.now() - 6000);
    a.ws.send(R.CHAT_RESTORE, { msgId });
    const expired = await a.ws.waitFor(S.ERROR, m => m.data.ref?.type === 'restore' && m.data.ref?.msgId === msgId);
    assert.equal(expired.data.code, 'UNDO_EXPIRED');

    // replyTo referencing another room is stored as null.
    const otherMsg = t.app.ctx.repo.addMessage({ roomKey: 'other-room', uid: 'x', text: 'other', nickname: 'X', ts: Date.now() });
    const replyClientId = uniqueClientId();
    a.ws.send(R.CHAT_MSG, { text: 'with reply', replyTo: otherMsg.msgId, clientId: replyClientId });
    const ack2 = await a.ws.waitFor(S.CHAT_MSG_ACK, m => m.data.clientId === replyClientId);
    assert.ok(ack2.data.msgId);
    const msgWithReply = await b.ws.waitFor(S.CHAT_MSG, m => m.data.text === 'with reply');
    assert.equal(msgWithReply.data.replyTo, null);

    // Malformed frames and missing data must not crash the server.
    b.ws.sendRaw('{not json');
    b.ws.send(R.TYPING, undefined);
    b.ws.send('9998', {});
    b.ws.send(R.CHAT_MSG, { text: '', clientId: uniqueClientId() });
    const badMsg = await b.ws.waitFor(S.ERROR, m => m.data.ref?.type === 'chat');
    assert.equal(badMsg.data.code, 'INVALID');
    const pingClientId = uniqueClientId();
    b.ws.send(R.CHAT_MSG, { text: 'still alive', clientId: pingClientId });
    await b.ws.waitFor(S.CHAT_MSG_ACK, m => m.data.clientId === pingClientId);
    const health = await api(t.baseUrl, '/healthz');
    assert.equal(health.status, 200);

    // Oversized payload closes only that connection; server stays healthy.
    const c = await TestWs.connect(t.wsUrl, { origin: t.baseUrl });
    c.sendRaw(JSON.stringify({ type: R.HELLO, data: { roomId, pad: 'x'.repeat(70000) } }));
    const closed = await Promise.race([c.closed, sleep(1500).then(() => null)]);
    assert.ok(closed, 'oversized connection should close');
    const health2 = await api(t.baseUrl, '/healthz');
    assert.equal(health2.status, 200);

    await a.ws.close();
    await b.ws.close();
    await c.close();
  } finally {
    await t.close();
  }
});

test('origin checks, path checks and resume token uid reuse', async () => {
  const t = await startTestApp();
  try {
    const { roomId } = await createRoom(t.baseUrl, { name: 'Resume Room' });
    await assert.rejects(() => TestWs.connect(t.wsUrl, { origin: 'http://evil.test' }));
    await assert.rejects(() => TestWs.connect(t.wsUrl, { origin: null }));
    await assert.rejects(() => TestWs.connect(`ws://127.0.0.1:${t.port}/not-ws`, { origin: t.baseUrl }));

    const first = await TestWs.connect(t.wsUrl, { origin: t.baseUrl });
    first.send(R.HELLO, { roomId });
    const reg1 = (await first.waitFor(S.REG)).data;
    await first.close();

    const second = await TestWs.connect(t.wsUrl, { origin: t.baseUrl });
    second.send(R.HELLO, { roomId, resumeToken: reg1.resumeToken });
    const reg2 = (await second.waitFor(S.REG)).data;
    assert.equal(reg2.id, reg1.id);
    assert.notEqual(reg2.resumeToken, reg1.resumeToken);
    await second.close();

    // Unknown room gets a terminal auth error.
    const unknown = await TestWs.connect(t.wsUrl, { origin: t.baseUrl });
    unknown.send(R.HELLO, { roomId: makeRoomId('missing') });
    const err = await unknown.waitFor(S.AUTH_ERROR);
    assert.equal(err.data.code, 'not_found');
    await unknown.close();

    // Public channel disabled by config returns public_unavailable.
    t.cfg.publicChannel = 'off';
    const pub = await TestWs.connect(t.wsUrl, { origin: t.baseUrl });
    pub.send(R.HELLO, { roomId: null });
    const pubErr = await pub.waitFor(S.AUTH_ERROR);
    assert.equal(pubErr.data.code, 'public_unavailable');
    await pub.close();
  } finally {
    await t.close();
  }
});
