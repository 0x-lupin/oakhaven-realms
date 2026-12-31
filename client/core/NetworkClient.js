import {
  ClientMsg,
  decodePacket,
  encodePacket,
  ServerMsg,
} from 'shared/core/Protocol.js';

/**
 * Dual-transport browser client <-> EventBus bridge:
 * 1. Connects via native WebSocket (`/ws`) with automatic reconnect & RTT ping.
 * 2. Automatically falls back to HTTP RPC polling (`POST /api/rpc`) if WebSocket
 *    upgrades are blocked by an HTTP-only Preview proxy (or when `?transport=http` is set).
 */
export class NetworkClient {
  constructor({ events }) {
    this.events = events;
    this.ws = null;
    this.connected = false;
    this.transport = 'connecting'; // 'ws' | 'http' | 'connecting'
    this.rttMs = 0;

    this._joinPayload = null;
    this._pingTimer = null;
    this._reconnectTimer = null;
    this._wsOpenTimer = null;

    // HTTP polling fallback state
    this._httpActive = false;
    this._httpSid = null;
    this._httpQueue = [];
    this._httpInFlight = false;
    this._httpPollTimer = null;
    this._httpNeedsJoin = false;
  }

  _resolveEndpoint(relPath) {
    return new URL(`../${relPath}`, import.meta.url);
  }

  connect(joinPayload = {}) {
    this._joinPayload = joinPayload;
    this._stopAll();

    const params = new URLSearchParams(window.location.search);
    const forced = params.get('transport');
    if (forced === 'http') {
      this._startHttpPolling();
      return;
    }

    this._connectWebSocket();
  }

  _stopAll() {
    clearInterval(this._pingTimer);
    clearTimeout(this._reconnectTimer);
    clearTimeout(this._wsOpenTimer);
    clearTimeout(this._httpPollTimer);
    this._httpActive = false;
    this._httpInFlight = false;
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
  }

  _connectWebSocket() {
    this.transport = 'connecting';
    this.events.emit('net:status', { connected: false, transport: 'connecting' });

    const wsUrlObj = this._resolveEndpoint('ws');
    wsUrlObj.protocol = wsUrlObj.protocol === 'https:' ? 'wss:' : 'ws:';

    let ws;
    try {
      ws = new WebSocket(wsUrlObj.href);
    } catch {
      this._startHttpPolling();
      return;
    }

    this.ws = ws;
    let openedOnce = false;
    let fellBack = false;

    const triggerFallback = () => {
      if (fellBack || openedOnce) return;
      fellBack = true;
      clearTimeout(this._wsOpenTimer);
      try {
        ws.close();
      } catch {}
      if (this.ws === ws) this.ws = null;
      this._startHttpPolling();
    };

    // Give Cloud Run cold starts enough time before falling back to HTTP polling
    this._wsOpenTimer = setTimeout(triggerFallback, 5500);

    ws.addEventListener('open', () => {
      if (fellBack) {
        try {
          ws.close();
        } catch {}
        return;
      }
      openedOnce = true;
      clearTimeout(this._wsOpenTimer);
      this.connected = true;
      this.transport = 'ws';
      this.events.emit('net:status', { connected: true, transport: 'ws' });
      this.send(ClientMsg.JOIN, this._joinPayload);

      clearInterval(this._pingTimer);
      this._pingTimer = setInterval(() => {
        this.send(ClientMsg.PING, { t: performance.now() });
      }, 4000);
    });

    ws.addEventListener('message', (ev) => {
      this._handleRawPacket(typeof ev.data === 'string' ? ev.data : '');
    });

    ws.addEventListener('error', () => {
      if (!openedOnce) {
        triggerFallback();
      }
    });

    ws.addEventListener('close', () => {
      clearTimeout(this._wsOpenTimer);
      if (!openedOnce) {
        triggerFallback();
        return;
      }
      if (this.ws !== ws) return;
      this.connected = false;
      clearInterval(this._pingTimer);
      this.events.emit('net:status', { connected: false, transport: 'ws' });
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = setTimeout(() => {
        if (!this.connected && !this._httpActive && this._joinPayload) {
          this._connectWebSocket();
        }
      }, 2200);
    });
  }

  _startHttpPolling() {
    if (this._httpActive) return;
    this._httpActive = true;
    this.transport = 'http';
    this._httpSid = null;
    this._httpNeedsJoin = true;
    this._httpQueue = [encodePacket(ClientMsg.JOIN, this._joinPayload || {})];
    this.events.emit('net:status', { connected: false, transport: 'http' });
    this._scheduleHttpPoll(0);
  }

