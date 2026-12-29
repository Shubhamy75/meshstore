# MeshStore Desktop Peer

Zero-dependency, always-on Node.js (`>= 22`) background storage peer daemon for MeshStore.  
Persists chunks and manifest on disk (`~/.meshstore-peer/`) and speaks the existing `relay-json` / `relay-bin` WebSocket protocol using Node's built-in global `WebSocket`.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `MESH_URL` | `ws://127.0.0.1:8787` | Signaling server WebSocket URL (`wss://...` for production) |
| `MESH_ROOM` | `default` | MeshStore room name to join |
| `MESH_NAME` | `Daemon-<hostname>` | Display name visible to other peers |
| `MESH_DATA_DIR` | `~/.meshstore-peer` | Local directory for `peer-id.txt`, `manifest.json`, and `chunks/` |
| `MESH_QUOTA_MB` | `2048` | Max disk quota advertised to the mesh (in MB) |

## Quick Run

```bash
cd /Users/uma/work/meshstore/desktop-peer
MESH_URL=wss://your-server.example.com MESH_ROOM=my-room npm start
```

## macOS Background Service (`launchd`)

1. Edit `com.meshstore.peer.plist`:
   - Replace `REPLACE_USER` with your macOS username.
   - Verify your `node` path with `which node` (e.g. `/opt/homebrew/bin/node` on Apple Silicon).
   - Set `MESH_URL`, `MESH_ROOM`, `MESH_NAME`, and `MESH_QUOTA_MB`.
2. Install and start:

```bash
mkdir -p ~/.meshstore-peer
cp com.meshstore.peer.plist ~/Library/LaunchAgents/
launchctl load -w ~/Library/LaunchAgents/com.meshstore.peer.plist
```

3. Manage:

```bash
launchctl list | grep meshstore
tail -f ~/.meshstore-peer/stdout.log ~/.meshstore-peer/stderr.log
launchctl unload -w ~/Library/LaunchAgents/com.meshstore.peer.plist
```

## Linux / Raspberry Pi (`systemd`)

Create `/etc/systemd/system/meshstore-peer.service`:

```ini
[Unit]
Description=MeshStore Always-On Peer Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=pi
Environment=MESH_URL=wss://your-server.example.com
Environment=MESH_ROOM=my-room
Environment=MESH_NAME=Pi-Daemon
Environment=MESH_DATA_DIR=/home/pi/.meshstore-peer
Environment=MESH_QUOTA_MB=10240
ExecStart=/usr/bin/node /home/pi/meshstore/desktop-peer/peer.js
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now meshstore-peer
journalctl -u meshstore-peer -f
```
