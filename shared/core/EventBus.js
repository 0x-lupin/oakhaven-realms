/**
 * Decoupled synchronous + deferred pub/sub EventBus shared by server and client.
 */
export class EventBus {
  constructor() {
    /** @type {Map<string, Set<Function>>} */
    this._listeners = new Map();
    /** @type {Array<{ event: string, payload: any }>} */
    this._queue = [];
  }

  /**
   * Subscribe to an event topic. Returns an unsubscribe function.
   * @param {string} event
   * @param {(payload: any) => void} handler
   * @returns {() => void}
   */
  on(event, handler) {
    let set = this._listeners.get(event);
    if (!set) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(handler);
    return () => this.off(event, handler);
  }

  /**
   * Subscribe once to an event topic.
   * @param {string} event
   * @param {(payload: any) => void} handler
   */
  once(event, handler) {
    const off = this.on(event, (payload) => {
      off();
      handler(payload);
    });
    return off;
  }

  /**
   * Unsubscribe a handler from an event topic.
   * @param {string} event
   * @param {Function} handler
   */
  off(event, handler) {
    const set = this._listeners.get(event);
    if (set) {
      set.delete(handler);
      if (set.size === 0) this._listeners.delete(event);
    }
  }

  /**
   * Emit immediately to all registered listeners.
   * @param {string} event
   * @param {any} [payload]
   */
  emit(event, payload) {
    const set = this._listeners.get(event);
    if (!set || set.size === 0) return;
    for (const handler of [...set]) {
      handler(payload);
    }
  }

  /**
   * Enqueue an event to be flushed cleanly at a deterministic tick boundary.
   * @param {string} event
   * @param {any} [payload]
   */
  enqueue(event, payload) {
    this._queue.push({ event, payload });
  }

  /**
   * Flush all queued events in FIFO order.
   */
  flush() {
    while (this._queue.length > 0) {
      const batch = this._queue.splice(0, this._queue.length);
      for (const { event, payload } of batch) {
        this.emit(event, payload);
      }
    }
  }

  clear() {
    this._listeners.clear();
    this._queue.length = 0;
  }
}
