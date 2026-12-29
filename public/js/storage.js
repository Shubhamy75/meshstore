/**
 * IndexedDB Local Storage Engine for MeshStore
 *
 * Persists:
 *  - chunks: binary content-addressed blocks (key = SHA-256 hash)
 *  - manifest: file records + tombstones (key = fileId)
 *  - meta: local device identity and user-configured storage quota
 */

const DB_NAME = 'meshstore-db';
const DB_VERSION = 1;

function reqToPromise(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

export class LocalStorageEngine {
  constructor() {
    this.db = null;
    this.chunkSizes = new Map(); // hash -> byteLength (fast in-memory index)
    this.usedBytes = 0;
  }

  async open() {
    if (this.db) return this.db;
    const req = indexedDB.open(DB_NAME, DB_VERSION);

    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains('chunks')) {
        db.createObjectStore('chunks', { keyPath: 'hash' });
      }
      if (!db.objectStoreNames.contains('manifest')) {
        db.createObjectStore('manifest', { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };

    this.db = await reqToPromise(req);
    await this._rebuildChunkIndex();
    return this.db;
  }

  async _rebuildChunkIndex() {
    this.chunkSizes.clear();
    this.usedBytes = 0;
    const tx = this.db.transaction('chunks', 'readonly');
    const store = tx.objectStore('chunks');

    await new Promise((resolve, reject) => {
      const cursorReq = store.openCursor();
      cursorReq.onsuccess = (event) => {
        const cursor = event.target.result;
        if (cursor) {
          const val = cursor.value;
          const size = val.size ?? (val.data ? val.data.byteLength : 0);
          this.chunkSizes.set(val.hash, size);
          this.usedBytes += size;
          cursor.continue();
        } else {
          resolve();
        }
      };
      cursorReq.onerror = () => reject(cursorReq.error);
    });
  }

  // --- Meta ---

  async getMeta(key, fallback = null) {
    const tx = this.db.transaction('meta', 'readonly');
    const row = await reqToPromise(tx.objectStore('meta').get(key));
    return row ? row.value : fallback;
  }

  async setMeta(key, value) {
    const tx = this.db.transaction('meta', 'readwrite');
    await reqToPromise(tx.objectStore('meta').put({ key, value }));
  }

  // --- Device storage estimate ---

  async getBrowserEstimate() {
    if (navigator.storage && navigator.storage.estimate) {
      try {
        const est = await navigator.storage.estimate();
        return {
          quota: est.quota || 0,
          usage: est.usage || 0,
        };
      } catch {
        // Fallback below
      }
    }
    return { quota: 0, usage: this.usedBytes };
  }

  // --- Chunks ---

  hasChunk(hash) {
    return this.chunkSizes.has(hash);
  }

  getChunkHashes() {
    return Array.from(this.chunkSizes.keys());
  }

  getChunkCount() {
    return this.chunkSizes.size;
  }

  async putChunk(hash, arrayBuffer) {
    const size = arrayBuffer.byteLength;
    const prevSize = this.chunkSizes.get(hash);
    const tx = this.db.transaction('chunks', 'readwrite');
    await reqToPromise(
      tx.objectStore('chunks').put({
        hash,
        data: arrayBuffer,
        size,
        createdAt: Date.now(),
      })
    );
    if (prevSize !== undefined) {
      this.usedBytes -= prevSize;
    }
    this.chunkSizes.set(hash, size);
    this.usedBytes += size;
  }

  async getChunk(hash) {
    const tx = this.db.transaction('chunks', 'readonly');
    const row = await reqToPromise(tx.objectStore('chunks').get(hash));
    return row ? row.data : null;
  }

  async deleteChunk(hash) {
    const prevSize = this.chunkSizes.get(hash);
    if (prevSize === undefined) return;
    const tx = this.db.transaction('chunks', 'readwrite');
    await reqToPromise(tx.objectStore('chunks').delete(hash));
    this.chunkSizes.delete(hash);
    this.usedBytes = Math.max(0, this.usedBytes - prevSize);
  }

  // --- Manifest (CRDT LWW with Tombstones) ---

  async getAllManifestRecords() {
    const tx = this.db.transaction('manifest', 'readonly');
    const rows = await reqToPromise(tx.objectStore('manifest').getAll());
    return rows || [];
  }

  async getManifestRecord(id) {
    const tx = this.db.transaction('manifest', 'readonly');
    return reqToPromise(tx.objectStore('manifest').get(id));
  }

  async putManifestRecord(record) {
    const tx = this.db.transaction('manifest', 'readwrite');
    await reqToPromise(tx.objectStore('manifest').put(record));
  }

  /**
   * Merge an incoming manifest record using Last-Write-Wins rules.
   * Returns { changed: boolean, record }
   */
  async mergeManifestRecord(incoming) {
    if (!incoming || !incoming.id) return { changed: false, record: null };
    const local = await this.getManifestRecord(incoming.id);
    if (!local) {
      await this.putManifestRecord(incoming);
      return { changed: true, record: incoming };
    }

    const incomingTs = incoming.deleted ? (incoming.deletedAt || incoming.updatedAt || 0) : (incoming.updatedAt || 0);
    const localTs = local.deleted ? (local.deletedAt || local.updatedAt || 0) : (local.updatedAt || 0);

    // If incoming is strictly newer, accept it.
    // On tie, prefer tombstone (delete wins tie to prevent resurrection).
    if (incomingTs > localTs || (incomingTs === localTs && incoming.deleted && !local.deleted)) {
      await this.putManifestRecord(incoming);
      return { changed: true, record: incoming };
    }

    return { changed: false, record: local };
  }

  /**
   * Garbage-collect local chunks that are no longer referenced by any live (non-deleted) file.
   * Returns array of removed chunk hashes.
   */
  async garbageCollectChunks() {
    const records = await this.getAllManifestRecords();
    const referenced = new Set();
    for (const rec of records) {
      if (!rec.deleted && Array.isArray(rec.chunkHashes)) {
        for (const h of rec.chunkHashes) {
          referenced.add(h);
        }
      }
    }

    const removed = [];
    for (const hash of this.chunkSizes.keys()) {
      if (!referenced.has(hash)) {
        removed.push(hash);
      }
    }

    for (const hash of removed) {
      await this.deleteChunk(hash);
    }
    return removed;
  }

  /**
   * Wipe all local chunks and manifest entries on this device.
   */
  async clearAllData() {
    const tx = this.db.transaction(['chunks', 'manifest'], 'readwrite');
    await Promise.all([
      reqToPromise(tx.objectStore('chunks').clear()),
      reqToPromise(tx.objectStore('manifest').clear()),
    ]);
    this.chunkSizes.clear();
    this.usedBytes = 0;
  }
}
