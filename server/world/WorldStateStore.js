import crypto from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getAdminFirestore } from './FirebaseAdmin.js';

const MAX_IN_MEMORY_LEDGER = 500;

/**
 * Authoritative Shared World State Persistence, Economy Audit Ledger, and Shard Coordinator.
 *
 * Persists shared multi-player world state across restarts:
 * - Regional Auction House orders (`worldMarketOrders`) & claimable payouts (`worldMarketPayouts`)
 * - Guilds, rosters, treasuries & shared vaults (`guilds`)
 * - Zone Territory ownership (`territories`)
 * - Immutable economy audit ledger (`economyLedger`)
 * - Multi-instance sharding heartbeat & zone ownership (`shards`)
 *
 * In Cloud Run / production (`useFirestore: true`), commits critical mutations using Firestore
 * transactions (`runTransaction`). In local/test mode (`filePath`), writes atomically via
 * temp-file + rename so restart durability is verified end-to-end in `npm test`.
 */
export class WorldStateStore {
  constructor({
    filePath = null,
    useFirestore = false,
    shardId = process.env.SHARD_ID || 'shard-primary',
    assignedZones = null,
  } = {}) {
    this.filePath = filePath;
    this.useFirestore = Boolean(useFirestore);
    this.shardId = String(shardId || 'shard-primary').slice(0, 64);
    this.assignedZones = Array.isArray(assignedZones)
      ? assignedZones.filter(Boolean)
      : typeof process.env.SHARD_ZONES === 'string' && process.env.SHARD_ZONES.trim()
        ? process.env.SHARD_ZONES.split(',')
            .map((z) => z.trim())
            .filter(Boolean)
        : [];

    this._db = null;
    this._dirty = false;
    this._flushing = false;
    this._startedAt = Date.now();
    this._lastHeartbeatAt = 0;

    /** @type {{ marketOrders: Record<string, any>, marketPayouts: Record<string, any>, guilds: Record<string, any>, territories: Record<string, any>, ledger: Array<any> }} */
    this.state = {
      marketOrders: {},
      marketPayouts: {},
      guilds: {},
      territories: {},
      ledger: [],
    };
  }

