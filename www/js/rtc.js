import { LIMITS, R, randomHex } from './protocol.js';

const {
  MAX_CONTROL_BYTES: CONTROL_MAX_BYTES,
  MAX_SDP_CHARS,
  FILE_HIGH_WATER_BYTES: HIGH_WATER,
  FILE_LOW_WATER_BYTES: LOW_WATER,
  FILE_ACCEPT_TIMEOUT_MS: ACCEPT_TIMEOUT_MS,
  FILE_DONE_TIMEOUT_MS: DONE_TIMEOUT_MS,
} = LIMITS;
const RETRY_DELAYS = [1000, 3000, 8000];

const CONTROL_AND_INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const ILLEGAL_FILENAME = /[<>:"/\\|?*]/g;

export function sanitizeFileName(raw) {
  let name = String(raw ?? '').replace(/\\/g, '/');
  name = name.slice(name.lastIndexOf('/') + 1);
  name = name.replace(CONTROL_AND_INVISIBLE, '');
  name = name.replace(ILLEGAL_FILENAME, '_');
  name = name.trim().replace(/[. ]+$/g, '');
  if (!name || name === '.' || name === '..') return 'file';
  const chars = [...name];
  if (chars.length <= 200) return name;
  const lastDot = name.lastIndexOf('.');
  let ext = '';
  if (lastDot > 0) {
    const candidate = name.slice(lastDot);
    if ([...candidate].length <= 24) ext = candidate;
  }
  return chars.slice(0, 160).join('') + ext;
}

export function safeBlobMime(name) {
  const ext = String(name || '').toLowerCase().split('.').pop();
  if (ext === 'png') return 'image/png';
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  if (ext === 'gif') return 'image/gif';
  if (ext === 'webp') return 'image/webp';
  return 'application/octet-stream';
}

export function buildChunkPlan(size) {
  if (!Number.isInteger(size) || size < 0 || size > LIMITS.MAX_FILE_BYTES) {
    const err = new Error('Invalid file size');
    err.code = size > LIMITS.MAX_FILE_BYTES ? 'FILE_TOO_LARGE' : 'INVALID_FILE';
    throw err;
  }
  const chunkSize = LIMITS.FILE_CHUNK_BYTES;
  const totalChunks = Math.ceil(size / chunkSize);
  const lastChunkBytes = size === 0 ? 0 : ((size - 1) % chunkSize) + 1;
  return { chunkSize, totalChunks, lastChunkBytes };
}

export function isInitiator(selfId, peerId) {
  if (!selfId || !peerId) return false;
  return String(selfId) > String(peerId);
}

function codedError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function controlBytes(obj) {
  return new TextEncoder().encode(JSON.stringify(obj)).length;
}

function readBlobSlice(blob) {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('File read failed'));
    reader.readAsArrayBuffer(blob);
  });
}

function sendControl(channel, obj) {
  if (!channel || channel.readyState !== 'open') return false;
  const text = JSON.stringify(obj);
  if (new TextEncoder().encode(text).length > CONTROL_MAX_BYTES) return false;
  try {
    channel.send(text);
    return true;
  } catch (_) {
    return false;
  }
}

export class PeerManager {
  constructor({ selfId, iceServers = [], onPeerState, onFileProgress, onFileReceived, onFileError, onSignal } = {}) {
    this.selfId = selfId;
    this.iceServers = Array.isArray(iceServers) ? iceServers : [];
    this.onPeerState = onPeerState || (() => {});
    this.onFileProgress = onFileProgress || (() => {});
    this.onFileReceived = onFileReceived || (() => {});
    this.onFileError = onFileError || (() => {});
    this.onSignal = onSignal || (() => {});
    this.peers = new Map();
    this.destroyed = false;
  }

  emitPeerState(peer) {
    this.onPeerState({
      peerId: peer.id,
      state: peer.state,
      latency: peer.latency,
      connected: peer.state === 'connected' && peer.channel?.readyState === 'open',
    });
  }

  emitSignal(targetId, kind, payload) {
    this.onSignal({ targetId, kind, payload });
  }

  getPeer(peerId) {
    return this.peers.get(peerId) || null;
  }

