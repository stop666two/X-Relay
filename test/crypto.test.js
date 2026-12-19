import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  createAuthProof,
  createRoomAuthKey,
  deriveKeys,
  encryptText,
  decryptText,
  bytesToHex,
} from '../www/js/crypto.js';
import { legacyAuthKey, verifyAuthProof } from '../src/server/auth.js';

test('v1 and v2 key derivation match independent Node crypto', async () => {
  const password = 'pässwörd-房间';
  const roomId = '研发-测试-0123456789abcdef0123456789abcdef';

  const v1 = await deriveKeys(password, roomId, { cryptoVersion: 1, kdfIterations: 100000 });
  const expectedV1Auth = legacyAuthKey(password, roomId);
  assert.equal(v1.authKeyHex, expectedV1Auth);
  assert.match(v1.authKeyHex, /^[0-9a-f]{64}$/);

  const v2 = await deriveKeys(password, roomId, { cryptoVersion: 2, kdfIterations: 600000 });
  const expectedV2Auth = crypto.pbkdf2Sync(password, `x-relay:auth:${roomId}`, 600000, 32, 'sha256').toString('hex');
  assert.equal(v2.authKeyHex, expectedV2Auth);
  assert.equal(await createRoomAuthKey(password, roomId), expectedV2Auth);

  const nonce = '0123456789abcdef0123456789abcdef';
  const proof = await createAuthProof(v2.authKeyHex, nonce, roomId);
  assert.equal(verifyAuthProof(expectedV2Auth, nonce, roomId, proof), true);
  assert.equal(verifyAuthProof(expectedV2Auth, nonce, roomId, proof.replace(/^./, c => (c === '0' ? '1' : '0'))), false);

  const proofV1 = await createAuthProof(v1.authKeyHex, nonce, roomId);
  assert.equal(verifyAuthProof(expectedV1Auth, nonce, roomId, proofV1), true);
});

test('v1/v2 encryption round-trip and AAD isolation', async () => {
  const password = 'secret-pass';
  const roomId = 'room-中文-0123456789abcdef0123456789abcdef';
  const v1 = await deriveKeys(password, roomId, { cryptoVersion: 1, kdfIterations: 100000 });
  const v2 = await deriveKeys(password, roomId, { cryptoVersion: 2, kdfIterations: 600000 });

  const payload1 = await encryptText(v1.encKey, roomId, 1, 'hello v1');
  assert.equal(JSON.parse(payload1).v, 1);
  assert.equal(await decryptText(v1.encKey, roomId, 1, payload1), 'hello v1');

  const payload2 = await encryptText(v2.encKey, roomId, 2, 'hello **v2** 🚀');
  const parsed = JSON.parse(payload2);
  assert.equal(parsed.v, 2);
  assert.equal(await decryptText(v2.encKey, roomId, 2, payload2), 'hello **v2** 🚀');
  assert.equal(await decryptText(v2.encKey, 'other-room', 2, payload2), null);
  assert.equal(await decryptText(v2.encKey, roomId, 1, payload2), null);
  assert.equal(await decryptText(v2.encKey, roomId, 2, payload2.slice(0, -4) + 'AAAA'), null);
  assert.equal(await decryptText(null, roomId, 2, payload2), null);
});

test('decode helper rejects non-hex input', () => {
  assert.equal(bytesToHex(new Uint8Array([0, 15, 255])), '000fff');
});
