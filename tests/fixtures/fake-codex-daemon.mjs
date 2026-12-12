// A stand-in for `codex app-server proxy` in front of a daemon with scripted
// threads: answers initialize, thread/loaded/list and thread/read from the JSON
// file FAKE_CODEX_THREADS names (an array of threads), and errors on anything
// else (so nothing is ever started). Exits when its stdin closes.
import { existsSync, readFileSync } from 'node:fs';

// `codex app-server daemon version`, as board doctor asks it.
if (process.argv.includes('features')) {
  console.log('mcp_lazy_stdio_startup  stable  true');
  process.exit(0);
}

if (process.argv.includes('version')) {
  console.log(JSON.stringify({ status: 'running', cliVersion: '9.9.9', appServerVersion: '9.9.9' }));
  process.exit(0);
}

const threads = JSON.parse(readFileSync(process.env.FAKE_CODEX_THREADS, 'utf8'));
let buf = Buffer.alloc(0);
let upgraded = false;

function frame(text) {
  const payload = Buffer.from(text);
  const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, payload]);
}

function answer(msg) {
  if (msg.method === 'initialize') return { result: {} };
  // A thread whose status is notLoaded (a guardian, say) is only in thread/list.
  if (msg.method === 'thread/loaded/list') return { result: { data: threads.filter((t) => t.status?.type !== 'notLoaded').map((t) => t.id) } };
  if (msg.method === 'thread/list') return { result: { data: threads.filter((t) => t.parentThreadId) } };
  if (msg.method === 'thread/read') {
    // While the file FAKE_CODEX_DOWN names exists, reads fail as from a daemon that isn't up.
    if (process.env.FAKE_CODEX_DOWN && existsSync(process.env.FAKE_CODEX_DOWN)) return { error: { code: -32000, message: 'daemon unavailable' } };
    const thread = threads.find((t) => t.id === msg.params.threadId);
    return thread ? { result: { thread } } : { error: { code: -32000, message: 'no such thread' } };
  }
  return { error: { code: -32000, message: `fake daemon: ${msg.method} not scripted` } };
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  if (!upgraded) {
    // A proxy that started but never answers the upgrade.
    if (process.env.FAKE_CODEX_NO_UPGRADE) return;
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
    if (msg.id === undefined) continue;
    const reply = frame(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...answer(msg) }));
    // FAKE_CODEX_LIST_DELAY ms before answering thread/list: a daemon slow to list helper threads.
    const delay = msg.method === 'thread/list' ? Number(process.env.FAKE_CODEX_LIST_DELAY ?? 0) : 0;
    if (delay) setTimeout(() => process.stdout.write(reply), delay);
    else process.stdout.write(reply);
  }
});
process.stdin.on('end', () => process.exit(0));