  ensurePeer(peerId) {
    let peer = this.peers.get(peerId);
    if (peer) return peer;
    peer = {
      id: peerId,
      rtc: null,
      channel: null,
      initiator: isInitiator(this.selfId, peerId),
      pendingCandidates: [],
      remoteSet: false,
      state: 'idle',
      retryCount: 0,
      retryTimer: null,
      disconnectTimer: null,
      latency: null,
      activeTransfer: null,
      incoming: null,
      queue: [],
    };
    this.peers.set(peerId, peer);
    return peer;
  }

  setUsers(users) {
    if (this.destroyed) return;
    const wanted = new Set((users || []).map(u => u.id).filter(id => id && id !== this.selfId));
    for (const id of [...this.peers.keys()]) {
      if (!wanted.has(id)) this.destroyPeer(id);
    }
    for (const id of wanted) {
      const peer = this.ensurePeer(id);
      if (!this.selfId) continue;
      peer.initiator = isInitiator(this.selfId, id);
      this.ensureConnection(peer);
    }
  }

  ensureConnection(peer) {
    if (this.destroyed || !this.selfId || !peer) return;
    if (peer.rtc && ['connecting', 'connected', 'reconnecting'].includes(peer.state)) return;
    if (peer.retryTimer) return;
    if (!peer.initiator) return;
    if (peer.state === 'unavailable') return;
    this.makeOffer(peer).catch(() => {
      if (peer.rtc) this.scheduleRetry(peer, peer.rtc);
    });
  }

  handleSignal({ fromId, kind, payload }) {
    if (this.destroyed || !fromId || fromId === this.selfId) return;
    const peer = this.ensurePeer(fromId);
    peer.initiator = isInitiator(this.selfId, fromId);
    if (kind === 'offer') {
      if (peer.initiator) return; // only the non-initiator answers
      this.handleOffer(peer, payload).catch(() => {
        this.failPeer(peer, 'failed');
      });
    } else if (kind === 'answer') {
      this.handleAnswer(peer, payload).catch(() => {});
    } else if (kind === 'candidate') {
      this.handleCandidate(peer, payload);
    }
  }

  bindChannel(peer, channel) {
    channel.bufferedAmountLowThreshold = LOW_WATER;
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => {
      if (peer.channel !== channel || this.destroyed) return;
      this.clearRetry(peer);
      peer.retryCount = 0;
      peer.state = 'connected';
      this.emitPeerState(peer);
      this.processQueue(peer);
    };
    channel.onmessage = event => {
      if (peer.channel !== channel || this.destroyed) return;
      try {
        this.handleChannelMessage(peer, channel, event.data);
      } catch (_) {
        // Ignore malformed frames; never let them break the channel handler.
      }
    };
    channel.onclose = () => {
      if (peer.channel !== channel) return;
      this.handleChannelClosed(peer, channel);
    };
    channel.onerror = () => {
      if (peer.channel !== channel) return;
      this.handleChannelClosed(peer, channel);
    };
  }

  attachRtcHandlers(peer, rtc) {
    rtc.onicecandidate = event => {
      if (peer.rtc !== rtc || this.destroyed) return;
      if (event.candidate) {
        const candidate = typeof event.candidate.toJSON === 'function' ? event.candidate.toJSON() : event.candidate;
        this.emitSignal(peer.id, 'candidate', candidate);
      }
    };
    const onState = () => this.handleRtcState(peer, rtc);
    rtc.onconnectionstatechange = onState;
    rtc.oniceconnectionstatechange = onState;
  }

  async makeOffer(peer) {
    if (this.destroyed) return;
    this.teardownConnection(peer);
    peer.initiator = true;
    peer.state = 'connecting';
    peer.remoteSet = false;
    peer.pendingCandidates = [];
    this.emitPeerState(peer);
    const rtc = new RTCPeerConnection({ iceServers: this.iceServers });
    peer.rtc = rtc;
    this.attachRtcHandlers(peer, rtc);
    const channel = rtc.createDataChannel('x-relay', { ordered: true });
    peer.channel = channel;
    this.bindChannel(peer, channel);
    const offer = await rtc.createOffer();
    await rtc.setLocalDescription(offer);
    if (peer.rtc !== rtc || this.destroyed) return;
    const sdp = rtc.localDescription?.sdp || offer.sdp;
    this.emitSignal(peer.id, 'offer', { type: 'offer', sdp });
  }

