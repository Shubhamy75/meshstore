# Encrypted Cloud Storage Fallback (Optional)

Client-side, **zero-knowledge** end-to-end encrypted backup for MeshStore chunks and manifests.
Every chunk and manifest is encrypted in the browser with **AES-256-GCM** (random 12-byte IV prepended, key derived via **PBKDF2-SHA256** from a room passphrase) before it ever leaves the client. The bucket only stores opaque ciphertext.

## Files

- [`crypto.js`](./crypto.js) — Pure WebCrypto (`crypto.subtle`) helpers: `deriveKey`, `encryptBuffer`, `decryptBuffer`, `encryptJSON`, `decryptJSON`, `sha256Hex`.
- [`cloud-store.js`](./cloud-store.js) — ES module `EncryptedCloudStore` class (`putChunk`, `getChunk`, `hasChunk`, `deleteChunk`, `putManifest`, `getManifest`).
- [`worker-example.js`](./worker-example.js) — Reference Cloudflare Worker + R2 signer implementing `/api/cloud/sign-put`, `/api/cloud/sign-get`, `/api/cloud/sign-delete`, and HMAC-verified `/api/cloud/object` with CORS.

---

## Provider Setup (Free Tiers)

### 1. Cloudflare R2 (Recommended — 10 GB/mo free, $0 egress)

1. Create an R2 bucket (e.g. `meshstore-encrypted`).
2. Deploy `worker-example.js` with Wrangler:
   ```toml
   # wrangler.toml
   name = "meshstore-cloud-signer"
   main = "worker-example.js"
   compatibility_date = "2024-11-01"

   [[r2_buckets]]
   binding = "MESHSTORE_BUCKET"
   bucket_name = "meshstore-encrypted"
   ```
3. Set secrets:
   ```bash
   npx wrangler secret put SIGNING_SECRET
   npx wrangler secret put AUTH_TOKEN      # optional: require Bearer token
   npx wrangler deploy
   ```
4. Set `ALLOWED_ORIGIN` in Wrangler vars to your MeshStore origin (avoid `*` in production).

### 2. AWS S3 (Free tier: 5 GB for 12 months)

1. Create a **private** S3 bucket with Block Public Access enabled.
2. Create an IAM user with `s3:PutObject`, `s3:GetObject`, `s3:DeleteObject` scoped to that bucket.
3. Add a CORS rule allowing `GET`, `HEAD`, `PUT`, `DELETE` from your MeshStore origin.
4. Implement the three POST endpoints (`/api/cloud/sign-put`, `/api/cloud/sign-get`, `/api/cloud/sign-delete`) using `@aws-sdk/client-s3` + `@aws-sdk/s3-request-presigner`, returning `{ url, method }`.

### 3. Backblaze B2 (Free tier: 10 GB storage, 1 GB/day download)

1. Create a **private** B2 bucket and note its S3-compatible endpoint (e.g. `https://s3.us-west-004.backblazeb2.com`).
2. Create an Application Key restricted to that bucket.
3. Use the same S3 presigner backend as AWS S3 above, configuring the B2 endpoint and region.

---

## Wiring `EncryptedCloudStore` as a Peer Fallback

```js
import { EncryptedCloudStore } from './cloud-fallback/cloud-store.js';

const cloud = new EncryptedCloudStore({
  baseUrl: 'https://meshstore-cloud-signer.your-subdomain.workers.dev',
  room: currentRoomId,
  passphrase: userRoomPassphrase, // never sent to the server or bucket
  authToken: optionalBearerToken, // if AUTH_TOKEN is set on the signer
});

// 1. Read fallback: try P2P peers first, then fall back to encrypted cloud storage.
async function fetchChunkWithFallback(hash, fetchFromPeers) {
  const peerData = await fetchFromPeers(hash);
  if (peerData) return peerData;

  const cloudData = await cloud.getChunk(hash);
  if (!cloudData) throw new Error(`Chunk ${hash} unavailable from peers and cloud.`);
  return cloudData;
}

// 2. Write-through / backup when uploading a chunk or updating the room manifest.
async function backupToCloud(hash, arrayBuffer, manifestArray) {
  await cloud.putChunk(hash, arrayBuffer);
  if (manifestArray) {
    await cloud.putManifest(currentRoomId, manifestArray);
  }
}
```

## Security Notes

- The room passphrase stays **strictly client-side**; losing it means encrypted cloud objects cannot be recovered.
- Each encryption generates a fresh random 12-byte IV and binds the object key as AES-GCM Additional Authenticated Data (AAD), preventing ciphertext swapping between chunk hashes.
- Use a strong passphrase and set `AUTH_TOKEN` + `ALLOWED_ORIGIN` on your signer endpoint to prevent unauthorized bucket usage.
