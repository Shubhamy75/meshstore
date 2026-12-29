import { CONFIG, randomId, detectDeviceName } from './config.js';
import { LocalStorageEngine } from './storage.js';
import { streamFileChunks, verifyChunk, reassembleBlob, compressIfSmaller, decompressBlob, encryptWithPassword, decryptWithPassword } from './chunker.js';

const BINARY_KIND_RESPONSE = 1;
const BINARY_KIND_PUT = 2;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function encodeBinaryFrame(kind, id, bytes) {
  const idBytes = textEncoder.encode(id);
  const frame = new Uint8Array(2 + idBytes.length + bytes.byteLength);
  frame[0] = kind;
  frame[1] = idBytes.length;
  frame.set(idBytes, 2);
  frame.set(bytes, 2 + idBytes.length);
  return frame.buffer;
}

function decodeBinaryFrame(buffer) {
  const view = new Uint8Array(buffer);
  const kind = view[0];
  const idLen = view[1];
  const id = textDecoder.decode(view.subarray(2, 2 + idLen));
  const payload = view.subarray(2 + idLen);
  return { kind, id, payload };
}

function concatUint8Arrays(arrays, totalLength) {
  const out = new Uint8Array(totalLength);
  let offset = 0;
  for (const arr of arrays) {
    out.set(arr, offset);
    offset += arr.byteLength;
  }
  return out.buffer;
}