  async handleOffer(peer, offer) {
    if (this.destroyed) return;
    if (!offer || offer.type !== 'offer' || typeof offer.sdp !== 'string' || !offer.sdp || offer.sdp.length > MAX_SDP_CHARS) return;
    const earlyCandidates = peer.pendingCandidates.slice(0, 200);
    this.teardownConnection(peer);
    peer.initiator = false;
    peer.state = 'connecting';
    peer.remoteSet = false;
    peer.pendingCandidates = earlyCandidates;
    this.emitPeerState(peer);
    const rtc = new RTCPeerConnection({ iceServers: this.iceServers });
    peer.rtc = rtc;
    this.attachRtcHandlers(peer, rtc);
    rtc.ondatachannel = event => {
      if (peer.rtc !== rtc) return;
      const channel = event.channel;
      if (!channel || channel.label !== 'x-relay') {
        try { channel?.close(); } catch (_) {}
        return;
      }
      peer.channel = channel;
      this.bindChannel(peer, channel);
    };
    await rtc.setRemoteDescription({ type: 'offer', sdp: offer.sdp });
    if (peer.rtc !== rtc) return;
    peer.remoteSet = true;
    await this.flushCandidates(peer);
    const answer = await rtc.createAnswer();
    await rtc.setLocalDescription(answer);
    if (peer.rtc !== rtc) return;
    const sdp = rtc.localDescription?.sdp || answer.sdp;
    this.emitSignal(peer.id, 'answer', { type: 'answer', sdp });
  }

  async handleAnswer(peer, answer) {
    if (!peer.rtc || !peer.initiator) return;
    if (!answer || answer.type !== 'answer' || typeof answer.sdp !== 'string' || !answer.sdp || answer.sdp.length > MAX_SDP_CHARS) return;
    if (peer.rtc.signalingState !== 'have-local-offer') return;
    await peer.rtc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    peer.remoteSet = true;
    await this.flushCandidates(peer);
  }

  handleCandidate(peer, candidate) {
    if (!candidate || typeof candidate !== 'object') return;
    if (peer.rtc && peer.remoteSet) {
      peer.rtc.addIceCandidate(candidate).catch(() => {});
      return;
    }
    peer.pendingCandidates.push(candidate);
    if (peer.pendingCandidates.length > 200) peer.pendingCandidates.shift();
  }

  async flushCandidates(peer) {
    if (!peer.rtc || !peer.remoteSet) return;
    const list = peer.pendingCandidates.splice(0);
    for (const candidate of list) {
      try { await peer.rtc.addIceCandidate(candidate); } catch (_) {}
    }
  }

  handleRtcState(peer, rtc) {
    if (peer.rtc !== rtc || this.destroyed) return;
    const state = rtc.connectionState || rtc.iceConnectionState;
    if (state === 'connected' || state === 'completed') {
      if (peer.state !== 'connected') {
        this.clearRetry(peer);
        peer.retryCount = 0;
        peer.state = 'connected';
        this.emitPeerState(peer);
        this.processQueue(peer);
      }
      return;
    }
    if (state === 'failed' || state === 'closed') {
      this.scheduleRetry(peer, rtc);
      return;
    }
    if (state === 'disconnected') {
      if (!peer.disconnectTimer) {
        peer.disconnectTimer = setTimeout(() => {
          peer.disconnectTimer = null;
          if (peer.rtc !== rtc || this.destroyed) return;
          const current = rtc.connectionState || rtc.iceConnectionState;
          if (current === 'disconnected' || current === 'failed') this.scheduleRetry(peer, rtc);
        }, 2000);
      }
    }
  }

  clearRetry(peer) {
    clearTimeout(peer.retryTimer);
    peer.retryTimer = null;
    clearTimeout(peer.disconnectTimer);
    peer.disconnectTimer = null;
  }

  scheduleRetry(peer, rtc) {
    if (this.destroyed || !peer || peer.rtc !== rtc) return;
    if (!peer.initiator) {
      if (peer.state !== 'failed') {
        peer.state = 'failed';
        this.emitPeerState(peer);
      }
      return;
    }
    if (peer.retryTimer) return;
    if (peer.retryCount >= 3) {
      this.failPeer(peer, 'unavailable');
      return;
    }
    const delay = RETRY_DELAYS[peer.retryCount] ?? RETRY_DELAYS[RETRY_DELAYS.length - 1];
    peer.retryCount++;
    peer.state = 'reconnecting';
    this.emitPeerState(peer);
    peer.retryTimer = setTimeout(() => {
      peer.retryTimer = null;
      if (this.destroyed || peer.rtc !== rtc) return;
      this.teardownConnection(peer);
      this.makeOffer(peer).catch(() => {
        if (peer.rtc) this.scheduleRetry(peer, peer.rtc);
      });
    }, delay);
  }

