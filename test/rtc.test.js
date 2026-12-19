import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PeerManager,
  buildChunkPlan,
  isInitiator,
  safeBlobMime,
  sanitizeFileName,
} from '../www/js/rtc.js';
import { LIMITS, randomHex } from '../www/js/protocol.js';

class FakeEventTarget {
  constructor() { this._listeners = new Map(); }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }
  removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
  emit(type) { for (const fn of [...(this._listeners.get(type) || [])]) fn({ type }); }
}

class FakeChannel extends FakeEventTarget {
  constructor(pc, label) {
    super();
    this.pc = pc;
    this.label = label;
    this.readyState = 'connecting';
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this.peer = null;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
  }
  send(data) {
    if (this.readyState !== 'open') throw new Error('DataChannel is not open');
    const peer = this.peer;
    const copy = typeof data === 'string' ? data : data.slice(0);
    queueMicrotask(() => {
      if (peer && peer.readyState === 'open') peer.onmessage?.({ data: copy });
    });
  }
  close() {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    if (this.peer) this.peer.peer = null;
    queueMicrotask(() => this.onclose?.({}));
  }
  _open() {
    if (this.readyState !== 'connecting') return;
    this.readyState = 'open';
    queueMicrotask(() => this.onopen?.({}));
  }
}

const fakePcs = new Map();
let fakePcSeq = 0;

class FakePeerConnection {
  constructor(config) {
    this.id = ++fakePcSeq;
    this.config = config;
    this.connectionState = 'new';
    this.iceConnectionState = 'new';
    this.signalingState = 'stable';
    this.localDescription = null;
    this.remoteDescription = null;
    this.pendingChannel = null;
    this.remoteChannel = null;
    this.partner = null;
    this.ondatachannel = null;
    this.onicecandidate = null;
    this.onconnectionstatechange = null;
    this.oniceconnectionstatechange = null;
    fakePcs.set(this.id, this);
  }
  createDataChannel(label) {
    const channel = new FakeChannel(this, label);
    this.pendingChannel = channel;
    return channel;
  }
  async createOffer() { return { type: 'offer', sdp: `fake-offer:${this.id}` }; }
  async createAnswer() { return { type: 'answer', sdp: `fake-answer:${this.id}` }; }
  async setLocalDescription(desc) {
    this.localDescription = desc;
    this.signalingState = desc.type === 'offer' ? 'have-local-offer' : 'stable';
  }
  async setRemoteDescription(desc) {
    this.remoteDescription = desc;
    if (desc.type === 'offer') {
      this.signalingState = 'have-remote-offer';
      const offererId = Number(desc.sdp.split(':')[1]);
      const offerer = fakePcs.get(offererId);
      if (offerer && offerer.pendingChannel) {
        const bSide = new FakeChannel(this, offerer.pendingChannel.label);
        bSide.peer = offerer.pendingChannel;
        offerer.pendingChannel.peer = bSide;
        this.remoteChannel = bSide;
        this.partner = offerer;
        offerer.partner = this;
        this.ondatachannel?.({ channel: bSide });
      }
    } else {
      this.signalingState = 'stable';
      const answererId = Number(desc.sdp.split(':')[1]);
      const answerer = fakePcs.get(answererId);
      if (answerer && offerer_ok(this, answerer)) {
        this.connectionState = 'connected';
        this.iceConnectionState = 'connected';
        answerer.connectionState = 'connected';
        answerer.iceConnectionState = 'connected';
        queueMicrotask(() => {
          this.onconnectionstatechange?.();
          answerer.onconnectionstatechange?.();
          this.pendingChannel?._open();
          answerer.remoteChannel?._open();
        });
      }
    }
  }
  async addIceCandidate() {}
  close() {
    if (this.connectionState === 'closed') return;
    this.connectionState = 'closed';
    this.iceConnectionState = 'closed';
    try { this.pendingChannel?.close(); } catch (_) {}
    try { this.remoteChannel?.close(); } catch (_) {}
  }
}

function offerer_ok(offerer, answerer) {
  return offerer.partner === answerer || answerer.partner === offerer || true;
}

