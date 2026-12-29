'use strict';

/**
 * MeshStore Signaling & Static Server (Zero Dependencies)
 *
 * IMPORTANT: This server NEVER stores or inspects any user files or chunks.
 * It only:
 *  1. Serves the static web app from ./public
 *  2. Relays WebRTC SDP/ICE signaling messages between peers in a room
 *  3. Reports cluster online/offline status (0 peers = OFF, >=1 peer = ONLINE)
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const PUBLIC_DIR = path.join(__dirname, 'public');
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

// roomName -> Map<peerId, { ws, peerId, name, room, meta }>
const rooms = new Map();

function getRoom(roomName) {
  let room = rooms.get(roomName);
  if (!room) {
    room = new Map();
    rooms.set(roomName, room);
  }
  return room;
}

function getTotalPeers() {
  let count = 0;
  for (const room of rooms.values()) {
    count += room.size;
  }
  return count;
}

function getRoomSnapshot(roomName) {
  const room = rooms.get(roomName);
  if (!room) return [];
  return Array.from(room.values()).map((client) => ({
    peerId: client.peerId,
    name: client.name,
    meta: client.meta || {},
  }));
}

// --- Minimal RFC 6455 WebSocket Implementation ---

function encodeFrame(opcode, payloadBuffer) {
  const length = payloadBuffer.length;
  let header;
  if (length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = length;
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payloadBuffer]);
}

class WsClient {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.closed = false;
    this.fragments = [];
    this.fragmentOpcode = 0;
    this.onMessage = null;
    this.onClose = null;

    socket.on('data', (chunk) => this._handleData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('error', () => this._handleClose());
  }

  send(obj) {
    if (this.closed || this.socket.destroyed) return;
    const payload = Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8');
    this.socket.write(encodeFrame(0x1, payload));
  }

  ping() {
    if (this.closed || this.socket.destroyed) return;
    this.socket.write(encodeFrame(0x9, Buffer.alloc(0)));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.write(encodeFrame(0x8, Buffer.alloc(0)));
      this.socket.end();
    } catch {
      this.socket.destroy();
    }
  }

  _handleClose() {
    if (this.closed) return;
    this.closed = true;
    if (this.onClose) this.onClose();
  }

  _handleData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);

    while (this.buffer.length >= 2) {
      const firstByte = this.buffer[0];
      const secondByte = this.buffer[1];
      const fin = (firstByte & 0x80) !== 0;
      const opcode = firstByte & 0x0f;
      const masked = (secondByte & 0x80) !== 0;
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this.buffer.length < 4) return;
        payloadLen = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.buffer.length < 10) return;
        payloadLen = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }

      // Guard against oversized signaling frames (max 4 MB)
      if (payloadLen > 4 * 1024 * 1024) {
        this.close();
        return;
      }

      const maskLen = masked ? 4 : 0;
      if (this.buffer.length < offset + maskLen + payloadLen) return;

      let maskKey = null;
      if (masked) {
        maskKey = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      const payload = Buffer.from(this.buffer.subarray(offset, offset + payloadLen));
      this.buffer = this.buffer.subarray(offset + payloadLen);

      if (masked) {
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= maskKey[i & 3];
        }
      }

      if (opcode === 0x8) {
        // Close frame
        this._handleClose();
        this.socket.end();
        return;
      }
      if (opcode === 0x9) {
        // Ping -> Pong
        if (!this.closed && !this.socket.destroyed) {
          this.socket.write(encodeFrame(0xA, payload));
        }
        continue;
      }
      if (opcode === 0xA) {
        // Pong
        continue;
      }

      if (opcode === 0x0) {
        this.fragments.push(payload);
        if (fin && this.fragmentOpcode === 0x1) {
          const full = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          this.fragmentOpcode = 0;
          if (this.onMessage) this.onMessage(full);
        }
      } else if (opcode === 0x1) {
        if (fin) {
          if (this.onMessage) this.onMessage(payload.toString('utf8'));
        } else {
          this.fragmentOpcode = 0x1;
          this.fragments = [payload];
        }
      }
    }
  }
}

// --- Signaling Protocol ---

function broadcastToRoom(roomName, message, excludePeerId = null) {
  const room = rooms.get(roomName);
  if (!room) return;
  for (const [id, client] of room.entries()) {
    if (id !== excludePeerId) {
      client.ws.send(message);
    }
  }
}

function handleWsConnection(ws) {
  let currentPeer = null;

  ws.onMessage = (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    if (msg.type === 'join') {
      const roomName = String(msg.room || 'default').slice(0, 64).trim() || 'default';
      const peerId = String(msg.peerId || crypto.randomUUID()).slice(0, 64);
      const name = String(msg.name || 'Device').slice(0, 48);
      const meta = typeof msg.meta === 'object' && msg.meta ? msg.meta : {};

      // Clean up if rejoining
      if (currentPeer) {
        removePeer(currentPeer);
      }

      const room = getRoom(roomName);
      // If same peerId existed, replace it
      if (room.has(peerId)) {
        const old = room.get(peerId);
        old.ws.close();
        room.delete(peerId);
      }

      currentPeer = { ws, peerId, name, room: roomName, meta };
      room.set(peerId, currentPeer);

      const peers = getRoomSnapshot(roomName).filter((p) => p.peerId !== peerId);
      ws.send({
        type: 'welcome',
        peerId,
        room: roomName,
        peers,
        totalOnline: getTotalPeers(),
      });

      broadcastToRoom(
        roomName,
        {
          type: 'peer-joined',
          peer: { peerId, name, meta },
          roomCount: room.size,
        },
        peerId
      );

      console.log(`[+] Peer "${name}" (${peerId.slice(0, 8)}) joined room "${roomName}" (${room.size} online)`);
      return;
    }

    if (!currentPeer) return;

    if (msg.type === 'signal') {
      const room = rooms.get(currentPeer.room);
      if (!room) return;
      const target = room.get(msg.to);
      if (target) {
        target.ws.send({
          type: 'signal',
          from: currentPeer.peerId,
          data: msg.data,
        });
      }
      return;
    }

    // Pure pass-through relay fallback when direct WebRTC UDP is blocked (e.g. strict 4G/5G NAT).
    // The server NEVER stores or inspects any relayed payload.
    if (msg.type === 'relay-json' || msg.type === 'relay-bin') {
      const room = rooms.get(currentPeer.room);
      if (!room) return;
      const target = room.get(msg.to);
      if (target) {
        target.ws.send({
          ...msg,
          from: currentPeer.peerId,
        });
      }
      return;
    }

    if (msg.type === 'meta-update') {
      currentPeer.meta = typeof msg.meta === 'object' && msg.meta ? msg.meta : currentPeer.meta;
      if (typeof msg.name === 'string' && msg.name.trim()) {
        currentPeer.name = msg.name.slice(0, 48).trim();
      }
      broadcastToRoom(
        currentPeer.room,
        {
          type: 'peer-updated',
          peer: {
            peerId: currentPeer.peerId,
            name: currentPeer.name,
            meta: currentPeer.meta,
          },
        },
        currentPeer.peerId
      );
      return;
    }

    if (msg.type === 'ping') {
      ws.send({ type: 'pong', ts: Date.now() });
    }
  };

  ws.onClose = () => {
    if (currentPeer) {
      removePeer(currentPeer);
      currentPeer = null;
    }
  };
}

function removePeer(peer) {
  const room = rooms.get(peer.room);
  if (!room) return;
  const existing = room.get(peer.peerId);
  if (existing && existing.ws !== peer.ws) return;
  room.delete(peer.peerId);

  if (room.size === 0) {
    rooms.delete(peer.room);
    console.log(`[-] Peer "${peer.name}" left room "${peer.room}". Room is now OFFLINE (0 peers).`);
  } else {
    broadcastToRoom(peer.room, {
      type: 'peer-left',
      peerId: peer.peerId,
      roomCount: room.size,
    });
    console.log(`[-] Peer "${peer.name}" (${peer.peerId.slice(0, 8)}) left room "${peer.room}" (${room.size} online)`);
  }
}

// Keepalive pings every 25s to detect dropped mobile/sleep connections
setInterval(() => {
  for (const room of rooms.values()) {
    for (const client of room.values()) {
      client.ws.ping();
    }
  }
}, 25000).unref();

// --- HTTP Server ---

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        port: PORT,
        lanUrls: getLocalAddresses(),
      })
    );
    return;
  }

  if (pathname === '/api/status') {
    const roomSummary = {};
    for (const [name, room] of rooms.entries()) {
      roomSummary[name] = room.size;
    }
    const total = getTotalPeers();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: total > 0 ? 'online' : 'offline',
        totalPeers: total,
        rooms: roomSummary,
        storageOnServer: '0 bytes (pure P2P signaling only)',
      })
    );
    return;
  }

  let filePath = pathname === '/' ? '/index.html' : pathname;
  const resolved = path.resolve(PUBLIC_DIR, '.' + filePath);
  if (!resolved.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.readFile(resolved, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(resolved).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    });
    res.end(data);
  });
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) {
    socket.destroy();
    return;
  }
  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  const headers = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ];
  socket.write(headers.join('\r\n'));

  const ws = new WsClient(socket);
  handleWsConnection(ws);
});

function getLocalAddresses() {
  const urls = [];
  const interfaces = os.networkInterfaces();
  for (const list of Object.values(interfaces)) {
    for (const info of list || []) {
      if (info.family === 'IPv4' && !info.internal) {
        urls.push(`http://${info.address}:${PORT}`);
      }
    }
  }
  return urls;
}

server.listen(PORT, HOST, () => {
  console.log('\n  MeshStore P2P Signaling Server running');
  console.log(`  Local:   http://localhost:${PORT}`);
  for (const url of getLocalAddresses()) {
    console.log(`  Network: ${url}`);
  }
  console.log('  Note: Zero file data is stored on this server.\n');
});