function uint8ToBase64(bytes) {
  let binary = '';
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function base64ToArrayBuffer(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

const RELAY_FALLBACK_MS = 4500;

export class MeshStoreNode {
  constructor(callbacks = {}) {
    this.cb = callbacks; // { onStateChange, onLog, onTransfer }
    this.storage = new LocalStorageEngine();

    this.room = 'default';
    this.peerId = '';
    this.deviceName = '';
    this.quotaBytes = CONFIG.DEFAULT_QUOTA_MB * 1024 * 1024;
    this.replicationMode = CONFIG.DEFAULT_REPLICATION_MODE;
    this.replicationFactor = CONFIG.DEFAULT_REPLICATION_FACTOR;

    this.ws = null;
    this.wsConnected = false;
    this.reconnectTimer = null;
    this.healTimer = null;
    this.healingInProgress = false;
    this.destroyed = false;

    // peerId -> PeerEntry
    this.peers = new Map();

    // Pending chunk fetches (reqId -> { resolve, reject, timer, hash, chunks, received, size, fromPeer })
    this.pendingRequests = new Map();

    // Incoming chunk PUT transfers (transferId -> { hash, size, chunks, received, fromPeerId })
    this.incomingPuts = new Map();

    // Pending outbound PUT acks (transferId -> { resolve, reject, timer })
    this.pendingPutAcks = new Map();

    // In-flight chunk heals to avoid duplicate requests
    this.healingHashes = new Set();

    // Local manifest cache (fileId -> record)
    this.manifest = new Map();

    // Zero-copy live seeded files (fileId -> File) served directly from disk without using IndexedDB space
    this.seededFiles = new Map();
    // hash -> { file, offset, length, fileId }
    this.seededChunkMap = new Map();

    // Browser storage estimate cache
    this.browserEstimate = { quota: 0, usage: 0 };
  }

  log(message, level = 'info') {
    if (this.cb.onLog) this.cb.onLog({ time: new Date(), message, level });
  }

  emitChange() {
    if (this.cb.onStateChange) this.cb.onStateChange(this.getSnapshot());
  }

  async init(room = 'default') {
    this.room = (room || 'default').slice(0, 64).trim() || 'default';
    await this.storage.open();

    // Restore or create persistent local identity
    this.peerId = await this.storage.getMeta('peerId');
    if (!this.peerId) {
      this.peerId = randomId('dev');
      await this.storage.setMeta('peerId', this.peerId);
    }

    this.deviceName = await this.storage.getMeta('deviceName');
    if (!this.deviceName) {
      this.deviceName = `${detectDeviceName()}-${this.peerId.slice(-4)}`;
      await this.storage.setMeta('deviceName', this.deviceName);
    }

    const savedQuotaMB = await this.storage.getMeta('quotaMB', CONFIG.DEFAULT_QUOTA_MB);
    this.quotaBytes = Math.max(10, Number(savedQuotaMB) || CONFIG.DEFAULT_QUOTA_MB) * 1024 * 1024;

    this.replicationMode = await this.storage.getMeta('replicationMode', CONFIG.DEFAULT_REPLICATION_MODE);
    this.replicationFactor = Number(await this.storage.getMeta('replicationFactor', CONFIG.DEFAULT_REPLICATION_FACTOR)) || 2;

    this.browserEstimate = await this.storage.getBrowserEstimate();
    await this._reloadManifest();

    this.connectSignaling();
    this._setupLifecycleListeners();

    if (this.healTimer) clearInterval(this.healTimer);
    this.healTimer = setInterval(() => {
      this.reconcileAndHeal().catch(() => {});
    }, CONFIG.HEAL_INTERVAL_MS);

    this.log(`Device "${this.deviceName}" initialized with ${Math.round(this.quotaBytes / (1024 * 1024))} MB quota.`, 'success');
    this.emitChange();
  }

  async _reloadManifest() {
    const records = await this.storage.getAllManifestRecords();
    this.manifest.clear();
    for (const r of records) {
      this.manifest.set(r.id, r);
    }
  }

  _setupLifecycleListeners() {
    if (this._lifecycleBound) return;
    this._lifecycleBound = true;
    this._wakeLock = null;
    this._activeTransfers = 0;

    const handleResume = () => {
      if (this.destroyed || document.visibilityState === 'hidden') return;
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
        clearTimeout(this.reconnectTimer);
        this.connectSignaling();
      } else if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: 'ping' }));
      }
      this.reconcileAndHeal().catch(() => {});
      if (this._activeTransfers > 0) this._acquireWakeLock();
    };

    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('online', handleResume);
    window.addEventListener('pageshow', handleResume);
  }

  async _acquireWakeLock() {
    this._activeTransfers = (this._activeTransfers || 0) + 1;
    if (this._wakeLock || typeof navigator === 'undefined' || !navigator.wakeLock) return;
    try {
      this._wakeLock = await navigator.wakeLock.request('screen');
      this._wakeLock.addEventListener('release', () => {
        this._wakeLock = null;
      });
    } catch {
      // Unsupported or blocked (e.g. low battery / background tab)
    }
  }

  _releaseWakeLock() {
    this._activeTransfers = Math.max(0, (this._activeTransfers || 0) - 1);
    if (this._activeTransfers === 0 && this._wakeLock) {
      this._wakeLock.release().catch(() => {});
      this._wakeLock = null;
    }
  }

  hasLocalOrSeededChunk(hash) {
    return this.storage.hasChunk(hash) || this.seededChunkMap.has(hash);
  }

  async getLocalOrSeededChunk(hash) {
    const cached = await this.storage.getChunk(hash);
    if (cached) return { data: cached, fromSeed: false };
    const seed = this.seededChunkMap.get(hash);
    if (seed && seed.file) {
      try {
        const data = await seed.file.slice(seed.offset, seed.offset + seed.length).arrayBuffer();
        return { data, fromSeed: true };
      } catch {
        // File handle may have become unreadable
        this.seededChunkMap.delete(hash);
      }
    }
    return null;
  }

  getAnnouncedChunkHashes() {
    const set = new Set(this.storage.getChunkHashes());
    for (const h of this.seededChunkMap.keys()) set.add(h);
    return Array.from(set);
  }

  _unseedFile(fileId) {
    this.seededFiles.delete(fileId);
    const removed = [];
    for (const [hash, entry] of this.seededChunkMap.entries()) {
      if (entry.fileId === fileId) {
        this.seededChunkMap.delete(hash);
        if (!this.storage.hasChunk(hash)) {
          removed.push(hash);
        }
      }
    }
    return removed;
  }

  getLocalMeta() {
    const freeBytes = Math.max(0, this.quotaBytes - this.storage.usedBytes);
    return {
      peerId: this.peerId,
      name: this.deviceName,
      quotaBytes: this.quotaBytes,
      usedBytes: this.storage.usedBytes,
      freeBytes,
      chunkCount: this.storage.getChunkCount(),
      replicationMode: this.replicationMode,
      browserQuota: this.browserEstimate.quota,
    };
  }

  async setDeviceName(name) {
    const clean = String(name || '').trim().slice(0, 48);
    if (!clean) return;
    this.deviceName = clean;
    await this.storage.setMeta('deviceName', clean);
    this._broadcastMeta();
    this.log(`Renamed this device to "${clean}".`);
    this.emitChange();
  }

  async setQuotaMB(mb) {
    const clamped = Math.max(10, Math.min(4096, Math.round(Number(mb) || CONFIG.DEFAULT_QUOTA_MB)));
    this.quotaBytes = clamped * 1024 * 1024;
    await this.storage.setMeta('quotaMB', clamped);
    this._broadcastMeta();
    this.log(`Updated allocated storage quota to ${clamped} MB.`);
    this.emitChange();
    this.reconcileAndHeal().catch(() => {});
  }

  async setReplicationMode(mode) {
    if (mode !== 'mirror' && mode !== 'balanced') return;
    this.replicationMode = mode;
    await this.storage.setMeta('replicationMode', mode);
    this._broadcastMeta();
    this.log(`Switched replication strategy to "${mode === 'mirror' ? 'Full Mirror (max HA)' : 'Capacity-Weighted Balanced'}".`);
    this.emitChange();
    this.reconcileAndHeal().catch(() => {});
  }

  async switchRoom(newRoom) {
    const clean = String(newRoom || 'default').slice(0, 64).trim() || 'default';
    if (clean === this.room) return;
    this.room = clean;
    this.log(`Switching mesh room to "${clean}"...`);
    this._closeAllPeers();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this.connectSignaling();
    this.emitChange();
  }

  // --- Signaling ---

  connectSignaling() {
    if (this.destroyed) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${location.host}`;

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        this.wsConnected = true;
        clearInterval(this.wsPingTimer);
        this.wsPingTimer = setInterval(() => {
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ type: 'ping' }));
          }
        }, 20000);
        ws.send(JSON.stringify({
          type: 'join',
          room: this.room,
          peerId: this.peerId,
          name: this.deviceName,
          meta: this.getLocalMeta(),
        }));
        this.log(`Connected to signaling server (room: "${this.room}").`, 'success');
        this.emitChange();
      };

      ws.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        this._handleSignalingMessage(msg);
      };

      ws.onclose = () => {
        this.wsConnected = false;
        clearInterval(this.wsPingTimer);
        this.log('Signaling connection lost. Retrying in 2s...', 'warn');
        this.emitChange();
        if (!this.destroyed) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = setTimeout(() => this.connectSignaling(), 2000);
        }
      };

      ws.onerror = () => {
        // onclose will handle reconnect
      };
    } catch {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connectSignaling(), 2500);
    }
  }

  _sendSignal(toPeerId, data) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'signal', to: toPeerId, data }));
    }
  }

  _broadcastMeta() {
    const meta = this.getLocalMeta();
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ type: 'meta-update', name: this.deviceName, meta }));
    }
    this._broadcastDC({ type: 'hello', meta });
  }

  _handleSignalingMessage(msg) {
    if (msg.type === 'welcome') {
      const list = msg.peers || [];
      const activeIds = new Set(list.map((p) => p.peerId));
      for (const [peerId, existing] of Array.from(this.peers.entries())) {
        const dcOpen = existing.dc && existing.dc.readyState === 'open';
        if (!activeIds.has(peerId) && !dcOpen) {
          this._removePeer(peerId, true);
        }
      }
      this.log(`Joined room "${msg.room}" — ${list.length + 1} device(s) online.`);
      for (const p of list) {
        const existing = this.peers.get(p.peerId);
        if (existing) {
          if (p.name) existing.name = p.name;
          if (p.meta) existing.meta = { ...existing.meta, ...p.meta };
          if (existing.dc && existing.dc.readyState === 'open') continue;
          this._removePeer(p.peerId, true);
        }
        this._ensurePeer(p.peerId, p.name, p.meta, true);
      }
      this.emitChange();
      return;
    }

    if (msg.type === 'peer-joined') {
      const p = msg.peer;
      if (p && p.peerId !== this.peerId) {
        const existing = this.peers.get(p.peerId);
        if (existing) {
          if (p.name) existing.name = p.name;
          if (p.meta) existing.meta = { ...existing.meta, ...p.meta };
          if (existing.dc && existing.dc.readyState === 'open') {
            this.emitChange();
            return;
          }
          this._removePeer(p.peerId, true);
        }
        this.log(`Device joined: ${p.name} (${p.peerId.slice(-4)})`, 'info');
        this._ensurePeer(p.peerId, p.name, p.meta, true);
        this.emitChange();
      }
      return;
    }

    if (msg.type === 'peer-updated') {
      const p = msg.peer;
      const entry = this.peers.get(p.peerId);
      if (entry) {
        entry.name = p.name;
        entry.meta = { ...entry.meta, ...p.meta };
        this.emitChange();
      }
      return;
    }

    if (msg.type === 'peer-left') {
      this._removePeer(msg.peerId);
      return;
    }

    if (msg.type === 'signal') {
      const from = msg.from;
      const data = msg.data;
      if (!from || !data) return;
      const entry = this._ensurePeer(from, `Peer-${from.slice(-4)}`, {}, false);
      this._handleRtcSignal(entry, data);
      return;
    }

    if (msg.type === 'relay-json') {
      const from = msg.from;
      if (!from || !msg.payload) return;
      const entry = this._ensurePeer(from, `Peer-${from.slice(-4)}`, {}, false);
      const dcOpen = entry.dc && entry.dc.readyState === 'open';
      if (!dcOpen && entry.transport !== 'relay') {
        clearTimeout(entry.relayTimer);
        entry.transport = 'none';
        this._activateRelayTransport(entry);
      }
      this._handleDCMessage(entry, msg.payload);
      return;
    }

    if (msg.type === 'relay-bin') {
      const from = msg.from;
      if (!from || typeof msg.data !== 'string') return;
      const entry = this._ensurePeer(from, `Peer-${from.slice(-4)}`, {}, false);
      const buf = base64ToArrayBuffer(msg.data);
      this._handleDCBinary(entry, buf);
    }
  }

  // --- WebRTC Peer Management ---

  _ensurePeer(peerId, name, meta, initiateIfAppropriate) {
    let entry = this.peers.get(peerId);
    if (entry) {
      if (name) entry.name = name;
      if (meta) entry.meta = { ...entry.meta, ...meta };
      return entry;
    }

    const pc = new RTCPeerConnection({ iceServers: CONFIG.ICE_SERVERS });
    const isOfferer = this.peerId < peerId;

    entry = {
      peerId,
      name: name || `Peer-${peerId.slice(-4)}`,
      meta: meta || {},
      pc,
      dc: null,
      state: 'connecting', // connecting | open | closed
      transport: 'none', // none | webrtc | relay
      relayTimer: null,
      chunks: new Set(),
      pendingIce: [],
      isOfferer,
      connectedAt: null,
    };

    // If direct WebRTC UDP is blocked (e.g. strict 4G/5G NAT), fall back to pass-through WS relay.
    entry.relayTimer = setTimeout(() => {
      if (entry.transport === 'none' && this.peers.has(peerId) && this.wsConnected) {
        this._activateRelayTransport(entry);
      }
    }, RELAY_FALLBACK_MS);

    this.peers.set(peerId, entry);

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this._sendSignal(peerId, { candidate: event.candidate });
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.peers.get(peerId) !== entry) return;
      if (entry.transport === 'relay') return;
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed') {
        if (this.wsConnected) {
          clearTimeout(entry.relayTimer);
          entry.transport = 'none';
          this._activateRelayTransport(entry);
        } else {
          this._removePeer(peerId);
        }
      } else if (st === 'disconnected' && entry.transport === 'webrtc') {
        entry.state = 'connecting';
        this.emitChange();
      }
    };

    if (isOfferer) {
      const dc = pc.createDataChannel('meshstore', { ordered: true });
      this._setupDataChannel(entry, dc);
      if (initiateIfAppropriate) {
        this._createAndSendOffer(entry);
      }
    } else {
      pc.ondatachannel = (event) => {
        this._setupDataChannel(entry, event.channel);
      };
    }

    return entry;
  }

  async _createAndSendOffer(entry) {
    try {
      const offer = await entry.pc.createOffer();
      await entry.pc.setLocalDescription(offer);
      this._sendSignal(entry.peerId, { sdp: entry.pc.localDescription });
    } catch (err) {
      this.log(`WebRTC offer failed for ${entry.name}: ${err.message}`, 'error');
    }
  }

  async _handleRtcSignal(entry, data) {
    try {
      if (data.sdp) {
        const desc = new RTCSessionDescription(data.sdp);
        await entry.pc.setRemoteDescription(desc);

        // Flush any queued ICE candidates
        while (entry.pendingIce.length > 0) {
          const cand = entry.pendingIce.shift();
          await entry.pc.addIceCandidate(cand);
        }

        if (desc.type === 'offer') {
          const answer = await entry.pc.createAnswer();
          await entry.pc.setLocalDescription(answer);
          this._sendSignal(entry.peerId, { sdp: entry.pc.localDescription });
        }
      } else if (data.candidate) {
        const cand = new RTCIceCandidate(data.candidate);
        if (entry.pc.remoteDescription && entry.pc.remoteDescription.type) {
          await entry.pc.addIceCandidate(cand);
        } else {
          entry.pendingIce.push(cand);
        }
      }
    } catch (err) {
      this.log(`WebRTC signal error (${entry.name}): ${err.message}`, 'error');
    }
  }

  _setupDataChannel(entry, dc) {
    entry.dc = dc;
    dc.binaryType = 'arraybuffer';
    dc.bufferedAmountLowThreshold = CONFIG.MAX_BUFFERED_BYTES / 2;

    dc.onopen = () => {
      clearTimeout(entry.relayTimer);
      entry.transport = 'webrtc';
      entry.state = 'open';
      entry.connectedAt = Date.now();
      this.log(`P2P link open with ${entry.name} (direct WebRTC).`, 'success');

      // Exchange identity, manifest CRDT state, and chunk inventory (chunked under 16 KB/msg)
      this._sendInitialSync(entry);

      this.emitChange();
    };

    dc.onmessage = (event) => {
      if (typeof event.data === 'string') {
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        this._handleDCMessage(entry, msg);
      } else if (event.data instanceof ArrayBuffer) {
        this._handleDCBinary(entry, event.data);
      }
    };

    dc.onclose = () => {
      if (this.peers.get(entry.peerId) !== entry) return;
      if (entry.transport === 'relay') return;
      if (this.wsConnected) {
        clearTimeout(entry.relayTimer);
        entry.transport = 'none';
        this._activateRelayTransport(entry);
      } else {
        this._removePeer(entry.peerId);
      }
    };

    dc.onerror = (ev) => {
      const msg = ev?.error?.message || ev?.message || '';
      if (msg) this.log(`DataChannel error with ${entry.name}: ${msg}`, 'warn');
    };
  }

  _sendInitialSync(entry) {
    this._sendDC(entry, { type: 'hello', meta: this.getLocalMeta() });

    const BATCH = 150; // ~10 KB per JSON message — always safe for WebRTC SCTP limits

    for (const rec of this.manifest.values()) {
      const hashes = Array.isArray(rec.chunkHashes) ? rec.chunkHashes : [];
      if (hashes.length <= BATCH) {
        this._sendDC(entry, { type: 'manifest-sync', records: [rec] });
      } else {
        const syncId = randomId('ms');
        const meta = { ...rec, chunkHashes: undefined };
        const totalParts = Math.ceil(hashes.length / BATCH);
        for (let p = 0; p < totalParts; p++) {
          this._sendDC(entry, {
            type: 'manifest-sync-part',
            syncId,
            part: p,
            totalParts,
            meta: p === 0 ? meta : undefined,
            hashes: hashes.slice(p * BATCH, (p + 1) * BATCH),
          });
        }
      }
    }

    const allHashes = this.getAnnouncedChunkHashes();
    if (allHashes.length === 0) {
      this._sendDC(entry, { type: 'chunk-inventory', hashes: [] });
    } else {
      for (let i = 0; i < allHashes.length; i += BATCH) {
        this._sendDC(entry, {
          type: i === 0 ? 'chunk-inventory' : 'chunk-inventory-add',
          hashes: allHashes.slice(i, i + BATCH),
        });
      }
    }
  }

  _activateRelayTransport(entry) {
    if (entry.dc && entry.dc.readyState === 'open') return;
    if (entry.transport === 'relay' || entry.transport === 'webrtc') return;
    entry.transport = 'relay';
    entry.state = 'open';
    entry.connectedAt = Date.now();
    this.log(`Connected to ${entry.name} via pass-through relay (strict NAT fallback).`, 'warn');

    this._sendInitialSync(entry);

    this.emitChange();
  }

  _removePeer(peerId, silent = false) {
    const entry = this.peers.get(peerId);
    if (!entry) return;
    clearTimeout(entry.relayTimer);
    this.peers.delete(peerId);
    try {
      if (entry.dc) entry.dc.close();
      entry.pc.close();
    } catch {
      // ignore
    }

    // Fail any pending chunk requests directed to this peer
    for (const [reqId, req] of this.pendingRequests.entries()) {
      if (req.fromPeer === peerId) {
        clearTimeout(req.timer);
        this.pendingRequests.delete(reqId);
        req.reject(new Error(`Peer ${entry.name} disconnected`));
      }
    }

    if (!silent) {
      this.log(`Device disconnected: ${entry.name}. Checking replicas for auto-healing...`, 'warn');
      this.emitChange();

      // Immediately trigger self-healing when a peer disconnects
      setTimeout(() => this.reconcileAndHeal().catch(() => {}), 350);
    }
  }

  _closeAllPeers() {
    for (const peerId of Array.from(this.peers.keys())) {
      this._removePeer(peerId);
    }
  }

  _sendDC(entry, obj) {
    if (!entry) return false;
    if (entry.transport !== 'relay' && entry.dc && entry.dc.readyState === 'open') {
      try {
        entry.dc.send(JSON.stringify(obj));
        return true;
      } catch {
        // Fall through to relay if available
      }
    }
    if (entry.transport === 'relay' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        this.ws.send(JSON.stringify({ type: 'relay-json', to: entry.peerId, payload: obj }));
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  _broadcastDC(obj) {
    for (const entry of this.peers.values()) {
      if (entry.state === 'open') {
        this._sendDC(entry, obj);
      }
    }
  }

  async _waitForDrain(dc) {
    if (dc.bufferedAmount <= CONFIG.MAX_BUFFERED_BYTES) return;
    await new Promise((resolve) => {
      const handler = () => {
        dc.removeEventListener('bufferedamountlow', handler);
        resolve();
      };
      dc.addEventListener('bufferedamountlow', handler);
      // Safety fallback in case event doesn't fire
      setTimeout(() => {
        dc.removeEventListener('bufferedamountlow', handler);
        resolve();
      }, 200);
    });
  }

  async _sendBinaryChunk(entry, kind, id, arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const frameSize = CONFIG.FRAME_SIZE;

    if (entry.transport !== 'relay' && entry.dc && entry.dc.readyState === 'open') {
      const dc = entry.dc;
      for (let offset = 0; offset < bytes.byteLength; offset += frameSize) {
        await this._waitForDrain(dc);
        if (dc.readyState !== 'open') throw new Error('DataChannel closed mid-transfer');
        const slice = bytes.subarray(offset, Math.min(offset + frameSize, bytes.byteLength));
        dc.send(encodeBinaryFrame(kind, id, slice));
      }
      if (bytes.byteLength === 0) {
        dc.send(encodeBinaryFrame(kind, id, new Uint8Array(0)));
      }
      return;
    }

    if (entry.transport === 'relay' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      for (let offset = 0; offset < bytes.byteLength; offset += frameSize) {
        if (this.ws.readyState !== WebSocket.OPEN) throw new Error('Relay WebSocket closed mid-transfer');
        const slice = bytes.subarray(offset, Math.min(offset + frameSize, bytes.byteLength));
        const frame = new Uint8Array(encodeBinaryFrame(kind, id, slice));
        this.ws.send(JSON.stringify({
          type: 'relay-bin',
          to: entry.peerId,
          data: uint8ToBase64(frame),
        }));
      }
      if (bytes.byteLength === 0) {
        const frame = new Uint8Array(encodeBinaryFrame(kind, id, new Uint8Array(0)));
        this.ws.send(JSON.stringify({
          type: 'relay-bin',
          to: entry.peerId,
          data: uint8ToBase64(frame),
        }));
      }
      return;
    }

    throw new Error('Peer channel closed');
  }

  // --- DataChannel Protocol Handlers ---

  async _handleDCMessage(entry, msg) {
    switch (msg.type) {
      case 'hello': {
        if (msg.meta) {
          entry.meta = { ...entry.meta, ...msg.meta };
          if (msg.meta.name) entry.name = msg.meta.name;
          this.emitChange();
        }
        break;
      }

      case 'manifest-sync': {
        const records = Array.isArray(msg.records) ? msg.records : [];
        let changedCount = 0;
        let deletedCount = 0;
        for (const rec of records) {
          const res = await this.storage.mergeManifestRecord(rec);
          if (res.changed) {
            this.manifest.set(rec.id, res.record);
            changedCount++;
            if (res.record.deleted) deletedCount++;
          }
        }
        if (deletedCount > 0) {
          await this._runLocalGC();
        }
        if (changedCount > 0) {
          this.log(`Synced ${changedCount} file record(s) from ${entry.name}.`);
          this.emitChange();
        }
        this.reconcileAndHeal().catch(() => {});
        break;
      }

      case 'manifest-update': {
        const rec = msg.record;
        if (!rec) break;
        const res = await this.storage.mergeManifestRecord(rec);
        if (res.changed) {
          this.manifest.set(rec.id, res.record);
          if (res.record.deleted) {
            this.log(`Remote delete: "${res.record.name}" removed by peer.`, 'warn');
            await this._runLocalGC();
          } else {
            this.log(`New file announced: "${res.record.name}" from ${entry.name}.`, 'info');
          }
          this.emitChange();
          this.reconcileAndHeal().catch(() => {});
        }
        break;
      }

      case 'manifest-sync-part': {
        const { syncId, part, totalParts, meta, hashes } = msg;
        if (!syncId || !Array.isArray(hashes)) break;
        if (!this._pendingManifestParts) this._pendingManifestParts = new Map();
        let acc = this._pendingManifestParts.get(syncId);
        if (!acc) {
          acc = { meta: null, totalParts: totalParts || 1, parts: new Array(totalParts || 1), received: 0 };
          this._pendingManifestParts.set(syncId, acc);
        }
        if (meta) acc.meta = meta;
        if (acc.parts[part] === undefined) {
          acc.parts[part] = hashes;
          acc.received++;
        }
        if (acc.received >= acc.totalParts && acc.meta) {
          this._pendingManifestParts.delete(syncId);
          const fullRecord = { ...acc.meta, chunkHashes: acc.parts.flat() };
          const res = await this.storage.mergeManifestRecord(fullRecord);
          if (res.changed) {
            this.manifest.set(fullRecord.id, res.record);
            if (res.record.deleted) await this._runLocalGC();
            this.log(`Synced large file record "${res.record.name}" from ${entry.name}.`);
            this.emitChange();
          }
          this.reconcileAndHeal().catch(() => {});
        }
        break;
      }

      case 'chunk-inventory': {
        const hashes = Array.isArray(msg.hashes) ? msg.hashes : [];
        entry.chunks = new Set(hashes);
        this.emitChange();
        this.reconcileAndHeal().catch(() => {});
        break;
      }

      case 'chunk-inventory-add': {
        const hashes = Array.isArray(msg.hashes) ? msg.hashes : [];
        for (const h of hashes) entry.chunks.add(h);
        this.emitChange();
        this.reconcileAndHeal().catch(() => {});
        break;
      }

      case 'chunk-have': {
        if (msg.hash) {
          entry.chunks.add(msg.hash);
          if (typeof msg.usedBytes === 'number') {
            entry.meta.usedBytes = msg.usedBytes;
            entry.meta.freeBytes = Math.max(0, (entry.meta.quotaBytes || 0) - msg.usedBytes);
          }
          if (typeof msg.chunkCount === 'number') {
            entry.meta.chunkCount = msg.chunkCount;
          }
          this.emitChange();
        }
        break;
      }

      case 'chunk-drop': {
        if (msg.hash) {
          entry.chunks.delete(msg.hash);
          if (typeof msg.usedBytes === 'number') {
            entry.meta.usedBytes = msg.usedBytes;
            entry.meta.freeBytes = Math.max(0, (entry.meta.quotaBytes || 0) - msg.usedBytes);
          }
          if (typeof msg.chunkCount === 'number') {
            entry.meta.chunkCount = msg.chunkCount;
          }
          this.emitChange();
        }
        break;
      }

      case 'chunk-request': {
        const { reqId, hash } = msg;
        if (!reqId || !hash) break;
        let found = null;
        try {
          found = await this.getLocalOrSeededChunk(hash);
        } catch {
          found = null;
        }
        if (!found) {
          this._sendDC(entry, { type: 'chunk-missing', reqId, hash });
          break;
        }
        const data = found.data;
        this._sendDC(entry, { type: 'chunk-send-start', reqId, hash, size: data.byteLength });
        try {
          await this._sendBinaryChunk(entry, BINARY_KIND_RESPONSE, reqId, data);
        } catch {
          this._sendDC(entry, { type: 'chunk-missing', reqId, hash });
        }
        break;
      }

      case 'chunk-send-start': {
        const pending = this.pendingRequests.get(msg.reqId);
        if (pending) {
          pending.size = msg.size;
          if (pending.received >= pending.size) {
            clearTimeout(pending.timer);
            this.pendingRequests.delete(msg.reqId);
            const full = concatUint8Arrays(pending.chunks, pending.received);
            pending.resolve(full);
          }
        }
        break;
      }

      case 'chunk-missing': {
        const pending = this.pendingRequests.get(msg.reqId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingRequests.delete(msg.reqId);
          entry.chunks.delete(msg.hash);
          pending.reject(new Error(`Peer ${entry.name} does not have chunk`));
        }
        break;
      }

      case 'chunk-put-start': {
        const { transferId, hash, size } = msg;
        if (!transferId || !hash) break;

        // Already have it in IndexedDB or seeded from local disk? Ack immediately!
        if (this.hasLocalOrSeededChunk(hash)) {
          this._sendDC(entry, { type: 'chunk-put-ack', transferId, hash, ok: true, dedup: true });
          break;
        }

        // Check local free space
        const freeBytes = Math.max(0, this.quotaBytes - this.storage.usedBytes);
        if (size > freeBytes) {
          this._sendDC(entry, { type: 'chunk-put-ack', transferId, hash, ok: false, reason: 'quota-full' });
          break;
        }

        this.incomingPuts.set(transferId, {
          hash,
          size,
          received: 0,
          chunks: [],
          fromPeerId: entry.peerId,
        });
        break;
      }

      case 'chunk-put-ack': {
        const pending = this.pendingPutAcks.get(msg.transferId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingPutAcks.delete(msg.transferId);
          if (msg.ok) {
            entry.chunks.add(msg.hash);
            pending.resolve(msg);
          } else {
            pending.reject(new Error(msg.reason || 'rejected'));
          }
        }
        break;
      }

      default:
        break;
    }
  }

  async _handleDCBinary(entry, buffer) {
    const { kind, id, payload } = decodeBinaryFrame(buffer);

    if (kind === BINARY_KIND_RESPONSE) {
      const pending = this.pendingRequests.get(id);
      if (!pending) return;
      pending.chunks.push(payload);
      pending.received += payload.byteLength;
      if (pending.size !== null && pending.received >= pending.size) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(id);
        const full = concatUint8Arrays(pending.chunks, pending.received);
        pending.resolve(full);
      }
      return;
    }

    if (kind === BINARY_KIND_PUT) {
      const incoming = this.incomingPuts.get(id);
      if (!incoming) return;
      incoming.chunks.push(payload);
      incoming.received += payload.byteLength;
      if (incoming.received >= incoming.size) {
        this.incomingPuts.delete(id);
        const full = concatUint8Arrays(incoming.chunks, incoming.received);
        const valid = await verifyChunk(incoming.hash, full);
        if (!valid) {
          this._sendDC(entry, { type: 'chunk-put-ack', transferId: id, hash: incoming.hash, ok: false, reason: 'checksum-mismatch' });
          return;
        }
        await this.storage.putChunk(incoming.hash, full);
        this._sendDC(entry, { type: 'chunk-put-ack', transferId: id, hash: incoming.hash, ok: true });
        this._broadcastDC({
          type: 'chunk-have',
          hash: incoming.hash,
          size: full.byteLength,
          usedBytes: this.storage.usedBytes,
          chunkCount: this.storage.getChunkCount(),
        });
        this.emitChange();
      }
    }
  }

  // --- Chunk Transfer Helpers ---

  _getOpenPeers() {
    return Array.from(this.peers.values()).filter((p) => p.state === 'open');
  }

  _getPeersWithChunk(hash) {
    return this._getOpenPeers().filter((p) => p.chunks.has(hash));
  }

  _fetchChunkFromPeer(entry, hash) {
    return new Promise((resolve, reject) => {
      const reqId = randomId('req');
      const timer = setTimeout(() => {
        this.pendingRequests.delete(reqId);
        reject(new Error(`Timeout fetching chunk from ${entry.name}`));
      }, CONFIG.CHUNK_REQUEST_TIMEOUT_MS);

      this.pendingRequests.set(reqId, {
        resolve,
        reject,
        timer,
        hash,
        size: null,
        received: 0,
        chunks: [],
        fromPeer: entry.peerId,
      });

      const sent = this._sendDC(entry, { type: 'chunk-request', reqId, hash });
      if (!sent) {
        clearTimeout(timer);
        this.pendingRequests.delete(reqId);
        reject(new Error(`Channel closed for ${entry.name}`));
      }
    });
  }

  async _fetchChunkFromAnyPeer(hash) {
    const candidates = this._getPeersWithChunk(hash);
    if (candidates.length === 0) {
      throw new Error(`No online device currently holds chunk ${hash.slice(0, 8)}`);
    }

    // Shuffle slightly to distribute read load across peers
    const shuffled = [...candidates].sort(() => Math.random() - 0.5);
    let lastErr;
    for (const peer of shuffled) {
      try {
        const data = await this._fetchChunkFromPeer(peer, hash);
        const ok = await verifyChunk(hash, data);
        if (!ok) {
          lastErr = new Error(`Integrity check failed from ${peer.name}`);
          continue;
        }
        return { data, fromPeer: peer.name };
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error(`Failed to fetch chunk ${hash.slice(0, 8)}`);
  }

  async _pushChunkToPeer(entry, hash, arrayBuffer) {
    const transferId = randomId('put');
    const ackPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPutAcks.delete(transferId);
        reject(new Error(`PUT ack timeout from ${entry.name}`));
      }, CONFIG.CHUNK_REQUEST_TIMEOUT_MS);
      this.pendingPutAcks.set(transferId, { resolve, reject, timer });
    });

    const sent = this._sendDC(entry, {
      type: 'chunk-put-start',
      transferId,
      hash,
      size: arrayBuffer.byteLength,
    });
    if (!sent) {
      const pending = this.pendingPutAcks.get(transferId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingPutAcks.delete(transferId);
      }
      throw new Error(`Peer ${entry.name} channel not open`);
    }

    await this._sendBinaryChunk(entry, BINARY_KIND_PUT, transferId, arrayBuffer);
    return ackPromise;
  }

  // --- Capacity-Weighted Placement ---

  /**
   * Select target devices for storing a chunk of `size` bytes, weighted by available free space.
   */
  _selectTargetNodes(size) {
    const openPeers = this._getOpenPeers();
    const candidates = [
      {
        isSelf: true,
        peerId: this.peerId,
        name: this.deviceName,
        freeBytes: Math.max(0, this.quotaBytes - this.storage.usedBytes),
        quotaBytes: this.quotaBytes,
        entry: null,
      },
      ...openPeers.map((p) => {
        const q = p.meta.quotaBytes || 0;
        const u = p.meta.usedBytes || 0;
        return {
          isSelf: false,
          peerId: p.peerId,
          name: p.name,
          freeBytes: Math.max(0, q - u),
          quotaBytes: q,
          entry: p,
        };
      }),
    ].filter((n) => n.freeBytes >= size);

    // Sort descending by freeBytes so higher-capacity devices carry more load
    candidates.sort((a, b) => b.freeBytes - a.freeBytes);

    if (this.replicationMode === 'mirror') {
      return candidates;
    }

    // Balanced capacity-weighted mode: pick top `replicationFactor` nodes
    const targetCount = Math.min(candidates.length, Math.max(1, this.replicationFactor));
    return candidates.slice(0, targetCount);
  }

  // --- File Operations ---

  async uploadFile(file, onProgress, opts = {}) {
    if (!file) return null;
    await this._acquireWakeLock();
    try {
      return await this._uploadFileInner(file, onProgress, opts);
    } finally {
      this._releaseWakeLock();
    }
  }

  async _uploadFileInner(file, onProgress, opts = {}) {
    const fileId = randomId('file');
    let { blob: payloadBlob, compression } = await compressIfSmaller(file);
    let encrypted = false;
    let encSalt = null;
    const password = typeof opts.password === 'string' ? opts.password.trim() : '';
    if (password) {
      const enc = await encryptWithPassword(payloadBlob, password);
      payloadBlob = enc.blob;
      encSalt = enc.salt;
      encrypted = true;
    }
    const folder = typeof opts.folder === 'string' ? opts.folder.replace(/^\/+|\/+$/g, '').trim() : '';
    const totalChunks = Math.max(1, Math.ceil(payloadBlob.size / CONFIG.CHUNK_SIZE));
    const compressNote = compression
      ? ` — gzip compressed ${file.size} B → ${payloadBlob.size} B (${Math.round((1 - payloadBlob.size / file.size) * 100)}% saved)`
      : '';
    const encNote = encrypted ? ' [password-encrypted]' : '';
    this.log(`Uploading "${file.name}" (${payloadBlob.size} B, ${totalChunks} chunk${totalChunks === 1 ? '' : 's'}${compressNote}${encNote})...`);

    // Register file handle so this device can serve chunks if local quota is full
    this.seededFiles.set(fileId, payloadBlob);

    const chunkHashes = [];
    const openPeers = this._getOpenPeers();
    let remoteStoredLocations = 0;
    let persistedLocally = 0;

    for await (const chunk of streamFileChunks(payloadBlob)) {
      chunkHashes.push(chunk.hash);

      // Persist chunk in uploader's IndexedDB so refreshing/locking the phone doesn't lose data
      if (!this.storage.hasChunk(chunk.hash)) {
        const freeBytes = Math.max(0, this.quotaBytes - this.storage.usedBytes);
        if (chunk.size <= freeBytes) {
          try {
            await this.storage.putChunk(chunk.hash, chunk.data);
            persistedLocally++;
          } catch {
            // Fall back to in-memory seed pointer if IndexedDB write fails
          }
        }
      }

      // Register live seed pointer as fallback if not persisted locally
      if (!this.storage.hasChunk(chunk.hash) && !this.seededChunkMap.has(chunk.hash)) {
        this.seededChunkMap.set(chunk.hash, {
          file: payloadBlob,
          offset: chunk.index * CONFIG.CHUNK_SIZE,
          length: chunk.size,
          fileId,
        });
      }

      // Announce chunk to connected peers
      this._broadcastDC({
        type: 'chunk-have',
        hash: chunk.hash,
        size: chunk.size,
        usedBytes: this.storage.usedBytes,
        chunkCount: this.getAnnouncedChunkHashes().length,
      });

      // Push replicas to remote peers
      const targets = this._selectTargetNodes(chunk.size);
      const remoteTargets = targets.filter((t) => !t.isSelf && !t.entry.chunks.has(chunk.hash));
      if (remoteTargets.length > 0) {
        const results = await Promise.allSettled(
          remoteTargets.map((t) => this._pushChunkToPeer(t.entry, chunk.hash, chunk.data))
        );
        for (const res of results) {
          if (res.status === 'fulfilled') remoteStoredLocations++;
        }
      }

      if (onProgress) {
        onProgress({
          phase: 'distributing',
          progress: (chunk.index + 1) / chunk.total,
        });
      }
    }

    const record = {
      id: fileId,
      name: file.name,
      folder,
      size: file.size,
      storedSize: payloadBlob.size,
      compression: compression || null,
      encrypted,
      encSalt,
      mime: file.type || 'application/octet-stream',
      chunkHashes,
      updatedAt: Date.now(),
      deleted: false,
      deletedAt: 0,
      uploadedBy: this.deviceName,
      uploadedByPeerId: this.peerId,
    };

    await this.storage.putManifestRecord(record);
    this.manifest.set(record.id, record);
    this._broadcastDC({ type: 'manifest-update', record });

    const totalAvgReplicas = ((remoteStoredLocations + chunkHashes.length) / chunkHashes.length).toFixed(1);
    const localNote = persistedLocally > 0 ? `${persistedLocally}/${chunkHashes.length} chunk(s) saved locally` : 'seeded in memory';
    if (remoteStoredLocations === 0) {
      this.log(
        `Stored "${file.name}" (${localNote}). Sync/Heal will replicate it when another device connects.`,
        persistedLocally === chunkHashes.length ? 'success' : 'warn'
      );
    } else {
      this.log(
        `Uploaded "${file.name}" (${localNote}, avg ${totalAvgReplicas}x total copies across ${openPeers.length + 1} device(s)).`,
        'success'
      );
    }
    this.emitChange();
    return record;
  }

  async retrieveFile(fileId, onProgress, password = '') {
    await this._acquireWakeLock();
    try {
      return await this._retrieveFileInner(fileId, onProgress, password);
    } finally {
      this._releaseWakeLock();
    }
  }

  async _retrieveFileInner(fileId, onProgress, password = '') {
    const record = this.manifest.get(fileId);
    if (!record || record.deleted) {
      throw new Error('File not found or has been deleted.');
    }

    const hashes = record.chunkHashes || [];
    const buffers = new Array(hashes.length);
    const sources = new Map(); // deviceName -> chunk count
    let completed = 0;

    // Fetch chunks with bounded parallelism (12 on direct WebRTC to saturate LAN, 4 on relay)
    const hasRelayOnly = this._getOpenPeers().every((p) => p.transport === 'relay');
    const CONCURRENCY = hasRelayOnly ? 4 : 12;
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < hashes.length) {
        const i = nextIndex++;
        const hash = hashes[i];
        let data = null;
        let sourceName = `${this.deviceName} (local)`;

        const localFound = await this.getLocalOrSeededChunk(hash);
        if (localFound) {
          data = localFound.data;
          sourceName = localFound.fromSeed ? `${this.deviceName} (direct disk)` : `${this.deviceName} (local)`;
        } else {
          let fetched;
          try {
            fetched = await this._fetchChunkFromAnyPeer(hash);
          } catch {
            // One quick retry on transient timeout/jitter
            fetched = await this._fetchChunkFromAnyPeer(hash);
          }
          data = fetched.data;
          sourceName = fetched.fromPeer;

          // Opportunistically cache locally in the background so IndexedDB writes don't throttle LAN speed
          if (!this.storage.hasChunk(hash)) {
            const freeBytes = Math.max(0, this.quotaBytes - this.storage.usedBytes);
            if (this.replicationMode === 'mirror' && data.byteLength <= freeBytes) {
              this.storage.putChunk(hash, data).then(() => {
                this._broadcastDC({
                  type: 'chunk-have',
                  hash,
                  size: data.byteLength,
                  usedBytes: this.storage.usedBytes,
                  chunkCount: this.getAnnouncedChunkHashes().length,
                });
              }).catch(() => {});
            }
          }
        }

        buffers[i] = data;
        sources.set(sourceName, (sources.get(sourceName) || 0) + 1);
        completed++;

        if (onProgress) {
          onProgress(completed / hashes.length);
        }
      }
    };

    const workers = Array.from({ length: Math.min(CONCURRENCY, hashes.length) }, () => worker());
    await Promise.all(workers);

    let blob = reassembleBlob(buffers, record.encrypted ? 'application/octet-stream' : (record.compression === 'gzip' ? 'application/gzip' : record.mime));
    if (record.encrypted) {
      if (!password) {
        throw new Error('Password required to open this file.');
      }
      blob = await decryptWithPassword(blob, password, record.encSalt, record.compression === 'gzip' ? 'application/gzip' : record.mime);
    }
    if (record.compression === 'gzip') {
      blob = await decompressBlob(blob, record.mime);
    }
    return {
      blob,
      record,
      sources: Array.from(sources.entries()).map(([name, count]) => ({ name, count })),
    };
  }

  async deleteFile(fileId) {
    const existing = this.manifest.get(fileId);
    if (!existing) return;

    const now = Date.now();
    const tombstone = {
      ...existing,
      deleted: true,
      deletedAt: now,
      updatedAt: now,
      deletedBy: this.deviceName,
    };

    await this.storage.putManifestRecord(tombstone);
    this.manifest.set(fileId, tombstone);

    // Remove any live disk seed handles for this file
    const unseeded = this._unseedFile(fileId);
    for (const hash of unseeded) {
      this._broadcastDC({
        type: 'chunk-drop',
        hash,
        usedBytes: this.storage.usedBytes,
        chunkCount: this.getAnnouncedChunkHashes().length,
      });
    }

    // Broadcast delete tombstone to all online peers
    this._broadcastDC({ type: 'manifest-update', record: tombstone });

    const removed = await this._runLocalGC();
    this.log(`Deleted "${existing.name}" across the mesh (reclaimed ${removed.length} cached chunk(s)).`, 'warn');
    this.emitChange();
  }

  async _runLocalGC() {
    const removed = await this.storage.garbageCollectChunks();
    for (const hash of removed) {
      this._broadcastDC({
        type: 'chunk-drop',
        hash,
        usedBytes: this.storage.usedBytes,
        chunkCount: this.getAnnouncedChunkHashes().length,
      });
    }
    return removed;
  }

  async wipeLocalDevice() {
    await this.storage.clearAllData();
    this.manifest.clear();
    this.seededFiles.clear();
    this.seededChunkMap.clear();
    this._broadcastDC({ type: 'chunk-inventory', hashes: [] });
    this._broadcastMeta();
    this.log('Cleared local IndexedDB storage on this device.', 'warn');
    this.emitChange();
  }

  // --- Self-Healing / Anti-Entropy Reconciliation ---

  async reconcileAndHeal() {
    if (this.healingInProgress) return;
    const openPeers = this._getOpenPeers();
    if (openPeers.length === 0) return;

    this.healingInProgress = true;
    try {
      const liveFiles = Array.from(this.manifest.values()).filter((r) => !r.deleted);
      let healedCount = 0;

      for (const file of liveFiles) {
        for (const hash of file.chunkHashes || []) {
          if (this.hasLocalOrSeededChunk(hash)) continue;
          if (this.healingHashes.has(hash)) continue;

          const holders = this._getPeersWithChunk(hash);
          if (holders.length === 0) continue;

          // Decide whether this device should pull a replica:
          //  - 'mirror' mode: ALWAYS pull if we have free space (ensures any 1 device can serve everything)
          //  - 'balanced' mode: pull if current replica count < replicationFactor
          const replicaCount = holders.length;
          const shouldPull =
            this.replicationMode === 'mirror' || replicaCount < this.replicationFactor;

          if (!shouldPull) continue;

          const freeBytes = Math.max(0, this.quotaBytes - this.storage.usedBytes);
          if (freeBytes < CONFIG.CHUNK_SIZE / 2) continue;

          this.healingHashes.add(hash);
          try {
            const { data } = await this._fetchChunkFromAnyPeer(hash);
            if (data.byteLength <= Math.max(0, this.quotaBytes - this.storage.usedBytes)) {
              await this.storage.putChunk(hash, data);
              this._broadcastDC({
                type: 'chunk-have',
                hash,
                size: data.byteLength,
                usedBytes: this.storage.usedBytes,
                chunkCount: this.storage.getChunkCount(),
              });
              healedCount++;
            }
          } catch {
            // Will retry on next reconcile cycle
          } finally {
            this.healingHashes.delete(hash);
          }
        }
      }

      if (healedCount > 0) {
        this.log(`Self-healed ${healedCount} chunk(s) to this device for high availability.`, 'success');
        this.emitChange();
      }
    } finally {
      this.healingInProgress = false;
    }
  }

  // --- Snapshot for UI ---

  getSnapshot() {
    const openPeers = this._getOpenPeers();
    const allPeers = [
      {
        peerId: this.peerId,
        name: this.deviceName,
        isSelf: true,
        state: 'open',
        quotaBytes: this.quotaBytes,
        usedBytes: this.storage.usedBytes,
        freeBytes: Math.max(0, this.quotaBytes - this.storage.usedBytes),
        chunkCount: this.storage.getChunkCount(),
        replicationMode: this.replicationMode,
      },
      ...Array.from(this.peers.values()).map((p) => {
        const q = p.meta.quotaBytes || 0;
        const u = p.meta.usedBytes || 0;
        return {
          peerId: p.peerId,
          name: p.name,
          isSelf: false,
          state: p.state,
          transport: p.transport || 'none',
          quotaBytes: q,
          usedBytes: u,
          freeBytes: Math.max(0, q - u),
          chunkCount: p.chunks.size,
          replicationMode: p.meta.replicationMode || 'mirror',
        };
      }),
    ];

    const onlineNodes = allPeers.filter((p) => p.state === 'open');
    const totalQuotaBytes = onlineNodes.reduce((sum, p) => sum + p.quotaBytes, 0);
    const totalUsedBytes = onlineNodes.reduce((sum, p) => sum + p.usedBytes, 0);
    const totalFreeBytes = Math.max(0, totalQuotaBytes - totalUsedBytes);

    // Build live files with real-time chunk availability & replication metrics
    const liveFiles = Array.from(this.manifest.values())
      .filter((r) => !r.deleted)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((file) => {
        const hashes = file.chunkHashes || [];
        let availableChunks = 0;
        let minReplicas = hashes.length > 0 ? Infinity : 0;
        let totalReplicas = 0;
        const holderSet = new Set();

        for (const h of hashes) {
          let holders = 0;
          if (this.hasLocalOrSeededChunk(h)) {
            holders++;
            holderSet.add(this.seededChunkMap.has(h) && !this.storage.hasChunk(h) ? `${this.deviceName} (seed)` : this.deviceName);
          }
          for (const p of openPeers) {
            if (p.chunks.has(h)) {
              holders++;
              holderSet.add(p.name);
            }
          }
          if (holders > 0) availableChunks++;
          if (holders < minReplicas) minReplicas = holders;
          totalReplicas += holders;
        }

        const availabilityPct = hashes.length > 0 ? Math.round((availableChunks / hashes.length) * 100) : 100;
        const avgReplicas = hashes.length > 0 ? totalReplicas / hashes.length : 0;

        return {
          ...file,
          chunkCount: hashes.length,
          availableChunks,
          availabilityPct,
          minReplicas: minReplicas === Infinity ? 0 : minReplicas,
          avgReplicas,
          isSeeded: this.seededFiles.has(file.id),
          holders: Array.from(holderSet),
          status:
            availabilityPct === 100
              ? minReplicas >= 2
                ? 'healthy'
                : 'single-copy'
              : availabilityPct > 0
                ? 'degraded'
                : 'offline',
        };
      });

    const uniqueChunks = new Set();
    for (const f of liveFiles) {
      for (const h of f.chunkHashes || []) uniqueChunks.add(h);
    }

    return {
      wsConnected: this.wsConnected,
      room: this.room,
      onlineCount: onlineNodes.length,
      meshStatus: onlineNodes.length > 0 ? 'online' : 'offline',
      totalQuotaBytes,
      totalUsedBytes,
      totalFreeBytes,
      uniqueChunkCount: uniqueChunks.size,
      self: {
        peerId: this.peerId,
        name: this.deviceName,
        quotaMB: Math.round(this.quotaBytes / (1024 * 1024)),
        usedBytes: this.storage.usedBytes,
        chunkCount: this.storage.getChunkCount(),
        replicationMode: this.replicationMode,
      },
      peers: allPeers,
      files: liveFiles,
    };
  }
}
