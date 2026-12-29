import { CONFIG } from './config.js';

/**
 * Pure-JS SHA-256 fallback for non-secure HTTP contexts (e.g. mobile browsers on http://192.168.x.x).
 * Matches FIPS 180-4 output byte-for-byte with Web Crypto API.
 */
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function sha256Fallback(buffer) {
  const bytes = new Uint8Array(buffer);
  const len = bytes.length;
  const bitLen = len * 8;

  // Pad to 56 mod 64 bytes, then append 64-bit big-endian bit length
  const paddedLen = Math.ceil((len + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[len] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ ((~e) & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((n) => n.toString(16).padStart(8, '0'))
    .join('');
}

/**
 * Compute hex SHA-256 hash of an ArrayBuffer.
 * Uses native Web Crypto on HTTPS/localhost and falls back to pure JS on plain HTTP LAN URLs.
 */
export async function sha256Hex(buffer) {
  if (globalThis.crypto && globalThis.crypto.subtle && typeof globalThis.crypto.subtle.digest === 'function') {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
    const bytes = new Uint8Array(digest);
    let hex = '';
    for (let i = 0; i < bytes.length; i++) {
      hex += bytes[i].toString(16).padStart(2, '0');
    }
    return hex;
  }
  return sha256Fallback(buffer);
}

/**
 * Async generator that yields one content-addressed chunk at a time.
 * Keeps peak RAM usage at ~1 chunk (128 KB) even for multi-GB files.
 */
export async function* streamFileChunks(file) {
  const chunkSize = CONFIG.CHUNK_SIZE;
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const end = Math.min(file.size, start + chunkSize);
    const data = await file.slice(start, end).arrayBuffer();
    const hash = await sha256Hex(data);
    yield { hash, data, size: data.byteLength, index: i, total: totalChunks };
  }
}

/**
 * Split a File/Blob into content-addressed chunks (SHA-256).
 * Yields { index, total, hash, data } via callback for progress reporting.
 */
export async function sliceFileIntoChunks(file, onProgress) {
  const chunkSize = CONFIG.CHUNK_SIZE;
  const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));
  const chunks = [];

  for (let i = 0; i < totalChunks; i++) {
    const start = i * chunkSize;
    const end = Math.min(file.size, start + chunkSize);
    const slice = file.slice(start, end);
    const data = await slice.arrayBuffer();
    const hash = await sha256Hex(data);
    chunks.push({ hash, data, size: data.byteLength, index: i });
    if (onProgress) {
      onProgress((i + 1) / totalChunks, i + 1, totalChunks);
    }
  }

  return chunks;
}

/**
 * Verify a chunk's SHA-256 hash matches its expected content address.
 */
export async function verifyChunk(expectedHash, arrayBuffer) {
  const actual = await sha256Hex(arrayBuffer);
  return actual === expectedHash;
}

/**
 * Reassemble an ordered array of ArrayBuffers into a typed Blob.
 */
export function reassembleBlob(buffers, mime = 'application/octet-stream') {
  return new Blob(buffers, { type: mime || 'application/octet-stream' });
}

const INCOMPRESSIBLE_EXT_RE = /\.(jpe?g|png|gif|webp|heic|heif|avif|mp4|mov|mkv|webm|avi|mp3|aac|m4a|ogg|flac|zip|gz|tgz|bz2|xz|7z|rar|woff2?)$/i;
const INCOMPRESSIBLE_MIME_RE = /^(image\/(jpeg|png|gif|webp|heic|heif|avif)|video\/|audio\/(mpeg|mp4|aac|ogg|webm|flac)|application\/(zip|gzip|x-gzip|x-bzip2|x-xz|x-7z-compressed|x-rar-compressed))/i;

/**
 * Losslessly gzip-compress a File/Blob when supported and beneficial (>2% smaller).
 * Skips already-compressed formats (JPEG, PNG, MP4, HEIC, ZIP, etc.) for speed.
 */
export async function compressIfSmaller(file) {
  if (typeof CompressionStream !== 'function' || !file || file.size < 1024) {
    return { blob: file, compression: null };
  }
  const mime = file.type || '';
  const name = file.name || '';
  if (INCOMPRESSIBLE_MIME_RE.test(mime) || INCOMPRESSIBLE_EXT_RE.test(name)) {
    return { blob: file, compression: null };
  }
  try {
    const stream = file.stream().pipeThrough(new CompressionStream('gzip'));
    const compressedBlob = await new Response(stream).blob();
    if (compressedBlob.size > 0 && compressedBlob.size < file.size * 0.98) {
      return { blob: compressedBlob, compression: 'gzip' };
    }
  } catch {
    // Fall back silently to uncompressed upload
  }
  return { blob: file, compression: null };
}

/**
 * Decompress a gzip-compressed Blob back to its original bytes and MIME type.
 */
export async function decompressBlob(blob, mime = 'application/octet-stream') {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('Browser does not support DecompressionStream (gzip)');
  }
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'));
  const raw = await new Response(stream).arrayBuffer();
  return new Blob([raw], { type: mime || 'application/octet-stream' });
}

function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function derivePasswordKey(password, saltBytes) {
  if (!globalThis.crypto?.subtle) {
    throw new Error('Password encryption requires HTTPS or localhost.');
  }
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt a Blob with AES-256-GCM using a password. Returns { blob, salt } (12-byte IV prepended).
 */
export async function encryptWithPassword(blob, password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await derivePasswordKey(password, salt);
  const plain = await blob.arrayBuffer();
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain));
  const out = new Uint8Array(iv.length + cipher.length);
  out.set(iv, 0);
  out.set(cipher, iv.length);
  return { blob: new Blob([out], { type: 'application/octet-stream' }), salt: bytesToBase64(salt) };
}

/**
 * Decrypt a password-protected Blob (12-byte IV prepended). Throws on wrong password.
 */
export async function decryptWithPassword(blob, password, saltB64, mime = 'application/octet-stream') {
  const salt = base64ToBytes(saltB64);
  const key = await derivePasswordKey(password, salt);
  const buf = new Uint8Array(await blob.arrayBuffer());
  const iv = buf.subarray(0, 12);
  const cipher = buf.subarray(12);
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, cipher);
    return new Blob([plain], { type: mime || 'application/octet-stream' });
  } catch {
    throw new Error('Wrong password or corrupted encrypted file.');
  }
}
