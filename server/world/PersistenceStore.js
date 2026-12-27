import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getAdminFirestore } from './FirebaseAdmin.js';

/**
 * Character persistence store supporting:
 * 1. Cloud Firestore Enterprise (`oakhaven-realms-db`, collection `characters/{uid}`)
 *    for verified Firebase Auth players in production / Cloud Run.
 * 2. Atomic local JSON file mode when `filePath` is explicitly provided (used by automated tests).
 */
export class PersistenceStore {
  /**
   * @param {{ filePath?: string|null, useFirestore?: boolean }} options
   */
  constructor(options = {}) {
    // Support legacy positional string argument from tests if ever passed
    if (typeof options === 'string' || options === null) {
      this.filePath = options;
      this.useFirestore = false;
    } else {
      this.filePath = options.filePath ?? null;
      this.useFirestore = Boolean(options.useFirestore);
    }

    /** @type {Record<string, any>} */
    this._records = {};
    /** @type {Set<string>} */
    this._dirtyKeys = new Set();
    this._saving = false;
    this._db = null;
  }

  async init() {
    if (this.useFirestore) {
      try {
        this._db = await getAdminFirestore();
      } catch (err) {
        console.warn('[PersistenceStore] Firestore init unavailable:', err.message);
        this._db = null;
      }
      return;
    }

    if (!this.filePath) return;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this._records = parsed;
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('[PersistenceStore] Starting fresh store:', err.message);
      }
      this._records = {};
    }
  }

  /**
   * Load a player's saved record (from Firestore when enabled, or local cache in test mode).
   */
  async loadPlayer(key) {
    if (!key) return null;
    if (this.useFirestore && this._db) {
      try {
        const snap = await this._db.collection('characters').doc(String(key)).get();
        if (!snap.exists) return null;
        const data = snap.data();
        if (data) {
          this._records[key] = structuredClone(data);
          return structuredClone(data);
        }
        return null;
      } catch (err) {
        console.error('[PersistenceStore] Firestore loadPlayer failed:', err.message);
        return this._records[key] ? structuredClone(this._records[key]) : null;
      }
    }
    const rec = this._records[key];
    return rec ? structuredClone(rec) : null;
  }

  getPlayer(key) {
    if (!key) return null;
    const rec = this._records[key];
    return rec ? structuredClone(rec) : null;
  }

  setPlayer(key, data) {
    if (!key) return;
    const payload = structuredClone({
      ...data,
      ownerId: String(key),
      updatedAt: Date.now(),
    });
    this._records[key] = payload;
    this._dirtyKeys.add(String(key));
  }

  async savePlayerNow(key, data) {
    if (!key) return false;
    this.setPlayer(key, data);
    if (this.useFirestore && this._db) {
      try {
        const record = this._records[key];
        await this._db.collection('characters').doc(String(key)).set(record, { merge: true });
        this._dirtyKeys.delete(String(key));
        return true;
      } catch (err) {
        console.error('[PersistenceStore] Firestore savePlayerNow failed:', err.message);
        return false;
      }
    }
    await this.flush();
    return true;
  }

  async flush() {
    if (this._dirtyKeys.size === 0 || this._saving) return;
    this._saving = true;

    try {
      if (this.useFirestore) {
        if (!this._db) return;
        const keys = [...this._dirtyKeys];
        this._dirtyKeys.clear();
        for (const key of keys) {
          const rec = this._records[key];
          if (!rec) continue;
          try {
            await this._db.collection('characters').doc(key).set(rec, { merge: true });
          } catch (err) {
            console.error(`[PersistenceStore] Firestore flush failed for ${key}:`, err.message);
            this._dirtyKeys.add(key);
          }
        }
        return;
      }

      if (!this.filePath) {
        this._dirtyKeys.clear();
        return;
      }

      this._dirtyKeys.clear();
      const dir = path.dirname(this.filePath);
      await mkdir(dir, { recursive: true });
      const tmpPath = `${this.filePath}.tmp.${process.pid}`;
      const json = JSON.stringify(this._records, null, 2);
      await writeFile(tmpPath, json, 'utf8');
      await rename(tmpPath, this.filePath);
    } catch (err) {
      console.error('[PersistenceStore] Failed flush:', err.message);
    } finally {
      this._saving = false;
    }
  }
}
