import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class WebSocketConnection extends EventEmitter {
  constructor(socket, id) {
    super();
    this.socket = socket;
    this.id = id;
    this.isOpen = true;
    this.isAlive = true;
    this._buffer = Buffer.alloc(0);

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._handleClose());
    socket.on('end', () => this._handleClose());
    socket.on('error', () => this._handleClose());
  }

  send(text) {
    if (!this.isOpen || this.socket.destroyed) return false;
    const payload = Buffer.from(String(text), 'utf8');
    const frame = encodeFrame(0x1, payload);
    try {
      this.socket.write(frame);
      return true;
    } catch {
      this._handleClose();
      return false;
    }
  }

  ping() {
    if (!this.isOpen || this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(0x9, Buffer.alloc(0)));
    } catch {
      this._handleClose();
    }
  }

  close(code = 1000, reason = '') {
    if (!this.isOpen) return;
    this.isOpen = false;
    try {
      const reasonBuf = Buffer.from(reason, 'utf8');
      const payload = Buffer.alloc(2 + reasonBuf.length);
      payload.writeUInt16BE(code, 0);
      reasonBuf.copy(payload, 2);
      this.socket.end(encodeFrame(0x8, payload));
    } catch {
      this.socket.destroy();
    }
  }

  _onData(chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk]);
    while (this._buffer.length >= 2) {
      const firstByte = this._buffer[0];
      const secondByte = this._buffer[1];
      const opcode = firstByte & 0x0f;
      const isMasked = Boolean(secondByte & 0x80);
      let payloadLen = secondByte & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (this._buffer.length < 4) return;
        payloadLen = this._buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this._buffer.length < 10) return;
        const bigLen = this._buffer.readBigUInt64BE(2);
        if (bigLen > 1048576n) {
          this.close(1009, 'Payload too large');
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > 131072) {
        this.close(1009, 'Frame exceeds max size');
        return;
      }

      const maskLen = isMasked ? 4 : 0;
      const totalFrameLen = offset + maskLen + payloadLen;
      if (this._buffer.length < totalFrameLen) return;

      const payload = Buffer.from(
        this._buffer.subarray(offset + maskLen, totalFrameLen)
      );
      if (isMasked) {
        const mask = this._buffer.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) {
          payload[i] ^= mask[i & 3];
        }
      }

      this._buffer = this._buffer.subarray(totalFrameLen);
      this.isAlive = true;

      if (opcode === 0x1) {
        // UTF-8 Text Frame
        this.emit('message', payload.toString('utf8'));
      } else if (opcode === 0x8) {
        // Connection Close
        this.close();
        this._handleClose();
        return;
      } else if (opcode === 0x9) {
        // Ping -> reply with Pong
        if (this.isOpen && !this.socket.destroyed) {
          this.socket.write(encodeFrame(0x0a, payload));
        }
      } else if (opcode === 0x0a) {
        // Pong
        this.isAlive = true;
      }
    }
  }

  _handleClose() {
    if (!this.isOpen && this._closedEmitted) return;
    this.isOpen = false;
    if (!this._closedEmitted) {
      this._closedEmitted = true;
      this.emit('close');
    }
  }
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Zero-dependency RFC 6455 WebSocket Server attached to a Node.js HTTP server.
 */
export class WebSocketServer extends EventEmitter {
  constructor(httpServer, { path = '/ws', heartbeatMs = 25000 } = {}) {
    super();
    this.path = path;
    /** @type {Map<string, WebSocketConnection>} */
    this.clients = new Map();
    this._nextConnId = 1;

    httpServer.on('upgrade', (req, socket) => this._handleUpgrade(req, socket));

    this._heartbeatTimer = setInterval(() => {
      for (const conn of this.clients.values()) {
        if (!conn.isAlive) {
          conn.socket.destroy();
          this.clients.delete(conn.id);
          continue;
        }
        conn.isAlive = false;
        conn.ping();
      }
    }, heartbeatMs);
    this._heartbeatTimer.unref?.();
  }

  _handleUpgrade(req, socket) {
    const reqUrl = new URL(req.url || '/', 'http://localhost');
    if (this.path && reqUrl.pathname !== this.path && !reqUrl.pathname.endsWith(this.path)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    const key = req.headers['sec-websocket-key'];
    if (!key || typeof key !== 'string') {
      socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      socket.destroy();
      return;
    }

    const acceptKey = crypto
      .createHash('sha1')
      .update(key.trim() + WS_GUID)
      .digest('base64');

    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey}`,
      '\r\n',
    ];
    socket.write(headers.join('\r\n'));

    const id = `ws_${this._nextConnId++}`;
    const conn = new WebSocketConnection(socket, id);
    this.clients.set(id, conn);
    conn.on('close', () => {
      this.clients.delete(id);
    });
    this.emit('connection', conn, req);
  }

  closeAll() {
    clearInterval(this._heartbeatTimer);
    for (const conn of this.clients.values()) {
      conn.close(1001, 'Server shutting down');
    }
    this.clients.clear();
  }
}
