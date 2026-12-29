/**
 * Client-side zero-knowledge encrypted cloud storage fallback (S3 / Cloudflare R2 / B2).
 *
 * Encrypts chunks and manifests in the client with AES-256-GCM before requesting a
 * presigned URL from a lightweight signer endpoint. The storage bucket never sees plaintext.
 */

import {
  deriveKey,
  encryptBuffer,
  decryptBuffer,
  encryptJSON,
  decryptJSON,
} from './crypto.js';

export const DEFAULT_ENDPOINTS = Object.freeze({
  signPut: '/api/cloud/sign-put',
  signGet: '/api/cloud/sign-get',
  signDelete: '/api/cloud/sign-delete',
});

function sanitizeSegment(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_');
}

export class EncryptedCloudStore {
  /**
   * @param {object} options
   * @param {string} [options.passphrase] - Room passphrase used to derive the AES-256-GCM key.
   * @param {CryptoKey} [options.key] - Pre-derived AES-256-GCM CryptoKey (alternative to passphrase).
   * @param {string} [options.room='default'] - Room identifier.
   * @param {string} [options.baseUrl=''] - Optional base URL prefix for signer endpoints.
   * @param {string} [options.keyPrefix=''] - Optional object key prefix inside the bucket.
   * @param {object} [options.endpoints] - Override signPut / signGet / signDelete paths.
   * @param {string} [options.authToken] - Optional Bearer token sent to signer endpoints.
   * @param {Record<string,string>} [options.headers] - Extra headers sent to signer endpoints.
   * @param {ArrayBuffer|ArrayBufferView|string} [options.salt] - Custom PBKDF2 salt.
   * @param {number} [options.iterations] - Custom PBKDF2 iteration count.
   * @param {typeof fetch} [options.fetchImpl] - Custom fetch implementation (for tests).
   */
  constructor(options = {}) {
    if (!options.key && !options.passphrase) {
      throw new Error('EncryptedCloudStore requires either a passphrase or a CryptoKey.');
    }

    this.room = options.room ?? 'default';
    this.baseUrl = (options.baseUrl ?? '').replace(/\/+$/, '');
    this.keyPrefix = options.keyPrefix ? `${options.keyPrefix.replace(/^\/+|\/+$/g, '')}/` : '';
    this.endpoints = { ...DEFAULT_ENDPOINTS, ...(options.endpoints ?? {}) };
    this.authToken = options.authToken ?? null;
    this.extraHeaders = options.headers ?? {};
    this.fetch = options.fetchImpl ?? globalThis.fetch.bind(globalThis);

    this._passphrase = options.passphrase ?? null;
    this._salt = options.salt;
    this._iterations = options.iterations;
    this._keyPromise = options.key ? Promise.resolve(options.key) : null;
  }

  chunkKey(hash) {
    return `${this.keyPrefix}rooms/${sanitizeSegment(this.room)}/chunks/${sanitizeSegment(hash)}.bin`;
  }

  manifestKey(room = this.room) {
    return `${this.keyPrefix}rooms/${sanitizeSegment(room)}/manifest.json.bin`;
  }

  async _getKey() {
    if (!this._keyPromise) {
      this._keyPromise = deriveKey(this._passphrase, this.room, {
        salt: this._salt,
        iterations: this._iterations,
      });
    }
    return this._keyPromise;
  }

  async _sign(endpoint, payload) {
    const headers = {
      'Content-Type': 'application/json',
      ...this.extraHeaders,
    };
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }

