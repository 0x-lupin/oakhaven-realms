import { ClientMsg } from '../../shared/core/Protocol.js';

const DEFAULT_LIMITS = Object.freeze({
  input: { capacity: 180, refillPerSec: 130 },
  actions: { capacity: 30, refillPerSec: 15 },
  chat: { capacity: 5, refillPerSec: 1.0 },
  maxStrikes: 25,
  strikeDecayPerSec: 2,
  warnThrottleMs: 2000,
});

/**
 * Per-connection multi-bucket token-bucket rate limiter shared by both
 * WebSocket and HTTP RPC sessions to block packet flooding and chat spam.
 */
export class SessionRateLimiter {
  constructor(config = null, now = Date.now()) {
    const cfg = config || DEFAULT_LIMITS;
    this.maxStrikes = cfg.maxStrikes ?? DEFAULT_LIMITS.maxStrikes;
    this.strikeDecayPerSec = cfg.strikeDecayPerSec ?? DEFAULT_LIMITS.strikeDecayPerSec;
    this.warnThrottleMs = cfg.warnThrottleMs ?? DEFAULT_LIMITS.warnThrottleMs;

    const mkBucket = (entry, fallback) => {
      const cap = Math.max(1, Number(entry?.capacity) || fallback.capacity);
      const refill = Math.max(0.1, Number(entry?.refillPerSec) || fallback.refillPerSec);
      return { capacity: cap, refillPerSec: refill, tokens: cap };
    };

    this._buckets = {
      input: mkBucket(cfg.input, DEFAULT_LIMITS.input),
      actions: mkBucket(cfg.actions, DEFAULT_LIMITS.actions),
      chat: mkBucket(cfg.chat, DEFAULT_LIMITS.chat),
    };

    this._lastRefillAt = now;
    this._lastWarnAt = 0;
    this.strikes = 0;
  }

  _refill(now) {
    const elapsedSec = Math.max(0, (now - this._lastRefillAt) / 1000);
    if (elapsedSec <= 0) return;
    this._lastRefillAt = now;

    for (const bucket of Object.values(this._buckets)) {
      bucket.tokens = Math.min(bucket.capacity, bucket.tokens + elapsedSec * bucket.refillPerSec);
    }
    this.strikes = Math.max(0, this.strikes - elapsedSec * this.strikeDecayPerSec);
  }

  _bucketNameForType(msgType) {
    if (msgType === ClientMsg.INPUT || msgType === ClientMsg.PING) return 'input';
    if (msgType === ClientMsg.CHAT) return 'chat';
    return 'actions';
  }

  consume(msgType, now = Date.now()) {
    this._refill(now);
    const bucketName = this._bucketNameForType(msgType);
    const bucket = this._buckets[bucketName];

    if (bucket.tokens >= 1) {
      bucket.tokens -= 1;
      return {
        allowed: true,
        bucket: bucketName,
        shouldWarn: false,
        shouldDisconnect: false,
      };
    }

    this.strikes += bucketName === 'chat' ? 0.25 : 1;
    const shouldWarn = now - this._lastWarnAt >= this.warnThrottleMs;
    if (shouldWarn) {
      this._lastWarnAt = now;
    }
    const shouldDisconnect = this.strikes >= this.maxStrikes;

    return {
      allowed: false,
      bucket: bucketName,
      shouldWarn,
      shouldDisconnect,
    };
  }

  recordMalformed(now = Date.now()) {
    this._refill(now);
    this.strikes += 2;
    return {
      shouldDisconnect: this.strikes >= this.maxStrikes,
    };
  }
}
