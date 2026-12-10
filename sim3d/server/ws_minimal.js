'use strict';
// Simulation transport only. No remote connector. Handshake origin/Host policy is in index.js.
const {createHash} = require('node:crypto');
const LIMIT = 1024 * 1024;
const decoder = new TextDecoder('utf-8', {fatal: true});
function frame(op, payload) {
  const size = payload.length;
  const n = size < 126 ? 2 : size <= 0xffff ? 4 : 10;
  const header = Buffer.alloc(n);
  header[0] = 0x80 | op;
  header[1] = n === 2 ? size : n === 4 ? 126 : 127;
  if (n === 4) header.writeUInt16BE(size, 2);
  if (n === 10) header.writeBigUInt64BE(BigInt(size), 2);
  return Buffer.concat([header, payload]);
}
function accept(req, socket, head) {
  const h = req.headers, key = h['sec-websocket-key'];
  if (req.method !== 'GET' || h.upgrade?.toLowerCase() !== 'websocket' ||
    !String(h.connection).toLowerCase().split(',').some(t => t.trim() === 'upgrade') ||
    h['sec-websocket-version'] !== '13' || typeof key !== 'string' ||
    !/^[a-zA-Z0-9+/]{22}==$/.test(key) || Buffer.from(key, 'base64').length !== 16) {
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    return null;
  }
  const digest = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + digest + '\r\n\r\n');
  let buffer = Buffer.alloc(0), fragments = null, length = 0, closing = false, closed = false;
  const peer = {onText: null, onEnd: null, send(obj) {
    if (closing || socket.destroyed) return false;
    const data = Buffer.from(JSON.stringify(obj));
    if (data.length > LIMIT || socket.writableLength > LIMIT * 2) { stop(1009); return false; }
    socket.write(frame(1, data)); return true;
  }, close: () => stop(1000)};
  function stop(code, echo) {
    if (closing) return;
    closing = true;
    const data = echo ?? Buffer.from([code >> 8, code & 255]);
    if (!socket.destroyed) {
      socket.end(frame(8, data));
      const timer = setTimeout(() => socket.destroy(), 200);
      timer.unref(); socket.once('close', () => clearTimeout(timer));
    }
  }
  function consume(chunk) {
    if (closing) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length >= 2 && !closing) {
      const [a, b] = buffer, op = a & 15, fin = Boolean(a & 128);
      if ((a & 112) || !(b & 128) || ![0,1,8,9,10].includes(op) || (op > 7 && !fin)) return stop(1002);
      let size = b & 127, i = 2;
      if (op > 7 && size > 125) return stop(1002);
      if (size === 126) {
        if (buffer.length < 4) break;
        size = buffer.readUInt16BE(2); i = 4;
        if (size < 126) return stop(1002);
      } else if (size === 127) {
        if (buffer.length < 10) break;
        const big = buffer.readBigUInt64BE(2);
        if (big < 65536n || big >> 63n) return stop(1002);
        if (big > BigInt(LIMIT)) return stop(1009);
        size = Number(big); i = 10;
      }
      if (size > LIMIT || (op <= 1 && length + size > LIMIT)) return stop(1009);
      if (buffer.length < i + 4 + size) break;
      const mask = buffer.subarray(i, i + 4), data = Buffer.from(buffer.subarray(i + 4, i + 4 + size));
      buffer = buffer.subarray(i + 4 + size);
      for (let k = 0; k < size; k++) data[k] ^= mask[k % 4];
      if (op === 8) {
        if (size === 1) return stop(1002);
        if (size >= 2) {
          const code = data.readUInt16BE(0);
          if (!((code >= 1000 && code <= 1014 && ![1004,1005,1006].includes(code)) || (code >= 3000 && code <= 4999))) return stop(1002);
          try { decoder.decode(data.subarray(2)); } catch { return stop(1007); }
        }
        return stop(1000, data);
      }
      if (op === 9) { if (socket.writableLength > LIMIT * 2) return stop(1009); socket.write(frame(10, data)); continue; }
      if (op === 10) continue;
      if (op === 1 && fragments || op === 0 && !fragments) return stop(1002);
      if (!fragments) fragments = [];
      if (fragments.length >= 1024) return stop(1009);
      fragments.push(data); length += size;
      if (fin) {
        let text;
        try { text = decoder.decode(Buffer.concat(fragments, length)); } catch { return stop(1007); }
        fragments = null; length = 0;
        try { peer.onText?.(text); } catch { return stop(1011); }
      }
    }
    if (buffer.length > LIMIT + 14) stop(1009);
  }
  const done = () => { if (!closed) { closed = true; closing = true; peer.onEnd?.(); } };
  socket.on('data', consume); socket.on('close', done);
  socket.on('error', () => { socket.destroy(); done(); });
  if (head.length) queueMicrotask(() => consume(head));
  return peer;
}
module.exports = {accept};
