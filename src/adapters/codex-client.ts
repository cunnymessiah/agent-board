import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

/** Characters that cmd.exe or sh would treat as operators, expansions or line breaks. */
const UNSAFE_COMMAND = /[&|<>^%!;`$\r\n]/;

/**
 * The environment to run `codex` through a shell in: cmd.exe looks for a bare
 * command in the current directory before PATH, so a codex.bat in the repo would
 * run instead of Codex (opus review); this turns that off. For every launch of
 * it, doctor's too (astra's project review, F1).
 */
export function codexEnv(): NodeJS.ProcessEnv {
  return { ...process.env, NoDefaultCurrentDirectoryInExePath: '1' };
}

/**
 * Throws unless `command` is safe to hand to a shell as the codex command: a
 * path, optionally quoted, with arguments, but no shell operators (kimi review #1).
 */
export function assertSafeCodexCommand(command: string): void {
  if (UNSAFE_COMMAND.test(command)) {
    throw new Error('BOARD_CODEX_BIN may name only the codex command (a path, optionally quoted, with arguments); it contains shell control characters.');
  }
}

/**
 * A JSON-RPC client for the shared Codex app-server daemon. It runs
 * `codex app-server proxy` as a child process, which pipes stdio to the daemon's
 * control socket (Node can't open AF_UNIX sockets on Windows). The socket speaks
 * WebSocket, so this carries a minimal client-side WebSocket codec over the
 * proxy's stdio. See docs/codex-delivery.md.
 */
export class CodexClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buf = Buffer.alloc(0);
  private upgraded = false;
  private fragments: Buffer[] = [];
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  closed = false;
  private readonly codexBin: string;
  private readonly upgradeTimeoutMs: number;

  constructor(codexBin = process.env.BOARD_CODEX_BIN || 'codex', opts: { upgradeTimeoutMs?: number } = {}) {
    super();
    this.codexBin = codexBin;
    this.upgradeTimeoutMs = opts.upgradeTimeoutMs ?? 20_000;
  }

  async connect(clientName = 'agent-board', version = '0.1.0'): Promise<unknown> {
    // `codex` is an npm .cmd shim on Windows, so it needs a shell there, and
    // BOARD_CODEX_BIN may be a quoted command with arguments (tests use that).
    // It must not smuggle in shell operators (kimi review #1).
    assertSafeCodexCommand(this.codexBin);
    const env = codexEnv();
    // Elsewhere the shell execs the command, so this process is the proxy: dash
    // (Ubuntu's sh) runs a command as its child otherwise, and killing the shell
    // left the proxy running (found by CI on Ubuntu).
    const exec = process.platform === 'win32' ? '' : 'exec ';
    this.proc = spawn(`${exec}${this.codexBin} app-server proxy`, { shell: true, windowsHide: true, env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc.stderr.on('data', (d) => this.emit('stderr', String(d)));
    this.proc.on('exit', () => this.fail(new Error('codex app-server proxy exited')));
    this.proc.on('error', (e) => this.fail(e));
    // A write after the proxy died (EPIPE) fails the connection rather than crash the process (opus's final review, F12).
    this.proc.stdin.on('error', (e) => this.fail(e));
    const upgraded = new Promise<void>((resolve, reject) => {
      this.once('upgraded', resolve);
      this.once('closed', reject);
    });
    this.proc.stdout.on('data', (chunk: Buffer) => this.onData(chunk));
    this.proc.stdin.write(
      'GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${randomBytes(16).toString('base64')}\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    // A proxy that starts but never answers the upgrade would hang the waker or a
    // board tool call; give up as a request does (deepseek's project review).
    let upgradeTimer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      upgradeTimer = setTimeout(
        () => reject(new Error(`codex app-server proxy did not upgrade the connection in ${this.upgradeTimeoutMs / 1000} s`)),
        this.upgradeTimeoutMs,
      );
    });
    try {
      await Promise.race([upgraded, timedOut]);
    } catch (e) {
      this.close();
      throw e;
    } finally {
      clearTimeout(upgradeTimer);
    }
    const init = await this.request('initialize', {
      clientInfo: { name: clientName, title: 'Agent Board', version },
      capabilities: { experimentalApi: true },
    });
    this.notify('initialized');
    return init;
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 20_000): Promise<T> {
    if (this.closed || !this.proc) return Promise.reject(new Error('codex client is closed'));
    const id = this.nextId++;
    this.send({ jsonrpc: '2.0', id, method, params });
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`codex ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
  }

  notify(method: string, params?: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  /**
   * Stops the proxy process, even after a failed connect (which already marked
   * the client closed). The proxy runs under a shell, so on Windows the whole
   * process tree is killed; killing just the shell would orphan codex.exe.
   */
  close(): void {
    const proc = this.proc;
    this.proc = null;
    if (proc && proc.exitCode === null && proc.pid) {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } else {
        proc.kill();
      }
    }
    if (!this.closed) this.fail(new Error('codex client closed'));
  }

  private fail(e: Error): void {
    this.closed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(e);
      this.pending.delete(id);
    }
    this.emit('closed', e);
  }

  private send(obj: unknown): void {
    if (this.closed) return;
    this.proc?.stdin.write(encodeFrame(0x1, Buffer.from(JSON.stringify(obj))));
  }

  private onData(chunk: Buffer): void {
    this.buf = Buffer.concat([this.buf, chunk]);
    if (!this.upgraded) {
      const end = this.buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = this.buf.subarray(0, end).toString();
      this.buf = this.buf.subarray(end + 4);
      if (!head.startsWith('HTTP/1.1 101')) {
        this.fail(new Error(`codex app-server refused the connection: ${head.split('\r\n')[0]}`));
        return;
      }
      this.upgraded = true;
      this.emit('upgraded');
    }
    for (;;) {
      if (this.buf.length < 2) return;
      const fin = (this.buf[0] & 0x80) !== 0;
      const opcode = this.buf[0] & 0x0f;
      let len = this.buf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (this.buf.length < 4) return;
        len = this.buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (this.buf.length < 10) return;
        len = Number(this.buf.readBigUInt64BE(2));
        off = 10;
      }
      if (this.buf.length < off + len) return;
      const payload = Buffer.from(this.buf.subarray(off, off + len));
      this.buf = this.buf.subarray(off + len);
      if (opcode === 0x9 && !this.closed) this.proc?.stdin.write(encodeFrame(0xa, payload));
      else if (opcode === 0x8) this.fail(new Error('codex app-server closed the connection'));
      else if (opcode === 0x1 || opcode === 0x0) {
        this.fragments.push(payload);
        if (fin) {
          const text = Buffer.concat(this.fragments).toString('utf8');
          this.fragments = [];
          this.onMessage(text);
        }
      }
    }
  }

  private onMessage(text: string): void {
    let msg: any;
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(msg.error.message ?? 'codex error'), { data: msg.error }));
      else p.resolve(msg.result);
    } else if (msg.method) {
      this.emit('notification', msg.method, msg.params);
    }
  }
}

