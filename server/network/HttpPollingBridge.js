import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { ServerMsg, decodePacket } from '../../shared/core/Protocol.js';

/**
 * Virtual connection implementing the exact same interface as WebSocketConnection
 * (`id`, `isOpen`, `send(raw)`, `on('message')`, `on('close')`), allowing clients
 * behind HTTP-only Preview proxies (where WebSocket Upgrade is blocked) to play
 * on the exact same authoritative multiplayer ECS server!
 */
class HttpBridgeConnection extends EventEmitter {
  constructor(id) {
    super();
    this.id = id;
    this.isOpen = true;
    this.lastSeenAt = Date.now();
    /** @type {string[]} */
    this._outbox = [];
  }

  send(rawText) {
    if (!this.isOpen) return false;
    const str = String(rawText);
    // Deduplicate stale full snapshots/private states if client hasn't polled yet
    const pkt = decodePacket(str);
    if (pkt && (pkt.type === ServerMsg.SNAPSHOT || pkt.type === ServerMsg.PRIVATE_STATE)) {
      this._outbox = this._outbox.filter((existing) => {
        const parsed = decodePacket(existing);
        return !parsed || parsed.type !== pkt.type;
      });
    }
    this._outbox.push(str);
    if (this._outbox.length > 120) {
      this._outbox.splice(0, this._outbox.length - 120);
    }
    return true;
  }

  receiveClientPacket(rawText) {
    if (!this.isOpen) return;
    this.lastSeenAt = Date.now();
    this.emit('message', String(rawText));
  }

  flushOutbox() {
    this.lastSeenAt = Date.now();
    if (this._outbox.length === 0) return [];
    return this._outbox.splice(0, this._outbox.length);
  }

  close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this._outbox.length = 0;
    this.emit('close');
  }
}

export class HttpPollingBridge {
  constructor({ sessionTimeoutMs = 25000, maxBatchSize = 64 } = {}) {
    /** @type {Map<string, HttpBridgeConnection>} */
    this.sessions = new Map();
    this.maxBatchSize = maxBatchSize;
    this._onConnection = null;

    this._sweepTimer = setInterval(() => {
      const now = Date.now();
      for (const [sid, conn] of this.sessions.entries()) {
        if (now - conn.lastSeenAt > sessionTimeoutMs) {
          this.sessions.delete(sid);
          conn.close();
        }
      }
    }, 5000);
    this._sweepTimer.unref?.();
  }

  onConnection(handler) {
    this._onConnection = handler;
  }

  async handleHttpRpc(req, res, url) {
    try {
      let bodyObj = null;
      if (req.method === 'POST') {
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 131072) {
            res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ error: 'Payload too large' }));
            return;
          }
          chunks.push(chunk);
        }
        const raw = Buffer.concat(chunks).toString('utf8');
        bodyObj = raw ? JSON.parse(raw) : {};
      } else {
        const sid = url.searchParams.get('sid') || null;
        const b64 = url.searchParams.get('b') || '';
        const packets = b64
          ? JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'))
          : [];
        bodyObj = { sid, packets };
      }

      const incoming = Array.isArray(bodyObj?.packets) ? bodyObj.packets : [];
      if (incoming.length > 256) {
        res.writeHead(429, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'Too many packets in batch' }));
        return;
      }

      let sid = typeof bodyObj?.sid === 'string' && bodyObj.sid.length >= 6 ? bodyObj.sid : null;
      let conn = sid ? this.sessions.get(sid) : null;

      if (!conn) {
        sid = sid || `http_${crypto.randomUUID()}`;
        conn = new HttpBridgeConnection(sid);
        this.sessions.set(sid, conn);
        this._onConnection?.(conn);
      }

      const limit = Math.min(incoming.length, this.maxBatchSize);
      for (let i = 0; i < limit; i++) {
        const rawPkt = incoming[i];
        if (typeof rawPkt === 'string') {
          conn.receiveClientPacket(rawPkt);
        }
        if (!conn.isOpen) break;
      }

      const outgoing = conn.flushOutbox();
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify({ sid, packets: outgoing }));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Bad RPC request' }));
    }
  }

  closeAll() {
    clearInterval(this._sweepTimer);
    for (const conn of this.sessions.values()) {
      conn.close();
    }
    this.sessions.clear();
  }
}
