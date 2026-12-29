# MeshStore — Zero-Install Web P2P Distributed Storage

Connect any device (laptop, phone, tablet, or multiple browser tabs) over the web to form a live peer-to-peer storage pool. **Zero file data is stored on the server** — the Node.js server only handles static assets and WebRTC signaling.

## Key Features
- **Pure P2P availability**: When **0 devices** are connected, the pool is **OFF**. As soon as **1 or more devices** connect, files can be uploaded, viewed, downloaded, and deleted directly over WebRTC DataChannels.
- **Persistent browser storage**: Each device stores content-addressed `128 KB` SHA-256 chunks and a CRDT manifest in IndexedDB.
- **Capacity-weighted distribution & Full Mirror mode**:
  - **Full Mirror (default)**: Replicates chunks to every connected device with free space so **even 1 surviving device can retrieve everything**.
  - **Capacity-Weighted Balanced**: Ranks online devices by available free space and distributes replicas accordingly.
- **Self-healing on join/disconnect**: When a device disconnects or a new device joins, peers reconcile their manifests and pull missing chunks directly over WebRTC.
- **Delete tombstones**: Deleting a file broadcasts a Last-Write-Wins tombstone that removes the file across all online peers and cleans up offline peers when they reconnect.
- **Inline previews**: View images, text/code, audio, video, and PDFs directly in the browser with per-device chunk source attribution.

## Run Locally (Zero Dependencies)

```bash
cd /Users/uma/work/meshstore
npm start
```

Open `http://localhost:3000` in two or more tabs (or use the printed LAN `Network:` URL from your phone on the same Wi-Fi). Click **Copy Link** to share a room URL (`#room=<name>`).

## Permanent HTTPS Deployment (No Rotating Tunnels)

Deploy this folder directly to **Render** (free tier), **Railway**, or **Fly.io** — it has zero dependencies and still stores **0 bytes** of file data:

1. Push `/Users/uma/work/meshstore` to a GitHub repo.
2. **Render**: click **New → Blueprint** (uses `render.yaml`) or **New → Web Service** with start command `node server.js` and health check `/api/status`.
3. **Docker / Railway / Fly.io**: uses the included `Dockerfile`.

Once deployed, open your permanent `https://...` URL on any laptop or phone (Wi-Fi or 4G/5G).
