// A stand-in for `codex app-server proxy` (review #8): accepts the WebSocket
// upgrade, answers every JSON-RPC request with an error, and never exits on
// its own, like a proxy stuck on a daemon that rejects initialization. It
// records its pid so the test can check that the client killed it.
import { writeFileSync } from 'node:fs';

writeFileSync(process.env.FAKE_PROXY_PIDFILE, String(process.pid));
let buf = Buffer.alloc(0);
let upgraded = false;

function frame(text) {
  const payload = Buffer.from(text);
  const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (!upgraded) {
    const end = buf.indexOf('\r\n\r\n');
    if (end < 0) return;
    buf = buf.subarray(end + 4);
    upgraded = true;
    process.stdout.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n');
  }
  while (buf.length >= 2) {
    let len = buf[1] & 0x7f;
    let off = 2;
    if (len === 126) {
      len = buf.readUInt16BE(2);
      off = 4;
    }
    if (buf.length < off + 4 + len) return;
    const mask = buf.subarray(off, off + 4);
    const body = Buffer.alloc(len);
    for (let i = 0; i < len; i++) body[i] = buf[off + 4 + i] ^ mask[i % 4];
    buf = buf.subarray(off + 4 + len);
    const msg = JSON.parse(body.toString());
    if (msg.id !== undefined) {
      process.stdout.write(frame(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'daemon rejected initialize' } })));
    }
  }
});
setInterval(() => {}, 1 << 30);