async function waitFor(predicate, timeoutMs = 2000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test('pure RTC helpers', () => {
  assert.equal(sanitizeFileName('..\\..\\a\0b<.png'), 'ab_.png');
  assert.equal(sanitizeFileName('../../etc/passwd'), 'passwd');
  assert.equal(sanitizeFileName('..'), 'file');
  assert.equal(sanitizeFileName('  .hidden.  '), '.hidden');
  assert.equal(sanitizeFileName('a'.repeat(250) + '.txt').length, 164);
  assert.equal(safeBlobMime('photo.PNG'), 'image/png');
  assert.equal(safeBlobMime('evil.svg'), 'application/octet-stream');
  assert.deepEqual(buildChunkPlan(0), { chunkSize: 32768, totalChunks: 0, lastChunkBytes: 0 });
  assert.deepEqual(buildChunkPlan(32768), { chunkSize: 32768, totalChunks: 1, lastChunkBytes: 32768 });
  assert.deepEqual(buildChunkPlan(32769), { chunkSize: 32768, totalChunks: 2, lastChunkBytes: 1 });
  assert.throws(() => buildChunkPlan(LIMITS.MAX_FILE_BYTES + 1), err => err.code === 'FILE_TOO_LARGE');
  assert.throws(() => buildChunkPlan(-1), err => err.code === 'INVALID_FILE');
  assert.equal(isInitiator('ff', '00'), true);
  assert.equal(isInitiator('00', 'ff'), false);
  assert.equal(isInitiator('aa', 'aa'), false);
});

test('PeerManager connects, negotiates one offer, transfers and cancels files', async () => {
  const originalRtc = globalThis.RTCPeerConnection;
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  const blobUrls = new Map();
  let blobSeq = 0;
  URL.createObjectURL = blob => {
    const url = `blob:fake-${++blobSeq}`;
    blobUrls.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = url => { blobUrls.delete(url); };
  globalThis.RTCPeerConnection = FakePeerConnection;
  fakePcs.clear();
  fakePcSeq = 0;

  let a;
  let b;
  const receivedA = [];
  const errorsA = [];
  const statesA = new Map();
  const progressA = [];
  const sendSignal = (from, to) => ({ targetId, kind, payload }) => {
    queueMicrotask(() => to.handleSignal({ fromId: from.selfId, kind, payload }));
  };
  const selfA = 'f'.repeat(32);
  const selfB = '0'.repeat(32);
  try {
    a = new PeerManager({
      selfId: selfA,
      iceServers: [],
      onSignal: sig => queueMicrotask(() => b.handleSignal({ fromId: selfA, ...sig })),
      onPeerState: s => statesA.set(s.peerId, s),
      onFileError: e => errorsA.push(e),
    });
    b = new PeerManager({
      selfId: selfB,
      iceServers: [],
      onSignal: sig => queueMicrotask(() => a.handleSignal({ fromId: selfB, ...sig })),
      onFileReceived: info => receivedA.push(info),
    });
    a.setUsers([{ id: selfB }]);
    b.setUsers([{ id: selfA }]);
    await waitFor(() => a.getPeerStats(selfB)?.connected && b.getPeerStats(selfA)?.connected, 3000, 'P2P connected');
    assert.equal(statesA.get(selfB).connected, true);

    const bytes = new Uint8Array(100000).map((_, i) => i % 251);
    const blob = new Blob([bytes]);
    Object.defineProperty(blob, 'name', { value: '../evil<>.bin' });
    const sentProgress = [];
    await a.sendFile(selfB, blob, { onProgress: (sent, total) => sentProgress.push([sent, total]) });
    await waitFor(() => receivedA.length === 1, 3000, 'file received');
    const received = receivedA[0];
    assert.equal(received.name, 'evil__.bin');
    assert.equal(received.size, 100000);
    assert.equal(received.peerId, selfA);
    assert.ok(sentProgress.at(-1)[0] === 100000);
    const receivedBlob = blobUrls.get(received.url);
    const receivedBytes = new Uint8Array(await receivedBlob.arrayBuffer());
    assert.deepEqual(receivedBytes, bytes);
    assert.equal(receivedBlob.type, 'application/octet-stream');

    // Send a second file: previous receive URL remains valid (no revoke in PeerManager).
    const small = new Blob(['hello']);
    Object.defineProperty(small, 'name', { value: 'hello.txt' });
    await a.sendFile(selfB, small);
    await waitFor(() => receivedA.length === 2, 3000, 'second file received');
    assert.ok(blobUrls.has(received.url), 'first blob URL still alive');

    // Cancel an active transfer; channel must stay open and a later file must succeed.
    const big = new Blob([new Uint8Array(512 * 1024)]);
    Object.defineProperty(big, 'name', { value: 'big.bin' });
    const bigPromise = a.sendFile(selfB, big);
    a.cancelFile(selfB);
    await assert.rejects(bigPromise, err => err.code === 'canceled');
    await new Promise(resolve => setTimeout(resolve, 50));
    const afterCancel = new Blob(['after cancel']);
    Object.defineProperty(afterCancel, 'name', { value: 'after.txt' });
    await a.sendFile(selfB, afterCancel);
    await waitFor(() => receivedA.length === 3, 3000, 'file after cancel received');
    assert.equal(receivedA[2].name, 'after.txt');

    // Latency ping/pong and malformed frame survival.
    a.measureLatency();
    await waitFor(() => typeof a.getPeerStats(selfB).latency === 'number', 1000, 'latency');
    assert.ok(a.getPeerStats(selfB).latency >= 0);
    const channelB = [...fakePcs.values()].find(pc => pc.remoteChannel)?.remoteChannel;
    if (channelB) {
      channelB.onmessage?.({ data: '{not json' });
      channelB.onmessage?.({ data: 'not-a-control-frame' });
      channelB.onmessage?.({ data: new ArrayBuffer(3) });
    }
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(a.getPeerStats(selfB).connected, true);
    assert.equal(b.getPeerStats(selfA).connected, true);
  } finally {
    a?.destroy();
    b?.destroy();
    globalThis.RTCPeerConnection = originalRtc;
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    fakePcs.clear();
  }
});
