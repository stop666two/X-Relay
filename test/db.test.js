import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase } from '../src/server/db.js';
import { LIMITS } from '../www/js/protocol.js';

test('messages: history, ownership, edit, delete, restore and purge', () => {
  const repo = openDatabase(':memory:');
  try {
    const t0 = 1_700_000_000_000;
    const first = repo.addMessage({ roomKey: 'r1', uid: 'alice', text: 'one', nickname: 'Alice', ts: t0 });
    const second = repo.addMessage({ roomKey: 'r1', uid: 'bob', text: 'two', nickname: 'Bob', ts: t0 + 10, replyTo: first.msgId });
    assert.equal(second.msgId, first.msgId + 1);
    assert.deepEqual(repo.getMessages('r1').map(m => m.text), ['one', 'two']);
    assert.equal(repo.getMessages('r1')[1].replyTo, first.msgId);
    assert.equal(repo.getMessage('r1', first.msgId).text, 'one');
    assert.equal(repo.getMessage('r2', first.msgId), null);

    assert.equal(repo.editMessage('r1', first.msgId, 'bob', 'hijack', t0 + 20), false);
    assert.equal(repo.editMessage('r2', first.msgId, 'alice', 'wrong-room', t0 + 20), false);
    assert.equal(repo.editMessage('r1', first.msgId, 'alice', 'edited', t0 + 20), true);
    assert.equal(repo.getMessage('r1', first.msgId).text, 'edited');
    assert.equal(repo.getMessage('r1', first.msgId).editedAt, t0 + 20);

    assert.equal(repo.deleteMessage('r1', first.msgId, 'bob', t0 + 30), false);
    assert.equal(repo.deleteMessage('r1', first.msgId, 'alice', t0 + 30), true);
    assert.deepEqual(repo.getMessages('r1').map(m => m.text), ['two']);
    assert.equal(repo.editMessage('r1', first.msgId, 'alice', 'after-delete', t0 + 31), false);

    assert.equal(repo.restoreMessage('r1', first.msgId, 'alice', t0 + 30 + LIMITS.UNDO_WINDOW_MS + 1), null);
    const restored = repo.restoreMessage('r1', first.msgId, 'alice', t0 + 30 + LIMITS.UNDO_WINDOW_MS);
    assert.equal(restored.text, 'edited');
    assert.equal(restored.msgId, first.msgId);
    assert.equal(repo.restoreMessage('r1', first.msgId, 'alice', t0 + 100), null);

    assert.equal(repo.deleteMessage('r1', second.msgId, 'bob', t0 + 100), true);
    const p1 = repo.purgeDeleted(t0 + 100 + LIMITS.DELETE_RETENTION_MS + 1);
    assert.equal(p1.blanked, 1);
    assert.equal(p1.removed, 0);
    const p2 = repo.purgeDeleted(t0 + 100 + LIMITS.TOMBSTONE_RETENTION_MS + 1);
    assert.equal(p2.removed, 1);
    assert.equal(repo.restoreMessage('r1', second.msgId, 'bob', t0 + 100 + 100), null);
  } finally {
    repo.close();
  }
});

test('rooms: create conflict, list, clear physical delete, delete transaction, persistence', () => {
  const dir = path.resolve('test/tmp');
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, `db-${process.pid}-${Date.now()}.db`);
  let repo = openDatabase(dbPath);
  try {
    repo.createRoom({
      roomKey: 'room-one', name: 'Room One', passwordVerifier: '', cryptoVersion: 0, kdfIterations: 0,
      deletionVerifier: 'del', visible: true, createdBy: 'test',
    });
    assert.throws(() => repo.createRoom({
      roomKey: 'room-one', name: 'Dup', passwordVerifier: '', cryptoVersion: 0, kdfIterations: 0,
      deletionVerifier: 'del', visible: true, createdBy: 'test',
    }), err => err.code === 'ROOM_EXISTS');
    repo.createRoom({
      roomKey: 'room-two', name: 'Room Two', passwordVerifier: 'a'.repeat(64), cryptoVersion: 2, kdfIterations: 600000,
      deletionVerifier: 'del2', visible: false, createdBy: 'test',
    });
    const room = repo.getRoom('room-one');
    assert.equal(room.name, 'Room One');
    assert.equal(room.cryptoVersion, 0);
    assert.equal(room.kdfIterations, 0);
    const enc = repo.getRoom('room-two');
    assert.equal(enc.cryptoVersion, 2);
    assert.equal(enc.kdfIterations, 600000);
    assert.deepEqual(repo.listVisibleRooms().map(r => r.roomKey), ['room-one']);

    repo.addMessage({ roomKey: 'room-one', uid: 'a', text: 'hello', nickname: 'A', ts: 100 });
    repo.addMessage({ roomKey: 'room-one', uid: 'a', text: 'world', nickname: 'A', ts: 101 });
    assert.equal(repo.batchGetLastActivity()['room-one'], 101);
    assert.equal(repo.clearMessages('room-one'), 2);
    assert.equal(repo.getMessages('room-one').length, 0);
    repo.addMessage({ roomKey: 'room-one', uid: 'a', text: 'again', nickname: 'A', ts: 102 });
    assert.equal(repo.deleteRoom('room-one'), true);
    assert.equal(repo.getRoom('room-one'), null);
    assert.equal(repo.getMessages('room-one').length, 0);
    assert.equal(repo.deleteRoom('missing'), false);
  } finally {
    repo.close();
  }

  repo = openDatabase(dbPath);
  try {
    assert.equal(repo.getRoom('room-two').kdfIterations, 600000);
    assert.equal(repo.listVisibleRooms().length, 0);
  } finally {
    repo.close();
    for (const suffix of ['', '-wal', '-shm']) {
      try { fs.rmSync(dbPath + suffix, { force: true }); } catch (_) {}
    }
  }
});

test('per-room cap keeps newest messages', () => {
  const repo = openDatabase(':memory:');
  try {
    for (let i = 0; i < LIMITS.MAX_MSGS_PER_ROOM + 80; i++) {
      repo.addMessage({ roomKey: 'cap', uid: 'u', text: `m${i}`, nickname: '', ts: 1000 + i });
    }
    const history = repo.getMessages('cap', 600);
    assert.equal(history.length, LIMITS.MAX_MSGS_PER_ROOM);
    assert.equal(history.at(-1).text, `m${LIMITS.MAX_MSGS_PER_ROOM + 79}`);
    assert.equal(history[0].text, `m${80}`);
  } finally {
    repo.close();
  }
});