  async init() {
    if (this.useFirestore) {
      try {
        this._db = await getAdminFirestore();
        if (this._db) {
          await this._loadFromFirestore();
        }
      } catch (err) {
        console.warn('[WorldStateStore] Firestore init unavailable:', err.message);
        this._db = null;
      }
      return;
    }

    if (!this.filePath) return;
    try {
      const raw = await readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.state.marketOrders = parsed.marketOrders || {};
        this.state.marketPayouts = parsed.marketPayouts || {};
        this.state.guilds = parsed.guilds || {};
        this.state.territories = parsed.territories || {};
        this.state.ledger = Array.isArray(parsed.ledger)
          ? parsed.ledger.slice(-MAX_IN_MEMORY_LEDGER)
          : [];
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.warn('[WorldStateStore] Starting fresh world state:', err.message);
      }
    }
  }

  async _loadFromFirestore() {
    if (!this._db) return;
    try {
      const [ordersSnap, payoutsSnap, guildsSnap, terrSnap] = await Promise.all([
        this._db.collection('worldMarketOrders').limit(500).get(),
        this._db.collection('worldMarketPayouts').limit(500).get(),
        this._db.collection('guilds').limit(200).get(),
        this._db.collection('territories').limit(50).get(),
      ]);

      ordersSnap.forEach((doc) => {
        this.state.marketOrders[doc.id] = doc.data();
      });
      payoutsSnap.forEach((doc) => {
        this.state.marketPayouts[doc.id] = doc.data();
      });
      guildsSnap.forEach((doc) => {
        this.state.guilds[doc.id] = doc.data();
      });
      terrSnap.forEach((doc) => {
        this.state.territories[doc.id] = doc.data();
      });
    } catch (err) {
      console.warn('[WorldStateStore] Initial Firestore load skipped:', err.message);
    }
  }

  /**
   * Persist or delete a single document in a shared world collection using Firestore
   * transactions when in Firestore mode, or marking the local atomic file store dirty.
   */
  async commitDoc(collectionName, docId, dataOrNull) {
    const cleanId = String(docId || '');
    if (!cleanId) return;

    const bucket = this._bucketForCollection(collectionName);
    if (bucket) {
      if (dataOrNull === null) {
        delete bucket[cleanId];
      } else {
        bucket[cleanId] = structuredClone(dataOrNull);
      }
    }

    if (this.useFirestore && this._db) {
      const ref = this._db.collection(collectionName).doc(cleanId);
      try {
        await this._db.runTransaction(async (tx) => {
          if (dataOrNull === null) {
            tx.delete(ref);
          } else {
            tx.set(ref, structuredClone(dataOrNull));
          }
        });
      } catch (err) {
        console.error(`[WorldStateStore] Transaction commit failed (${collectionName}/${cleanId}):`, err.message);
      }
      return;
    }

    this._dirty = true;
  }

  /**
   * Commit multiple document changes atomically (Firestore transaction or local batch flush).
   * @param {Array<{ collection: string, id: string, data: any|null }>} ops
   */
  async commitBatch(ops = []) {
    if (!Array.isArray(ops) || ops.length === 0) return;
    for (const op of ops) {
      const bucket = this._bucketForCollection(op.collection);
      if (bucket) {
        if (op.data === null) delete bucket[String(op.id)];
        else bucket[String(op.id)] = structuredClone(op.data);
      }
    }

    if (this.useFirestore && this._db) {
      try {
        await this._db.runTransaction(async (tx) => {
          for (const op of ops) {
            const ref = this._db.collection(op.collection).doc(String(op.id));
            if (op.data === null) tx.delete(ref);
            else tx.set(ref, structuredClone(op.data));
          }
        });
      } catch (err) {
        console.error('[WorldStateStore] Atomic batch transaction failed:', err.message);
      }
      return;
    }

    this._dirty = true;
  }

  /**
   * Append an immutable entry to the economy audit ledger (`economyLedger`).
   */
  recordLedgerEvent(entry = {}) {
    const record = {
      id: `led_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      shardId: this.shardId,
      ts: Date.now(),
      ...structuredClone(entry),
    };
    this.state.ledger.push(record);
    if (this.state.ledger.length > MAX_IN_MEMORY_LEDGER) {
      this.state.ledger.splice(0, this.state.ledger.length - MAX_IN_MEMORY_LEDGER);
    }

    if (this.useFirestore && this._db) {
      this._db
        .collection('economyLedger')
        .doc(record.id)
        .set(record)
        .catch((err) => {
          console.error('[WorldStateStore] Ledger write failed:', err.message);
        });
    } else {
      this._dirty = true;
    }
    return record;
  }

  getRecentLedger(limit = 50) {
    const n = Math.max(1, Math.min(MAX_IN_MEMORY_LEDGER, Number(limit) || 50));
    return this.state.ledger.slice(-n).reverse();
  }

  /**
   * Periodic shard presence heartbeat for horizontal multi-shard readiness.
   */
  async heartbeatShard({ playersOnline = 0, zones = [] } = {}) {
    this._lastHeartbeatAt = Date.now();
    const doc = {
      shardId: this.shardId,
      assignedZones: this.assignedZones.length ? this.assignedZones : zones,
      playersOnline,
      startedAt: this._startedAt,
      lastHeartbeatAt: this._lastHeartbeatAt,
      status: 'online',
    };
    if (this.useFirestore && this._db) {
      try {
        await this._db.collection('shards').doc(this.shardId).set(doc, { merge: true });
      } catch {
        // Non-fatal heartbeat failure
      }
    }
    return doc;
  }

  getShardStatus(activeZoneIds = []) {
    return {
      shardId: this.shardId,
      assignedZones: this.assignedZones.length ? this.assignedZones : activeZoneIds,
      startedAt: this._startedAt,
      lastHeartbeatAt: this._lastHeartbeatAt || this._startedAt,
      uptimeSec: Math.floor((Date.now() - this._startedAt) / 1000),
      ledgerEntries: this.state.ledger.length,
    };
  }

  _bucketForCollection(name) {
    if (name === 'worldMarketOrders') return this.state.marketOrders;
    if (name === 'worldMarketPayouts') return this.state.marketPayouts;
    if (name === 'guilds') return this.state.guilds;
    if (name === 'territories') return this.state.territories;
    return null;
  }

  async flush() {
    if (this.useFirestore || !this.filePath || !this._dirty || this._flushing) return;
    this._flushing = true;
    this._dirty = false;
    try {
      const dir = path.dirname(this.filePath);
      await mkdir(dir, { recursive: true });
      const tmpPath = `${this.filePath}.tmp.${process.pid}`;
      await writeFile(tmpPath, JSON.stringify(this.state, null, 2), 'utf8');
      await rename(tmpPath, this.filePath);
    } catch (err) {
      this._dirty = true;
      console.error('[WorldStateStore] Local flush failed:', err.message);
    } finally {
      this._flushing = false;
    }
  }
}
