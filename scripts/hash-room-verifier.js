#!/usr/bin/env node
import crypto from 'node:crypto';
import { legacyAuthKey } from '../src/server/auth.js';
import { CRYPTO, INTERNAL_ROOM_ID, validateRoomId } from '../www/js/protocol.js';

const args = process.argv.slice(2);
const roomId = args.find(arg => !arg.startsWith('--'));
const legacy = args.includes('--legacy');

if (!roomId || !validateRoomId(roomId, { forCreate: false }) || roomId === INTERNAL_ROOM_ID) {
  console.error('Usage: node scripts/hash-room-verifier.js <roomId> [--legacy]');
  console.error(`roomId must be 1-96 chars of [A-Za-z0-9_-] or CJK, and not "${INTERNAL_ROOM_ID}".`);
  console.error('The password is read from stdin (one line).');
  process.exit(1);
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const password = input.replace(/\r?\n$/, '');
  if (!password) {
    console.error('Password must not be empty.');
    process.exit(1);
  }
  const cryptoVersion = legacy ? CRYPTO.V1 : CRYPTO.V2;
  const kdfIterations = legacy ? CRYPTO.V1_KDF_ITERATIONS : CRYPTO.V2_KDF_ITERATIONS;
  const pwd = legacy
    ? legacyAuthKey(password, roomId)
    : crypto.pbkdf2Sync(password, `${CRYPTO.AUTH_SALT_PREFIX}${roomId}`, CRYPTO.V2_KDF_ITERATIONS, 32, 'sha256').toString('hex');
  process.stdout.write(JSON.stringify({ roomId, pwd, cryptoVersion, kdfIterations }, null, 2) + '\n');
});
