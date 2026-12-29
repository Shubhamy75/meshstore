#!/usr/bin/env node
/**
 * MeshStore Desktop Peer — Zero-dependency always-on background storage peer daemon.
 *
 * Connects to the MeshStore signaling server over the built-in Node.js (>=22)
 * global WebSocket API, persists chunks & manifest to local disk, and serves/heals
 * files 24/7 over the existing `relay-json` / `relay-bin` protocol.
 *
 * Environment variables:
 *   MESH_URL       WebSocket signaling URL (default: ws://127.0.0.1:8787)
 *   MESH_ROOM      Room name to join      (default: default)
 *   MESH_NAME      Display name for peer  (default: Daemon-<hostname>)
 *   MESH_DATA_DIR  Local storage path     (default: ~/.meshstore-peer)
 *   MESH_QUOTA_MB  Storage quota in MB    (default: 2048)
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

// --- Wire Protocol Constants ---
const BINARY_KIND_RESPONSE = 1;
const BINARY_KIND_PUT = 2;
const BATCH_SIZE = 150;
const FRAME_SIZE = 16384; // 16 KB binary relay frames
const HEARTBEAT_MS = 20_000;
const RECONNECT_BASE_MS = 1_500;
const RECONNECT_MAX_MS = 30_000;
const CHUNK_HASH_RE = /^[a-f0-9]{64}$/i;

// --- Configuration ---
const MESH_URL = process.env.MESH_URL || 'ws://127.0.0.1:8787';
const MESH_ROOM = (process.env.MESH_ROOM || 'default').slice(0, 64).trim() || 'default';
const MESH_NAME = (process.env.MESH_NAME || `Daemon-${os.hostname()}`).slice(0, 48).trim() || 'Daemon';
const MESH_DATA_DIR = expandHome(process.env.MESH_DATA_DIR || '~/.meshstore-peer');
const MESH_QUOTA_MB = Math.max(1, Number.parseInt(process.env.MESH_QUOTA_MB || '2048', 10) || 2048);
const QUOTA_BYTES = MESH_QUOTA_MB * 1024 * 1024;

const PEER_ID_PATH = path.join(MESH_DATA_DIR, 'peer-id.txt');
const MANIFEST_PATH = path.join(MESH_DATA_DIR, 'manifest.json');
const CHUNKS_DIR = path.join(MESH_DATA_DIR, 'chunks');

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/')) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

function log(msg, level = 'INFO') {
  const ts = new Date().toISOString();
  console.log(`[${ts}] [${level}] ${msg}`);
}

function randomId(prefix = 'id') {
  return `${prefix}-${crypto.randomBytes(8).toString('hex')}`;
}

function isValidHash(hash) {
  return typeof hash === 'string' && CHUNK_HASH_RE.test(hash);
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

// --- Binary Frame Encoding / Decoding ---
function encodeBinaryFrame(kind, id, bytes) {
  const idBuf = Buffer.from(id, 'utf8');
  const payloadBuf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const frame = Buffer.allocUnsafe(2 + idBuf.length + payloadBuf.length);
  frame[0] = kind;
  frame[1] = idBuf.length;
  idBuf.copy(frame, 2);
  payloadBuf.copy(frame, 2 + idBuf.length);
  return frame;
}

function decodeBinaryFrame(buf) {
  const kind = buf[0];
  const idLen = buf[1];
  const id = buf.subarray(2, 2 + idLen).toString('utf8');
  const payload = buf.subarray(2 + idLen);
  return { kind, id, payload };
}

// --- Persistent Disk Storage ---
class DiskStore {
  constructor() {
    this.manifest = new Map();
    this.chunkSizes = new Map(); // hash -> byte size
    this.usedBytes = 0;
  }

  init() {
    fs.mkdirSync(CHUNKS_DIR, { recursive: true });
    this._loadManifest();
    this._scanChunks();
  }

  loadOrCreatePeerId() {
    try {
      if (fs.existsSync(PEER_ID_PATH)) {
        const existing = fs.readFileSync(PEER_ID_PATH, 'utf8').trim();
        if (existing) return existing.slice(0, 64);
      }
    } catch {
      // Fall through to generate a new ID
    }
    const id = `daemon-${crypto.randomUUID()}`;
    fs.writeFileSync(PEER_ID_PATH, id + '\n', 'utf8');
    return id;
  }

  _loadManifest() {
    if (!fs.existsSync(MANIFEST_PATH)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
      if (raw && typeof raw === 'object') {
        for (const [id, rec] of Object.entries(raw)) {
          if (rec && typeof rec === 'object' && rec.id) {
            this.manifest.set(id, rec);
          }
        }
      }
    } catch (err) {
      log(`Failed to read manifest.json: ${err.message}`, 'WARN');
    }
  }

  _saveManifest() {
    const obj = {};
    for (const [id, rec] of this.manifest.entries()) {
      obj[id] = rec;
    }
    const tmp = `${MANIFEST_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
    fs.renameSync(tmp, MANIFEST_PATH);
  }

  _scanChunks() {
    this.chunkSizes.clear();
    this.usedBytes = 0;
    let entries;
    try {
      entries = fs.readdirSync(CHUNKS_DIR, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !isValidHash(ent.name)) continue;
      const hash = ent.name.toLowerCase();
      try {
        const stat = fs.statSync(path.join(CHUNKS_DIR, ent.name));
        this.chunkSizes.set(hash, stat.size);
        this.usedBytes += stat.size;
      } catch {
        // Ignore transient stat error
      }
    }
  }

  _chunkPath(hash) {
    return path.join(CHUNKS_DIR, hash.toLowerCase());
  }

  hasChunk(hash) {
    return isValidHash(hash) && this.chunkSizes.has(hash.toLowerCase());
  }

  getChunkCount() {
    return this.chunkSizes.size;
  }

  getAllChunkHashes() {
    return Array.from(this.chunkSizes.keys());
  }

  getChunkBuffer(hash) {
    if (!this.hasChunk(hash)) return null;
    try {
      return fs.readFileSync(this._chunkPath(hash));
    } catch {
      return null;
    }
  }

  putChunk(hash, buffer) {
    if (!isValidHash(hash)) throw new Error('Invalid chunk hash');
    const key = hash.toLowerCase();
    const target = this._chunkPath(key);
    const tmp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, buffer);
    fs.renameSync(tmp, target);

    const prev = this.chunkSizes.get(key) || 0;
    this.chunkSizes.set(key, buffer.length);
    this.usedBytes += buffer.length - prev;
  }

  deleteChunk(hash) {
    const key = hash.toLowerCase();
    const prev = this.chunkSizes.get(key);
    if (prev === undefined) return false;
    try {
      fs.unlinkSync(this._chunkPath(key));
    } catch {
      // Ignore if already removed
    }
    this.chunkSizes.delete(key);
    this.usedBytes = Math.max(0, this.usedBytes - prev);
    return true;
  }

  mergeManifestRecord(incoming) {
    if (!incoming || !incoming.id) return { changed: false, record: null };
    const existing = this.manifest.get(incoming.id);
    if (!existing) {
      this.manifest.set(incoming.id, incoming);
      this._saveManifest();
      return { changed: true, record: incoming };
    }

    const inTime = Number(incoming.updatedAt || incoming.deletedAt || incoming.createdAt || 0);
    const exTime = Number(existing.updatedAt || existing.deletedAt || existing.createdAt || 0);

    if (inTime > exTime || (inTime === exTime && incoming.deleted && !existing.deleted)) {
      this.manifest.set(incoming.id, incoming);
      this._saveManifest();
      return { changed: true, record: incoming };
    }

    return { changed: false, record: existing };
  }

  runGC() {
    const referenced = new Set();
    for (const rec of this.manifest.values()) {
      if (rec.deleted || !Array.isArray(rec.chunkHashes)) continue;
      for (const h of rec.chunkHashes) {
        if (isValidHash(h)) referenced.add(h.toLowerCase());
      }
    }

    let removed = 0;
    for (const hash of Array.from(this.chunkSizes.keys())) {
      if (!referenced.has(hash)) {
        if (this.deleteChunk(hash)) removed++;
      }
    }
    if (removed > 0) {
      log(`GC removed ${removed} unreferenced chunk(s). Used: ${formatBytes(this.usedBytes)}.`);
    }
    return removed;
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// --- MeshStore Daemon ---
class DesktopPeerDaemon {
  constructor() {
    this.store = new DiskStore();
    this.store.init();
    this.peerId = this.store.loadOrCreatePeerId();

    this.ws = null;
    this.peers = new Map(); // peerId -> { peerId, name, meta, chunks: Set }
    this.incomingPuts = new Map(); // transferId -> { hash, size, received, buffers, fromPeerId }
    this.pendingManifestParts = new Map(); // syncId -> { meta, totalParts, parts, received }

    this.heartbeatTimer = null;
    this.reconnectTimer = null;
    this.reconnectDelay = RECONNECT_BASE_MS;
    this.stopping = false;
  }

  getLocalMeta() {
    return {
      name: MESH_NAME,
      role: 'daemon',
      alwaysOn: true,
      quotaBytes: QUOTA_BYTES,
      usedBytes: this.store.usedBytes,
      freeBytes: Math.max(0, QUOTA_BYTES - this.store.usedBytes),
      chunkCount: this.store.getChunkCount(),
      platform: `${os.platform()}-${os.arch()}`,
    };
  }

  start() {
    log(`Starting MeshStore Desktop Peer "${MESH_NAME}" (${this.peerId.slice(0, 14)}...)`);
    log(`Room: "${MESH_ROOM}" | Server: ${MESH_URL}`);
    log(`Data: ${MESH_DATA_DIR} | Quota: ${MESH_QUOTA_MB} MB | Local chunks: ${this.store.getChunkCount()} (${formatBytes(this.store.usedBytes)})`);
    this._connect();
  }

  stop() {
    this.stopping = true;
    this._clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, 'daemon-shutdown');
      } catch {
        // Ignore close error
      }
      this.ws = null;
    }
    log('Stopped cleanly.');
  }

  _clearTimers() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.stopping) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(RECONNECT_MAX_MS, Math.round(this.reconnectDelay * 1.6));
    log(`Reconnecting in ${(delay / 1000).toFixed(1)}s...`, 'WARN');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, delay);
  }

  _connect() {
    if (this.stopping) return;
    this._clearTimers();
    this.peers.clear();
    this.incomingPuts.clear();
    this.pendingManifestParts.clear();

    let ws;
    try {
      ws = new WebSocket(MESH_URL);
    } catch (err) {
      log(`WebSocket constructor error: ${err.message}`, 'ERROR');
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectDelay = RECONNECT_BASE_MS;
      log(`Connected to ${MESH_URL}. Joining room "${MESH_ROOM}"...`);
      this._sendRaw({
        type: 'join',
        room: MESH_ROOM,
        peerId: this.peerId,
        name: MESH_NAME,
        meta: this.getLocalMeta(),
      });

      this.heartbeatTimer = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this._sendRaw({ type: 'ping' });
        }
      }, HEARTBEAT_MS);
    });

    ws.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : event.data.toString();
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      this._handleSignalMessage(msg).catch((err) => {
        log(`Error handling message "${msg?.type}": ${err.message}`, 'ERROR');
      });
    });

    ws.addEventListener('close', (event) => {
      this._clearTimers();
      this.ws = null;
      if (!this.stopping) {
        log(`Disconnected (code=${event.code}${event.reason ? ` reason=${event.reason}` : ''}).`, 'WARN');
        this._scheduleReconnect();
      }
    });

    ws.addEventListener('error', (event) => {
      const errMsg = event?.error?.message || event?.message || 'connection error';
      log(`WebSocket error: ${errMsg}`, 'ERROR');
    });
  }

  _sendRaw(obj) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  _sendRelayJson(toPeerId, payload) {
    return this._sendRaw({ type: 'relay-json', to: toPeerId, payload });
  }

  _broadcastRelayJson(payload) {
    for (const peerId of this.peers.keys()) {
      this._sendRelayJson(peerId, payload);
    }
  }

  _sendRelayBinaryChunk(toPeerId, kind, id, buffer) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket closed mid-transfer');
    }
    if (buffer.length === 0) {
      const frame = encodeBinaryFrame(kind, id, Buffer.alloc(0));
      this._sendRaw({ type: 'relay-bin', to: toPeerId, data: frame.toString('base64') });
      return;
    }
    for (let offset = 0; offset < buffer.length; offset += FRAME_SIZE) {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        throw new Error('WebSocket closed mid-transfer');
      }
      const slice = buffer.subarray(offset, Math.min(offset + FRAME_SIZE, buffer.length));
      const frame = encodeBinaryFrame(kind, id, slice);
      this._sendRaw({ type: 'relay-bin', to: toPeerId, data: frame.toString('base64') });
    }
  }

  _ensurePeer(peerId, name = null, meta = null) {
    let peer = this.peers.get(peerId);
    if (!peer) {
      peer = {
        peerId,
        name: name || `Peer-${peerId.slice(-4)}`,
        meta: meta && typeof meta === 'object' ? { ...meta } : {},
        chunks: new Set(),
      };
      this.peers.set(peerId, peer);
    } else {
      if (name) peer.name = name;
      if (meta && typeof meta === 'object') peer.meta = { ...peer.meta, ...meta };
    }
    return peer;
  }

  _sendInitialSync(peerId) {
    this._sendRelayJson(peerId, { type: 'hello', meta: this.getLocalMeta() });

    for (const rec of this.store.manifest.values()) {
      const hashes = Array.isArray(rec.chunkHashes) ? rec.chunkHashes : [];
      if (hashes.length <= BATCH_SIZE) {
        this._sendRelayJson(peerId, { type: 'manifest-sync', records: [rec] });
      } else {
        const syncId = randomId('ms');
        const meta = { ...rec, chunkHashes: undefined };
        const totalParts = Math.ceil(hashes.length / BATCH_SIZE);
        for (let p = 0; p < totalParts; p++) {
          this._sendRelayJson(peerId, {
            type: 'manifest-sync-part',
            syncId,
            part: p,
            totalParts,
            meta: p === 0 ? meta : undefined,
            hashes: hashes.slice(p * BATCH_SIZE, (p + 1) * BATCH_SIZE),
          });
        }
      }
    }

    const allHashes = this.store.getAllChunkHashes();
    if (allHashes.length === 0) {
      this._sendRelayJson(peerId, { type: 'chunk-inventory', hashes: [] });
    } else {
      for (let i = 0; i < allHashes.length; i += BATCH_SIZE) {
        this._sendRelayJson(peerId, {
          type: i === 0 ? 'chunk-inventory' : 'chunk-inventory-add',
          hashes: allHashes.slice(i, i + BATCH_SIZE),
        });
      }
    }
  }

  async _handleSignalMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'welcome': {
        const peers = Array.isArray(msg.peers) ? msg.peers : [];
        log(`Joined room "${msg.room}" — ${peers.length} peer(s) online.`);
        for (const p of peers) {
          if (!p?.peerId || p.peerId === this.peerId) continue;
          this._ensurePeer(p.peerId, p.name, p.meta);
          this._sendInitialSync(p.peerId);
        }
        break;
      }

      case 'peer-joined': {
        const p = msg.peer;
        if (!p?.peerId || p.peerId === this.peerId) break;
        const peer = this._ensurePeer(p.peerId, p.name, p.meta);
        log(`Peer joined: "${peer.name}" (${peer.peerId.slice(0, 8)})`);
        this._sendInitialSync(peer.peerId);
        break;
      }

      case 'peer-left': {
        const leftId = msg.peerId;
        if (!leftId) break;
        const peer = this.peers.get(leftId);
        if (peer) {
          log(`Peer left: "${peer.name}" (${leftId.slice(0, 8)})`);
          this.peers.delete(leftId);
        }
        for (const [transferId, incoming] of this.incomingPuts.entries()) {
          if (incoming.fromPeerId === leftId) {
            this.incomingPuts.delete(transferId);
          }
        }
        break;
      }

      case 'peer-updated': {
        const p = msg.peer;
        if (p?.peerId && p.peerId !== this.peerId) {
          this._ensurePeer(p.peerId, p.name, p.meta);
        }
        break;
      }

      case 'relay-json': {
        if (!msg.from || !msg.payload) break;
        const peer = this._ensurePeer(msg.from);
        await this._handleRelayJson(peer, msg.payload);
        break;
      }

      case 'relay-bin': {
        if (!msg.from || typeof msg.data !== 'string') break;
        const peer = this._ensurePeer(msg.from);
        const buf = Buffer.from(msg.data, 'base64');
        await this._handleRelayBinary(peer, buf);
        break;
      }

      case 'pong':
      default:
        break;
    }
  }

  async _handleRelayJson(peer, msg) {
    switch (msg.type) {
      case 'hello': {
        if (msg.meta && typeof msg.meta === 'object') {
          peer.meta = { ...peer.meta, ...msg.meta };
          if (msg.meta.name) peer.name = msg.meta.name;
        }
        break;
      }

      case 'manifest-sync': {
        const records = Array.isArray(msg.records) ? msg.records : [];
        let changed = 0;
        let deleted = 0;
        for (const rec of records) {
          const res = this.store.mergeManifestRecord(rec);
          if (res.changed) {
            changed++;
            if (res.record.deleted) deleted++;
          }
        }
        if (deleted > 0) this.store.runGC();
        if (changed > 0) {
          log(`Synced ${changed} manifest record(s) from "${peer.name}".`);
        }
        break;
      }

      case 'manifest-sync-part': {
        const { syncId, part, totalParts, meta, hashes } = msg;
        if (!syncId || !Array.isArray(hashes)) break;
        let acc = this.pendingManifestParts.get(syncId);
        if (!acc) {
          acc = {
            meta: null,
            totalParts: totalParts || 1,
            parts: new Array(totalParts || 1),
            received: 0,
          };
          this.pendingManifestParts.set(syncId, acc);
        }
        if (meta) acc.meta = meta;
        if (acc.parts[part] === undefined) {
          acc.parts[part] = hashes;
          acc.received++;
        }
        if (acc.received >= acc.totalParts && acc.meta) {
          this.pendingManifestParts.delete(syncId);
          const fullRecord = { ...acc.meta, chunkHashes: acc.parts.flat() };
          const res = this.store.mergeManifestRecord(fullRecord);
          if (res.changed) {
            if (res.record.deleted) this.store.runGC();
            log(`Synced large manifest record "${res.record.name}" from "${peer.name}".`);
          }
        }
        break;
      }

      case 'manifest-update': {
        const rec = msg.record;
        if (!rec) break;
        const res = this.store.mergeManifestRecord(rec);
        if (res.changed) {
          if (res.record.deleted) {
            log(`Remote delete: "${res.record.name}" removed by "${peer.name}".`);
            this.store.runGC();
          } else {
            log(`Manifest update: "${res.record.name}" from "${peer.name}".`);
          }
        }
        break;
      }

      case 'chunk-inventory': {
        const hashes = Array.isArray(msg.hashes) ? msg.hashes : [];
        peer.chunks = new Set(hashes);
        break;
      }

      case 'chunk-inventory-add': {
        const hashes = Array.isArray(msg.hashes) ? msg.hashes : [];
        for (const h of hashes) peer.chunks.add(h);
        break;
      }

      case 'chunk-have': {
        if (msg.hash) {
          peer.chunks.add(msg.hash);
          if (typeof msg.usedBytes === 'number') {
            peer.meta.usedBytes = msg.usedBytes;
            peer.meta.freeBytes = Math.max(0, (peer.meta.quotaBytes || 0) - msg.usedBytes);
          }
          if (typeof msg.chunkCount === 'number') {
            peer.meta.chunkCount = msg.chunkCount;
          }
        }
        break;
      }

      case 'chunk-drop': {
        if (msg.hash) {
          peer.chunks.delete(msg.hash);
        }
        break;
      }

      case 'chunk-request': {
        const { reqId, hash } = msg;
        if (!reqId || !hash) break;
        const buf = this.store.getChunkBuffer(hash);
        if (!buf) {
          this._sendRelayJson(peer.peerId, { type: 'chunk-missing', reqId, hash });
          break;
        }
        this._sendRelayJson(peer.peerId, {
          type: 'chunk-send-start',
          reqId,
          hash,
          size: buf.length,
        });
        try {
          this._sendRelayBinaryChunk(peer.peerId, BINARY_KIND_RESPONSE, reqId, buf);
        } catch (err) {
          log(`Failed sending chunk ${hash.slice(0, 10)} to "${peer.name}": ${err.message}`, 'WARN');
          this._sendRelayJson(peer.peerId, { type: 'chunk-missing', reqId, hash });
        }
        break;
      }

      case 'chunk-put-start': {
        const { transferId, hash, size } = msg;
        if (!transferId || !hash) break;

        if (!isValidHash(hash)) {
          this._sendRelayJson(peer.peerId, {
            type: 'chunk-put-ack',
            transferId,
            hash,
            ok: false,
            reason: 'invalid-hash',
          });
          break;
        }

        if (this.store.hasChunk(hash)) {
          this._sendRelayJson(peer.peerId, {
            type: 'chunk-put-ack',
            transferId,
            hash,
            ok: true,
            dedup: true,
          });
          break;
        }

        const expectedSize = Number(size) || 0;
        const freeBytes = Math.max(0, QUOTA_BYTES - this.store.usedBytes);
        if (expectedSize > freeBytes) {
          this._sendRelayJson(peer.peerId, {
            type: 'chunk-put-ack',
            transferId,
            hash,
            ok: false,
            reason: 'quota-full',
          });
          break;
        }

        this.incomingPuts.set(transferId, {
          hash: hash.toLowerCase(),
          size: expectedSize,
          received: 0,
          buffers: [],
          fromPeerId: peer.peerId,
        });
        break;
      }

      default:
        break;
    }
  }

  async _handleRelayBinary(peer, frame) {
    if (frame.length < 2) return;
    const { kind, id, payload } = decodeBinaryFrame(frame);
    if (kind !== BINARY_KIND_PUT) return;

    const incoming = this.incomingPuts.get(id);
    if (!incoming) return;

    incoming.buffers.push(payload);
    incoming.received += payload.length;

    if (incoming.received >= incoming.size) {
      this.incomingPuts.delete(id);
      const full = Buffer.concat(incoming.buffers, incoming.received);
      const actualHash = sha256Hex(full);

      if (actualHash !== incoming.hash) {
        log(`Checksum mismatch for chunk ${incoming.hash.slice(0, 10)} from "${peer.name}"`, 'WARN');
        this._sendRelayJson(peer.peerId, {
          type: 'chunk-put-ack',
          transferId: id,
          hash: incoming.hash,
          ok: false,
          reason: 'checksum-mismatch',
        });
        return;
      }

      try {
        this.store.putChunk(incoming.hash, full);
      } catch (err) {
        log(`Disk write failed for ${incoming.hash.slice(0, 10)}: ${err.message}`, 'ERROR');
        this._sendRelayJson(peer.peerId, {
          type: 'chunk-put-ack',
          transferId: id,
          hash: incoming.hash,
          ok: false,
          reason: 'disk-error',
        });
        return;
      }

      this._sendRelayJson(peer.peerId, {
        type: 'chunk-put-ack',
        transferId: id,
        hash: incoming.hash,
        ok: true,
      });

      this._broadcastRelayJson({
        type: 'chunk-have',
        hash: incoming.hash,
        size: full.length,
        usedBytes: this.store.usedBytes,
        chunkCount: this.store.getChunkCount(),
      });
    }
  }
}

// --- Entrypoint ---
const daemon = new DesktopPeerDaemon();
daemon.start();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    daemon.stop();
    process.exit(0);
  });
}
