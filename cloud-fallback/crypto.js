/**
 * Pure WebCrypto (crypto.subtle) helpers for zero-knowledge client-side encryption.
 *
 * All encryption happens in the browser (or Node >= 18) before any bytes leave
 * the client. Ciphertext layout: [ 12-byte random IV | AES-256-GCM ciphertext + 16-byte tag ].
 */

export const IV_LENGTH = 12;
export const DEFAULT_PBKDF2_ITERATIONS = 100_000;
const SALT_PREFIX = 'meshstore-cloud-fallback-v1:';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function getSubtle() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new Error('WebCrypto crypto.subtle is not available in this environment.');
  }
  return subtle;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (typeof input === 'string') return encoder.encode(input);
  throw new TypeError('Expected ArrayBuffer, TypedArray, or string.');
}

/**
 * Derive a non-extractable AES-256-GCM key from a room passphrase using PBKDF2-SHA256.
 *
 * @param {string} passphrase - Secret room passphrase shared out-of-band between peers.
 * @param {string} [room='default'] - Room identifier mixed into the default deterministic salt.
 * @param {object} [options]
 * @param {ArrayBuffer|ArrayBufferView|string} [options.salt] - Optional custom salt override.
 * @param {number} [options.iterations=100000] - PBKDF2 iteration count.
 * @returns {Promise<CryptoKey>}
 */
export async function deriveKey(passphrase, room = 'default', options = {}) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('A non-empty passphrase is required to derive an encryption key.');
  }

  const subtle = getSubtle();
  const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
  const salt = options.salt
    ? toUint8Array(options.salt)
    : encoder.encode(`${SALT_PREFIX}${room}`);

  const baseKey = await subtle.importKey(
    'raw',
    encoder.encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );

  return subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt,
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

/**
 * Encrypt an ArrayBuffer (or view) with AES-256-GCM and a random 12-byte IV prepended.
 *
 * @param {CryptoKey} key - AES-256-GCM CryptoKey from deriveKey().
 * @param {ArrayBuffer|ArrayBufferView} plaintext - Raw bytes to encrypt.
 * @param {ArrayBuffer|ArrayBufferView|string} [aad] - Optional additional authenticated data.
 * @returns {Promise<ArrayBuffer>} Buffer containing [12-byte IV | ciphertext+tag].
 */
export async function encryptBuffer(key, plaintext, aad) {
  const subtle = getSubtle();
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(IV_LENGTH));
  const data = toUint8Array(plaintext);

  const algorithm = { name: 'AES-GCM', iv };
  if (aad !== undefined) {
    algorithm.additionalData = toUint8Array(aad);
  }

  const ciphertext = new Uint8Array(await subtle.encrypt(algorithm, key, data));
  const packed = new Uint8Array(IV_LENGTH + ciphertext.byteLength);
  packed.set(iv, 0);
  packed.set(ciphertext, IV_LENGTH);
  return packed.buffer;
}

/**
 * Decrypt a buffer produced by encryptBuffer() ([12-byte IV | ciphertext+tag]).
 *
 * @param {CryptoKey} key - AES-256-GCM CryptoKey from deriveKey().
 * @param {ArrayBuffer|ArrayBufferView} payload - Encrypted bytes with prepended IV.
 * @param {ArrayBuffer|ArrayBufferView|string} [aad] - Optional additional authenticated data.
 * @returns {Promise<ArrayBuffer>} Decrypted plaintext ArrayBuffer.
 */
export async function decryptBuffer(key, payload, aad) {
  const subtle = getSubtle();
  const bytes = toUint8Array(payload);
  if (bytes.byteLength <= IV_LENGTH) {
    throw new Error('Encrypted payload is too short (missing IV or ciphertext).');
  }

  const iv = bytes.subarray(0, IV_LENGTH);
  const ciphertext = bytes.subarray(IV_LENGTH);

  const algorithm = { name: 'AES-GCM', iv };
  if (aad !== undefined) {
    algorithm.additionalData = toUint8Array(aad);
  }

  return subtle.decrypt(algorithm, key, ciphertext);
}

/**
 * Encrypt a JSON-serializable value (e.g. a room manifest array).
 */
export async function encryptJSON(key, value, aad) {
  return encryptBuffer(key, encoder.encode(JSON.stringify(value)), aad);
}

/**
 * Decrypt a buffer produced by encryptJSON() back into its JS value.
 */
export async function decryptJSON(key, payload, aad) {
  const plaintext = await decryptBuffer(key, payload, aad);
  return JSON.parse(decoder.decode(plaintext));
}

/**
 * Compute lowercase hex SHA-256 digest of a buffer.
 */
export async function sha256Hex(buffer) {
  const subtle = getSubtle();
  const digest = await subtle.digest('SHA-256', toUint8Array(buffer));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