  failPeer(peer, state) {
    this.clearRetry(peer);
    peer.state = state;
    this.emitPeerState(peer);
  }

  handleChannelClosed(peer, channel) {
    if (peer.channel !== channel) return;
    peer.channel = null;
    this.failActiveTransfer(peer, 'connection_lost');
    if (peer.rtc) this.scheduleRetry(peer, peer.rtc);
  }

  teardownConnection(peer) {
    this.clearRetry(peer);
    const rtc = peer.rtc;
    const channel = peer.channel;
    peer.rtc = null;
    peer.channel = null;
    peer.remoteSet = false;
    peer.pendingCandidates = [];
    if (channel) {
      channel.onopen = null;
      channel.onmessage = null;
      channel.onclose = null;
      channel.onerror = null;
      try { channel.close(); } catch (_) {}
    }
    if (rtc) {
      rtc.onicecandidate = null;
      rtc.onconnectionstatechange = null;
      rtc.oniceconnectionstatechange = null;
      rtc.ondatachannel = null;
      try { rtc.close(); } catch (_) {}
    }
    this.failActiveTransfer(peer, 'connection_lost');
    if (peer.incoming) {
      peer.incoming = null;
    }
  }

  destroyPeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.clearRetry(peer);
    for (const job of peer.queue.splice(0)) {
      job.reject(codedError('Peer removed', 'peer_unavailable'));
    }
    this.teardownConnection(peer);
    peer.state = 'closed';
    this.peers.delete(peerId);
  }

  destroy() {
    this.destroyed = true;
    for (const id of [...this.peers.keys()]) this.destroyPeer(id);
    this.peers.clear();
  }

  handleChannelMessage(peer, channel, data) {
    if (typeof data === 'string') {
      if (data.startsWith('PING:')) {
        try { channel.send('PONG:' + data.slice(5)); } catch (_) {}
        return;
      }
      if (data.startsWith('PONG:')) {
        const sent = Number(data.slice(5));
        if (Number.isFinite(sent)) {
          peer.latency = Math.max(0, Date.now() - sent);
          this.emitPeerState(peer);
        }
        return;
      }
      if (new TextEncoder().encode(data).length > CONTROL_MAX_BYTES) return;
      let msg;
      try { msg = JSON.parse(data); } catch (_) { return; }
      if (msg && typeof msg === 'object' && typeof msg.t === 'string') {
        this.handleControl(peer, channel, msg);
      }
      return;
    }
    if (data instanceof ArrayBuffer) {
      this.handleChunkBinary(peer, new Uint8Array(data));
      return;
    }
    if (data instanceof Uint8Array) {
      this.handleChunkBinary(peer, data);
    }
  }

  handleControl(peer, channel, msg) {
    const { t: type } = msg;
    if (type === 'start') {
      if (peer.incoming) {
        sendControl(channel, { t: 'reject', id: msg.id, code: 'busy' });
        return;
      }
      if (typeof msg.id !== 'string' || !/^[0-9a-f]{16}$/.test(msg.id)) {
        sendControl(channel, { t: 'reject', id: String(msg.id || ''), code: 'invalid' });
        return;
      }
      if (!Number.isInteger(msg.size) || msg.size < 0) {
        sendControl(channel, { t: 'reject', id: msg.id, code: 'invalid' });
        return;
      }
      if (msg.size > LIMITS.MAX_FILE_BYTES) {
        sendControl(channel, { t: 'reject', id: msg.id, code: 'too_large' });
        return;
      }
      let plan;
      try { plan = buildChunkPlan(msg.size); } catch (_) {
        sendControl(channel, { t: 'reject', id: msg.id, code: 'invalid' });
        return;
      }
      const name = sanitizeFileName(msg.name);
      peer.incoming = {
        id: msg.id,
        name,
        size: msg.size,
        plan,
        nextIndex: 0,
        chunks: new Array(plan.totalChunks),
        received: 0,
        pendingIndex: null,
      };
      sendControl(channel, { t: 'accept', id: msg.id });
      this.onFileProgress({ peerId: peer.id, direction: 'receive', id: msg.id, name, received: 0, total: msg.size });
      return;
    }

    if (type === 'accept') {
      const transfer = peer.activeTransfer;
      if (transfer && transfer.kind === 'send' && transfer.id === msg.id && transfer.acceptWaiter) {
        transfer.acceptWaiter.resolve();
      }
      return;
    }

    if (type === 'reject') {
      const transfer = peer.activeTransfer;
      if (transfer && transfer.kind === 'send' && transfer.id === msg.id) {
        const err = codedError(msg.code || 'rejected', msg.code || 'rejected');
        transfer.acceptWaiter?.reject(err);
        this.failTransfer(peer, transfer, err);
      }
      return;
    }

    if (type === 'chunk') {
      const incoming = peer.incoming;
      if (!incoming || incoming.id !== msg.id || !Number.isInteger(msg.index) || msg.index !== incoming.nextIndex) {
        if (incoming) {
          sendControl(channel, { t: 'cancel', id: incoming.id, code: 'protocol_error' });
          peer.incoming = null;
        }
        return;
      }
      incoming.pendingIndex = msg.index;
      return;
    }

    if (type === 'end') {
      const incoming = peer.incoming;
      if (!incoming || incoming.id !== msg.id) return;
      if (incoming.pendingIndex !== null) {
        sendControl(channel, { t: 'cancel', id: incoming.id, code: 'protocol_error' });
        peer.incoming = null;
        return;
      }
      const complete = incoming.received === incoming.size && incoming.chunks.every(chunk => chunk !== undefined && chunk !== null);
      if (!complete) {
        sendControl(channel, { t: 'cancel', id: incoming.id, code: 'protocol_error' });
        peer.incoming = null;
        return;
      }
      let url;
      try {
        const blob = new Blob(incoming.chunks, { type: safeBlobMime(incoming.name) });
        url = URL.createObjectURL(blob);
      } catch (_) {
        sendControl(channel, { t: 'cancel', id: incoming.id, code: 'protocol_error' });
        peer.incoming = null;
        this.onFileError({ peerId: peer.id, code: 'file_failed', message: 'Could not assemble file' });
        return;
      }
      const result = { peerId: peer.id, id: incoming.id, name: incoming.name, size: incoming.size, url };
      sendControl(channel, { t: 'done', id: incoming.id });
      peer.incoming = null;
      this.onFileReceived(result);
      return;
    }

    if (type === 'done') {
      const transfer = peer.activeTransfer;
      if (transfer && transfer.kind === 'send' && transfer.id === msg.id && transfer.doneWaiter) {
        transfer.doneWaiter.resolve();
      }
      return;
    }

    if (type === 'cancel' || type === 'error') {
      const incoming = peer.incoming;
      if (incoming && incoming.id === msg.id) {
        peer.incoming = null;
        this.onFileError({ peerId: peer.id, code: msg.code || 'canceled', message: msg.code || 'canceled' });
      }
      const transfer = peer.activeTransfer;
      if (transfer && transfer.kind === 'send' && transfer.id === msg.id) {
        const err = codedError(msg.code || 'canceled', msg.code || 'canceled');
        transfer.acceptWaiter?.reject(err);
        transfer.doneWaiter?.reject(err);
        this.failTransfer(peer, transfer, err);
      }
    }
  }

  handleChunkBinary(peer, bytes) {
    const incoming = peer.incoming;
    if (!incoming || incoming.pendingIndex === null) return;
    const channel = peer.channel;
    const index = incoming.pendingIndex;
    if (index !== incoming.nextIndex) {
      if (channel) sendControl(channel, { t: 'cancel', id: incoming.id, code: 'protocol_error' });
      peer.incoming = null;
      return;
    }
    const expected = Math.min(incoming.plan.chunkSize, incoming.size - index * incoming.plan.chunkSize);
    if (bytes.byteLength !== expected) {
      if (channel) sendControl(channel, { t: 'cancel', id: incoming.id, code: 'protocol_error' });
      peer.incoming = null;
      return;
    }
    incoming.pendingIndex = null;
    incoming.chunks[index] = bytes.slice();
    incoming.received += bytes.byteLength;
    incoming.nextIndex++;
    this.onFileProgress({
      peerId: peer.id,
      direction: 'receive',
      id: incoming.id,
      name: incoming.name,
      received: incoming.received,
      total: incoming.size,
    });
  }

  sendFile(peerId, file, { onProgress, signal } = {}) {
    if (this.destroyed) return Promise.reject(codedError('Peer manager destroyed', 'peer_unavailable'));
    const peer = this.peers.get(peerId);
    if (!peer) return Promise.reject(codedError('Peer not found', 'peer_unavailable'));
    if (!file || typeof file.size !== 'number' || !Number.isInteger(file.size) || file.size < 0) {
      return Promise.reject(codedError('Invalid file', 'invalid'));
    }
    if (file.size > LIMITS.MAX_FILE_BYTES) return Promise.reject(codedError('File too large', 'too_large'));
    let plan;
    try { plan = buildChunkPlan(file.size); } catch (err) { return Promise.reject(err); }
    const name = sanitizeFileName(file.name);
    return new Promise((resolve, reject) => {
      const job = { file, name, size: file.size, plan, onProgress, signal, resolve, reject, canceled: false };
      const onAbort = () => {
        if (job.canceled) return;
        job.canceled = true;
        const idx = peer.queue.indexOf(job);
        if (idx !== -1) peer.queue.splice(idx, 1);
        if (peer.activeTransfer && peer.activeTransfer.kind === 'send' && peer.activeTransfer.job === job) {
          this.cancelPeerTransfer(peer);
        }
        reject(codedError('File transfer canceled', 'canceled'));
      };
      if (signal) {
        if (signal.aborted) { reject(codedError('File transfer canceled', 'canceled')); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      job.cleanup = () => signal?.removeEventListener('abort', onAbort);
      if (peer.channel?.readyState === 'open' && !peer.activeTransfer) {
        peer.queue.push(job);
        this.processQueue(peer);
        return;
      }
      if (!peer.rtc) {
        if (!peer.initiator) {
          job.cleanup?.();
          reject(codedError('Peer is not connected', 'peer_unavailable'));
          return;
        }
        this.ensureConnection(peer);
      }
      peer.queue.push(job);
    });
  }

  processQueue(peer) {
    if (this.destroyed || peer.activeTransfer) return;
    if (!peer.channel || peer.channel.readyState !== 'open') return;
    let job = peer.queue.shift();
    while (job && (job.canceled || job.signal?.aborted)) {
      job.reject(codedError('File transfer canceled', 'canceled'));
      job = peer.queue.shift();
    }
    if (!job) return;
    const transfer = {
      kind: 'send',
      id: randomHex(8),
      job,
      name: job.name,
      size: job.size,
      plan: job.plan,
      sent: 0,
      canceled: false,
      channel: peer.channel,
      acceptWaiter: null,
      doneWaiter: null,
    };
    peer.activeTransfer = transfer;
    this.runSend(peer, transfer)
      .then(() => {
        this.failTransfer(peer, transfer, null, true);
        job.cleanup?.();
        job.resolve();
        this.processQueue(peer);
      })
      .catch(err => {
        this.failTransfer(peer, transfer, err, true);
        job.cleanup?.();
        job.reject(err);
        this.processQueue(peer);
      });
  }

  async waitForWaiter(transfer, kind, timeoutMs) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const err = codedError(`${kind} timeout`, 'timeout');
        if (transfer[kind]) transfer[kind] = null;
        reject(err);
      }, timeoutMs);
      const waiter = {
        resolve: () => {
          clearTimeout(timer);
          if (transfer[kind] === waiter) transfer[kind] = null;
          resolve();
        },
        reject: err => {
          clearTimeout(timer);
          if (transfer[kind] === waiter) transfer[kind] = null;
          reject(err);
        },
      };
      transfer[kind] = waiter;
    });
  }

  async waitWritable(channel, transfer) {
    if (!channel || channel.readyState !== 'open') throw codedError('Data channel closed', 'connection_lost');
    if (channel.bufferedAmount <= HIGH_WATER) return;
    channel.bufferedAmountLowThreshold = LOW_WATER;
    await new Promise((resolve, reject) => {
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        channel.removeEventListener('bufferedamountlow', onLow);
        channel.removeEventListener('close', onClose);
        channel.removeEventListener('error', onClose);
        transfer.wakeWaiter = null;
        if (err) reject(err);
        else resolve();
      };
      const onLow = () => finish();
      const onClose = () => finish(codedError('Data channel closed', 'connection_lost'));
      transfer.wakeWaiter = () => finish(codedError('File transfer canceled', 'canceled'));
      channel.addEventListener('bufferedamountlow', onLow);
      channel.addEventListener('close', onClose);
      channel.addEventListener('error', onClose);
    });
  }

  async runSend(peer, transfer) {
    const channel = transfer.channel;
    const { job } = transfer;
    const control = (obj) => {
      if (!sendControl(channel, obj)) throw codedError('Data channel send failed', 'connection_lost');
    };
    control({ t: 'start', id: transfer.id, name: transfer.name, size: transfer.size });
    await this.waitForWaiter(transfer, 'acceptWaiter', ACCEPT_TIMEOUT_MS);
    if (transfer.canceled) throw codedError('File transfer canceled', 'canceled');
    const { chunkSize, totalChunks } = transfer.plan;
    let lastProgress = 0;
    for (let i = 0; i < totalChunks; i++) {
      if (transfer.canceled) throw codedError('File transfer canceled', 'canceled');
      if (channel.readyState !== 'open') throw codedError('Data channel closed', 'connection_lost');
      await this.waitWritable(channel, transfer);
      if (transfer.canceled) throw codedError('File transfer canceled', 'canceled');
      const start = i * chunkSize;
      const end = Math.min(start + chunkSize, transfer.size);
      const buffer = await readBlobSlice(job.file.slice(start, end));
      if (transfer.canceled) throw codedError('File transfer canceled', 'canceled');
      if (channel.readyState !== 'open') throw codedError('Data channel closed', 'connection_lost');
      control({ t: 'chunk', id: transfer.id, index: i });
      channel.send(buffer);
      transfer.sent += buffer.byteLength;
      const now = Date.now();
      if (job.onProgress && (now - lastProgress > 80 || i === totalChunks - 1)) {
        lastProgress = now;
        job.onProgress(transfer.sent, transfer.size);
      }
    }
    control({ t: 'end', id: transfer.id });
    await this.waitForWaiter(transfer, 'doneWaiter', DONE_TIMEOUT_MS);
    if (job.onProgress) job.onProgress(transfer.size, transfer.size);
  }

  cancelPeerTransfer(peer) {
    const transfer = peer.activeTransfer;
    if (transfer) {
      transfer.canceled = true;
      const channel = transfer.channel;
      if (channel && channel.readyState === 'open') {
        sendControl(channel, { t: 'cancel', id: transfer.id, code: 'canceled' });
      }
      const err = codedError('File transfer canceled', 'canceled');
      transfer.acceptWaiter?.reject(err);
      transfer.doneWaiter?.reject(err);
      transfer.wakeWaiter?.();
      this.failTransfer(peer, transfer, err);
    }
    if (peer.incoming) {
      const incoming = peer.incoming;
      peer.incoming = null;
      if (peer.channel?.readyState === 'open') sendControl(peer.channel, { t: 'cancel', id: incoming.id, code: 'canceled' });
      this.onFileError({ peerId: peer.id, code: 'canceled', message: 'canceled' });
    }
    this.processQueue(peer);
  }

  cancelFile(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.cancelPeerTransfer(peer);
  }

  failActiveTransfer(peer, code) {
    const transfer = peer.activeTransfer;
    if (!transfer) return;
    const err = codedError(code || 'connection_lost', code || 'connection_lost');
    transfer.canceled = true;
    transfer.acceptWaiter?.reject(err);
    transfer.doneWaiter?.reject(err);
    transfer.wakeWaiter?.();
    this.failTransfer(peer, transfer, err);
  }

  failTransfer(peer, transfer, _err, _alreadyRejected = false) {
    if (!peer || peer.activeTransfer !== transfer) return;
    peer.activeTransfer = null;
    transfer?.job?.cleanup?.();
  }

  measureLatency() {
    for (const peer of this.peers.values()) {
      if (peer.channel?.readyState === 'open') {
        try { peer.channel.send(`PING:${Date.now()}`); } catch (_) {}
      }
    }
  }

  getPeerStats(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return null;
    return {
      state: peer.state,
      latency: peer.latency,
      connected: peer.state === 'connected' && peer.channel?.readyState === 'open',
      queued: peer.queue.length,
      transferring: !!peer.activeTransfer,
    };
  }
}