export function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const mask = randomBytes(4);
  const len = payload.length;
  let header: Buffer;
  if (len < 126) header = Buffer.from([0x80 | opcode, 0x80 | len]);
  else if (len < 65536) header = Buffer.from([0x80 | opcode, 0x80 | 126, len >> 8, len & 0xff]);
  else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  const body = Buffer.alloc(len);
  for (let i = 0; i < len; i++) body[i] = payload[i] ^ mask[i % 4];
  return Buffer.concat([header, mask, body]);
}

export interface CodexThread {
  id: string;
  model: string | null;
  cwd: string;
  status: { type: 'notLoaded' | 'idle' | 'active' | 'systemError'; activeFlags?: string[] };
  parentThreadId: string | null;
  /** The thread's rollout file (JSON lines), where Codex records everything that happens in it. */
  path?: string | null;
  /** Kept in memory only, with no rollout: Codex's own helper threads (seen with `threadSource: 'system'`). */
  ephemeral?: boolean;
  /** Who started it: `user` for a conversation, `system` for Codex's own helper threads, `guardian_review` for its approval reviewer. */
  threadSource?: string | null;
  /** The session's name, which `codex resume <name>` takes (0.171). */
  name?: string | null;
  /** How it was started: `{ subAgent: { other: 'guardian' } }` for the approval reviewer, say. */
  source?: unknown;
}

export interface CodexTurn {
  id: string;
  status: 'completed' | 'interrupted' | 'failed' | 'inProgress';
  error: { message?: string } | null;
}