  _scheduleHttpPoll(delayMs) {
    if (!this._httpActive) return;
    clearTimeout(this._httpPollTimer);
    this._httpPollTimer = setTimeout(() => this._pollHttpOnce(), delayMs);
  }

  _toBase64Url(str) {
    const bytes = new TextEncoder().encode(str);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  async _pollHttpOnce() {
    if (!this._httpActive || this._httpInFlight) return;
    this._httpInFlight = true;

    const batch = this._httpQueue.splice(0, this._httpQueue.length);
    if (this._httpNeedsJoin && !batch.some((raw) => raw.includes(`"${ClientMsg.JOIN}"`))) {
      batch.unshift(encodePacket(ClientMsg.JOIN, this._joinPayload || {}));
    }

    const rpcBaseUrl = this._resolveEndpoint('api/rpc');
    const startedAt = performance.now();

    const doGetRpc = async () => {
      const u = new URL(rpcBaseUrl.href);
      if (this._httpSid) u.searchParams.set('sid', this._httpSid);
      if (batch.length > 0) {
        u.searchParams.set('b', this._toBase64Url(JSON.stringify(batch)));
      }
      return fetch(u.href, { method: 'GET', cache: 'no-store' });
    };

    try {
      let res;
      if (batch.length === 0 || this._forceHttpGet) {
        res = await doGetRpc();
      } else {
        res = await fetch(rpcBaseUrl.href, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            sid: this._httpSid,
            packets: batch,
          }),
          cache: 'no-store',
        });
        if (res.status === 403 || res.status === 405) {
          this._forceHttpGet = true;
          res = await doGetRpc();
        }
      }

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const data = await res.json();
      const rtt = Math.max(1, Math.round(performance.now() - startedAt));
      this.rttMs = rtt;
      this.events.emit('net:rtt', { rttMs: rtt, transport: 'http' });

      if (data.sid && data.sid !== this._httpSid) {
        this._httpSid = data.sid;
      }
      this._httpNeedsJoin = false;

      if (!this.connected) {
        this.connected = true;
        this.events.emit('net:status', { connected: true, transport: 'http' });
      }

      if (Array.isArray(data.packets)) {
        for (const raw of data.packets) {
          this._handleRawPacket(raw);
        }
      }

      this._httpInFlight = false;
      const nextDelay = this._httpQueue.length > 0 ? 35 : 140;
      this._scheduleHttpPoll(nextDelay);
    } catch {
      this._httpInFlight = false;
      // Re-queue unsent outgoing packets so actions like Mount/Equip aren't dropped on transient retry
      if (batch.length > 0) {
        this._httpQueue.unshift(...batch);
      }
      if (this.connected) {
        this.connected = false;
        this.events.emit('net:status', { connected: false, transport: 'http' });
      }
      if (!this._httpSid) {
        this._httpNeedsJoin = true;
      }
      this._scheduleHttpPoll(1000);
    }
  }

  _handleRawPacket(raw) {
    const pkt = decodePacket(typeof raw === 'string' ? raw : '');
    if (!pkt) return;
    if (pkt.type === ServerMsg.PONG && pkt.payload?.t) {
      this.rttMs = Math.max(1, Math.round(performance.now() - pkt.payload.t));
      this.events.emit('net:rtt', { rttMs: this.rttMs, transport: this.transport });
      return;
    }
    this.events.emit(pkt.type, pkt.payload);
  }

  send(type, payload = {}) {
    if (this.transport === 'ws') {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
      this.ws.send(encodePacket(type, payload));
      return true;
    }

    if (this._httpActive) {
      const encoded = encodePacket(type, payload);
      // Keep ordered fixed-step INPUT packets (cap to latest 12 so HTTP fallback never drops walking dt)
      if (type === ClientMsg.INPUT) {
        let inputCount = 0;
        for (let i = 0; i < this._httpQueue.length; i++) {
          if (this._httpQueue[i].includes(`"t":"${ClientMsg.INPUT}"`)) inputCount++;
        }
        if (inputCount >= 12) {
          const oldestIdx = this._httpQueue.findIndex((raw) =>
            raw.includes(`"t":"${ClientMsg.INPUT}"`)
          );
          if (oldestIdx >= 0) this._httpQueue.splice(oldestIdx, 1);
        }
      }
      this._httpQueue.push(encoded);
      if (this._httpQueue.length > 40) {
        this._httpQueue.splice(0, this._httpQueue.length - 40);
      }
      if (!this._httpInFlight) {
        this._scheduleHttpPoll(0);
      }
      return true;
    }

    return false;
  }
}
