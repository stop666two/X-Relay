import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createAuth,
  hashDeletionPassword,
  legacyAuthKey,
  legacySanitize,
  randomToken,
  verifyAuthProof,
  verifyDeletionPassword,
} from '../src/server/auth.js';
import { makeRoomId, validateRoomId } from '../www/js/protocol.js';

test('legacy auth/deletion vectors and constant-time proof verification', () => {
  const expectedAuth = crypto.createHmac('sha256', 'room-1')
    .update(crypto.createHash('sha256').update('pässwörd', 'utf8').digest('hex'), 'utf8')
    .digest('hex');
  assert.equal(legacyAuthKey('pässwörd', 'room-1'), expectedAuth);

  const expectedDeletion = crypto.createHmac('sha256', 'room-1').update('delete-me', 'utf8').digest('hex');
  assert.equal(hashDeletionPassword('delete-me', 'room-1'), expectedDeletion);
  assert.equal(verifyDeletionPassword(expectedDeletion, 'delete-me', 'room-1'), true);
  assert.equal(verifyDeletionPassword(expectedDeletion, 'wrong', 'room-1'), false);
  assert.equal(verifyDeletionPassword('not-hex', 'delete-me', 'room-1'), false);

  const legacyStored = hashDeletionPassword(legacySanitize(' <>"legacy-pass\' '), 'room-1');
  assert.equal(verifyDeletionPassword(legacyStored, ' <>"legacy-pass\' ', 'room-1'), true);
  assert.equal(legacySanitize(' <>"legacy-pass\' '), 'legacy-pass');

  const stored = 'a'.repeat(64);
  const nonce = 'b'.repeat(32);
  const proof = crypto.createHmac('sha256', Buffer.from(stored, 'hex')).update(`${nonce}:room-1`, 'utf8').digest('hex');
  assert.equal(verifyAuthProof(stored, nonce, 'room-1', proof), true);
  assert.equal(verifyAuthProof(stored, nonce, 'room-2', proof), false);
  assert.equal(verifyAuthProof(stored, nonce + 'x', 'room-1', proof), false);
  const tampered = (proof[0] === '0' ? '1' : '0') + proof.slice(1);
  assert.equal(verifyAuthProof(stored, nonce, 'room-1', tampered), false);
  assert.equal(verifyAuthProof('short', nonce, 'room-1', proof), false);
  assert.match(randomToken(16), /^[0-9a-f]{32}$/);
});

test('room ids are generated and validated consistently', () => {
  const id = makeRoomId('研发 测试!');
  assert.match(id, /^研发-测试-[0-9a-f]{32}$/);
  assert.equal(validateRoomId(id, { forCreate: true }), true);
  assert.equal(validateRoomId('legacy_Room-1', { forCreate: false }), true);
  assert.equal(validateRoomId('../evil', { forCreate: false }), false);
  assert.equal(validateRoomId(id, { forCreate: false }), true);
});

test('config watcher picks up room additions and ignores invalid edits', async () => {
  const dir = path.resolve('test/tmp');
  fs.mkdirSync(dir, { recursive: true });
  const configPath = path.join(dir, `room-watch-${process.pid}-${Date.now()}.json`);
  const logger = { error() {}, log() {} };
  const v1pwd = legacyAuthKey('watch-pass', 'watch-one');
  const v2pwd = crypto.pbkdf2Sync('watch-pass-2', 'x-relay:auth:watch-two', 600000, 32, 'sha256').toString('hex');
  fs.writeFileSync(configPath, JSON.stringify([{ roomId: 'watch-one', pwd: v1pwd }]));
  const auth = createAuth({ configPath, watch: true, logger });
  try {
    assert.equal(auth.count(), 1);
    fs.writeFileSync(configPath, JSON.stringify([
      { roomId: 'watch-one', pwd: v1pwd },
      { roomId: 'watch-two', pwd: v2pwd, cryptoVersion: 2 },
    ]));
    const deadline = Date.now() + 4000;
    while (auth.count() < 2 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    assert.equal(auth.count(), 2);
    assert.equal(auth.getConfigRoom('watch-two').cryptoVersion, 2);
    fs.writeFileSync(configPath, '{ broken json');
    await new Promise(r => setTimeout(r, 700));
    assert.equal(auth.count(), 2);
  } finally {
    auth.close();
    try { fs.rmSync(configPath, { force: true }); } catch (_) {}
  }
});

test('config rooms load, validate, reload and keep last good config on parse errors', () => {
  const dir = path.resolve('test/tmp');
  fs.mkdirSync(dir, { recursive: true });
  const configPath = path.join(dir, `room-config-${process.pid}-${Date.now()}.json`);
  const errors = [];
  const logs = [];
  const logger = { error: (...args) => errors.push(args.join(' ')), log: (...args) => logs.push(args.join(' ')) };

  const v2pwd = crypto.pbkdf2Sync('room-pass', 'x-relay:auth:cfg-v2', 600000, 32, 'sha256').toString('hex');
  const v1pwd = legacyAuthKey('old-pass', 'cfg-v1');
  const initial = [
    { roomId: 'cfg-v2', pwd: v2pwd, cryptoVersion: 2, remark: 'Config V2', turns: [{ urls: ['turn:127.0.0.1:3478'], username: 'u', credential: 'c' }] },
    { roomId: 'cfg-v1', pwd: v1pwd, remark: 'Legacy' },
    { roomId: 'bad-entry', pwd: 'too-short' },
    { roomId: 'internal', pwd: v1pwd },
  ];
  fs.writeFileSync(configPath, JSON.stringify(initial));

  let auth;
  try {
    auth = createAuth({ configPath, watch: false, logger });
    assert.equal(auth.count(), 2);
    assert.equal(auth.getConfigRoom('cfg-v2').cryptoVersion, 2);
    assert.equal(auth.getConfigRoom('cfg-v2').kdfIterations, 600000);
    assert.equal(auth.getConfigRoom('cfg-v2').turns[0].username, 'u');
    assert.equal(auth.getConfigRoom('cfg-v1').cryptoVersion, 1);
    assert.equal(auth.getConfigRoom('cfg-v1').kdfIterations, 100000);
    assert.equal(auth.getConfigRoom('bad-entry'), null);
    assert.equal(auth.getConfigRoom('internal'), null);
    assert.ok(errors.some(e => e.includes('invalid config entry 2')));
    assert.ok(errors.some(e => e.includes('invalid config entry 3')));
    const snapshot = auth.getConfigRooms();
    assert.equal(snapshot.length, 2);
    snapshot[0].remark = 'mutated copy';
    assert.equal(auth.getConfigRoom('cfg-v2').remark, 'Config V2');

    const updated = [...initial, { roomId: 'cfg-v3', pwd: v1pwd, remark: 'Added' }];
    fs.writeFileSync(configPath, JSON.stringify(updated));
    assert.equal(auth.reload(), 3);
    assert.equal(auth.getConfigRoom('cfg-v3').remark, 'Added');
    assert.ok(logs.some(line => line.includes('hot-reloaded')));

    fs.writeFileSync(configPath, '{ not json');
    assert.equal(auth.reload(), 3);
    assert.equal(auth.getConfigRoom('cfg-v3').remark, 'Added');
    assert.ok(errors.some(e => e.includes('invalid')));
  } finally {
    auth?.close();
    try { fs.rmSync(configPath, { force: true }); } catch (_) {}
  }
});