    const res = await this.fetch(`${this.baseUrl}${endpoint}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ room: this.room, ...payload }),
    });

    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      throw new Error(`Signer request failed (${res.status}) for ${endpoint}: ${detail}`);
    }

    const data = await res.json();
    if (!data?.url) {
      throw new Error(`Signer response for ${endpoint} did not include a presigned url.`);
    }
    return data;
  }

  /**
   * Encrypt and upload a chunk by content hash.
   * @param {string} hash
   * @param {ArrayBuffer|ArrayBufferView} arrayBuffer
   * @returns {Promise<{ key: string, size: number }>}
   */
  async putChunk(hash, arrayBuffer) {
    const cryptoKey = await this._getKey();
    const key = this.chunkKey(hash);
    const encrypted = await encryptBuffer(cryptoKey, arrayBuffer, key);

    const signed = await this._sign(this.endpoints.signPut, {
      key,
      method: 'PUT',
      contentType: 'application/octet-stream',
    });

    const uploadRes = await this.fetch(signed.url, {
      method: signed.method ?? 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(signed.headers ?? {}),
      },
      body: encrypted,
    });

    if (!uploadRes.ok) {
      throw new Error(`Cloud PUT failed (${uploadRes.status}) for chunk ${hash}.`);
    }

    return { key, size: encrypted.byteLength };
  }

  /**
   * Download and decrypt a chunk by content hash. Returns null if not found (404).
   * @param {string} hash
   * @returns {Promise<ArrayBuffer|null>}
   */
  async getChunk(hash) {
    const cryptoKey = await this._getKey();
    const key = this.chunkKey(hash);

    const signed = await this._sign(this.endpoints.signGet, {
      key,
      method: 'GET',
    });

    const res = await this.fetch(signed.url, {
      method: signed.method ?? 'GET',
      headers: signed.headers ?? {},
    });

    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Cloud GET failed (${res.status}) for chunk ${hash}.`);
    }

    const encrypted = await res.arrayBuffer();
    return decryptBuffer(cryptoKey, encrypted, key);
  }

  /**
   * Check whether an encrypted chunk exists in the cloud bucket.
   * @param {string} hash
   * @returns {Promise<boolean>}
   */
  async hasChunk(hash) {
    const key = this.chunkKey(hash);
    const signed = await this._sign(this.endpoints.signGet, {
      key,
      method: 'HEAD',
    });

    const res = await this.fetch(signed.url, {
      method: signed.method ?? 'HEAD',
      headers: signed.headers ?? {},
    });

    if (res.status === 404) return false;
    if (!res.ok) {
      throw new Error(`Cloud HEAD failed (${res.status}) for chunk ${hash}.`);
    }
    return true;
  }

  /**
   * Delete an encrypted chunk from the cloud bucket.
   * @param {string} hash
   * @returns {Promise<{ key: string, deleted: boolean }>}
   */
  async deleteChunk(hash) {
    const key = this.chunkKey(hash);
    const signed = await this._sign(this.endpoints.signDelete, {
      key,
      method: 'DELETE',
    });

    const res = await this.fetch(signed.url, {
      method: signed.method ?? 'DELETE',
      headers: signed.headers ?? {},
    });

    if (res.status === 404) return { key, deleted: false };
    if (!res.ok) {
      throw new Error(`Cloud DELETE failed (${res.status}) for chunk ${hash}.`);
    }
    return { key, deleted: true };
  }

  /**
   * Encrypt and store a room's manifest array.
   * @param {string} room
   * @param {Array<any>} manifestArray
   * @returns {Promise<{ key: string, size: number }>}
   */
  async putManifest(room, manifestArray) {
    if (!Array.isArray(manifestArray)) {
      throw new TypeError('manifestArray must be an Array.');
    }

    const cryptoKey = await this._getKey();
    const key = this.manifestKey(room);
    const encrypted = await encryptJSON(cryptoKey, manifestArray, key);

    const signed = await this._sign(this.endpoints.signPut, {
      key,
      method: 'PUT',
      contentType: 'application/octet-stream',
    });

    const res = await this.fetch(signed.url, {
      method: signed.method ?? 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        ...(signed.headers ?? {}),
      },
      body: encrypted,
    });

    if (!res.ok) {
      throw new Error(`Cloud PUT failed (${res.status}) for manifest ${room}.`);
    }

    return { key, size: encrypted.byteLength };
  }

  /**
   * Fetch and decrypt a room's manifest array. Returns null if not found (404).
   * @param {string} room
   * @returns {Promise<Array<any>|null>}
   */
  async getManifest(room) {
    const cryptoKey = await this._getKey();
    const key = this.manifestKey(room);

    const signed = await this._sign(this.endpoints.signGet, {
      key,
      method: 'GET',
    });

    const res = await this.fetch(signed.url, {
      method: signed.method ?? 'GET',
      headers: signed.headers ?? {},
    });

    if (res.status === 404) return null;
    if (!res.ok) {
      throw new Error(`Cloud GET failed (${res.status}) for manifest ${room}.`);
    }

    const encrypted = await res.arrayBuffer();
    return decryptJSON(cryptoKey, encrypted, key);
  }
}

export default EncryptedCloudStore;
