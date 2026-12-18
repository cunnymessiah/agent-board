import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  AGY_STALE_MS, Board, BoardError, type SessionRow, agyLock, pidAlive, renderWakePrompt, resolveRoom, samePath,
} from '../core/index.ts';
import { APP_LOCK, appKey, cliPresence, sessionId, starting, validConversation } from './session.ts';
import { pendingBanNotices, takeBanNotice } from '../core/moderation.ts';

export interface AgentApi {
  matches(conversation: string, workspace: string): Promise<boolean>;
  send(conversation: string, text: string): Promise<void>;
}

/** The shell tool supplies the executable. The app also puts its agentapi
 * wrapper on the sidecar PATH. Never pass a notification through a shell. */
function command(env: NodeJS.ProcessEnv): [string, string[]] {
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE;
  if (exe && isAbsolute(exe)) {
    if (/^agentapi(\.exe)?$/i.test(basename(exe))) return [exe, []];
    if (/^(agy|language_server[\w-]*)(\.exe)?$/i.test(basename(exe))) return [exe, ['agentapi']];
  }
  if (process.platform !== 'win32') return ['agentapi', []];
  // A .bat requires cmd /c, which would reinterpret the message. Read just
  // the absolute binary in the official two-line launcher and exec it directly.
  const data = env.ANTIGRAVITY_APP_DATA_DIR;
  const dir = data && isAbsolute(data) ? data : join(homedir(), '.gemini', 'antigravity');
  const shim = readFileSync(join(dir, 'bin', 'agentapi.bat'), 'utf8');
  const path = /^"([^"\r\n]+[\\/](?:language_server[\w-]*|agy)\.exe)" agentapi %\*\s*$/im.exec(shim)?.[1];
  if (!path || !isAbsolute(path)) throw new BoardError('Cannot locate the Antigravity agentapi executable.');
  return [path, ['agentapi']];
}

export function agentApi(env: NodeJS.ProcessEnv): AgentApi {
  if (!env.ANTIGRAVITY_LS_ADDRESS) throw new BoardError('Start the listener in an Antigravity run_command task or enable the app sidecar.');
  const [exe, prefix] = command(env);
  async function call(action: string, id: string, ...args: string[]) {
    if (!validConversation(id)) throw new BoardError('Invalid Antigravity conversation.');
    // The runtime connection remains in the inherited environment. Do not log
    // child errors, command lines, or metadata (including conversation titles).
    try {
      const result = await promisify(execFile)(exe, [...prefix, action, id, ...args], {
        encoding: 'utf8', env, windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024,
      });
      return JSON.parse(result.stdout).response;
    } catch {
      throw new BoardError(`Antigravity agentapi ${action} failed.`);
    }
  }
  return {
    async matches(id, workspace) {
      const meta = (await call('get-conversation-metadata', id))?.conversationMetadata?.metadata;
      if (!meta || meta.parentConversationId || meta.subagentSpec || (meta.rootConversationId && meta.rootConversationId !== id)) return false;
      const uris = meta.workspaceUris ?? meta.workspaces?.map((w: { workspaceFolderAbsoluteUri: string }) => w.workspaceFolderAbsoluteUri);
      return Array.isArray(uris) && uris.some((uri) => {
        try { return typeof uri === 'string' && samePath(fileURLToPath(uri), workspace); }
        catch { return false; }
      });
    },
    async send(id, text) {
      const response = await call('send-message', id, text);
      if (response?.sendMessage?.recipientId !== id) throw new BoardError('Antigravity did not confirm the recipient.');
    },
  };
}

/** The conversation is not this board's (any more): let go at once, unlike a failed call. */
class LeftBoard extends BoardError {}

const MINE = String(process.pid);
const HEARTBEAT_MS = 5000;

function acquire(b: Board, key: string) {
  return b.tx(() => {
    if (b.lockedByOther(key, MINE, AGY_STALE_MS)) return false;
    b.takeLock(key, MINE);
    return true;
  });
}

/** A shell task owns exactly its conversation. A desktop sidecar can own
 * several app conversations, after checking each against its own runtime. */
export class AgyDelivery {
  private readonly board: Board;
  private readonly api: AgentApi;
  private readonly conversation: string | null;
  private readonly left: (() => boolean) | null;
  private readonly active = new Map<string, number>();
  private readonly retries = new Map<string, { at: number; attempts: number }>();

  constructor(board: Board, api: AgentApi, conversation: string | null, left: (() => boolean) | null = null) {
    this.board = board;
    this.api = api;
    this.conversation = conversation;
    this.left = left;
  }

  private eligible(row: SessionRow | null): row is SessionRow & { cwd: string } {
    if (!row || row.harness !== 'antigravity' || !row.cwd || !row.session_id.startsWith('agy:')) return false;
    if (this.conversation && row.session_id !== sessionId(this.conversation)) return false;
    return this.board.isLive(row) && (this.conversation !== null || !!this.board.getMeta(appKey(row.session_id)));
  }

  private drop(id: string) {
    const b = this.board;
    if (this.active.delete(id)) b.releaseLock(agyLock(id), MINE);
  }

  private async visit(row: SessionRow & { cwd: string }) {
    const b = this.board;
    const id = row.session_id;
    const conversation = id.slice('agy:'.length);
    const key = agyLock(id);
    const backingOff = (this.retries.get(id)?.at ?? 0) > b.now();
    const beat = this.active.get(id);
    if (beat === undefined) {
      if (backingOff || b.lockedByOther(key, MINE, AGY_STALE_MS)) return;
      if (!await this.api.matches(conversation, row.cwd)) throw new LeftBoard('Conversation or workspace mismatch.');
      if (!acquire(b, key)) return;
      this.active.set(id, Date.now());
      this.retries.delete(id);
    } else if (Date.now() - beat >= HEARTBEAT_MS) {
      if (!b.beatLock(key, MINE)) return this.drop(id);
      this.active.set(id, Date.now());
    }
    // A held lock keeps beating while a retry waits: an Antigravity row with no
    // linked process is live only while its listener reports in.
    if (backingOff || !b.claimableCount(row.handle) || starting(b, id)) return;
    // Check scope again before every wake. A conversation can change projects,
    // a worktree can move, and a stored row alone is never authority to send.
    if (!samePath(resolveRoom(row.cwd, {}, { create: 'never' }).dir, b.room.dir) ||
        !await this.api.matches(conversation, row.cwd)) throw new LeftBoard('Conversation left the board.');
    if (this.left?.()) return;
    const items = b.tx(() => {
      const current = b.session(id);
      if (!this.eligible(current) || current.handle !== row.handle || current.cwd !== row.cwd || b.getMeta(key) !== MINE) return [];
      return b.claimWakes(row.handle, 'antigravity');
    });
    if (!items.length) return;
    try {
      await this.api.send(conversation, renderWakePrompt(row.handle, items));
    } catch (err) {
      b.releaseWakes(row.handle, items);
      throw err;
    }
  }

  /** One pass at a time. Each conversation has its own failure and retry path. */
  async tick(): Promise<boolean> {
    const b = this.board;
    // The removed row no longer owns an inbox. Only its already-attached
    // listener can send this final, private notice before dropping the lock.
    for (const { session_id: id, cwd } of pendingBanNotices(b, 'antigravity')) {
      if (!this.active.has(id) || !cwd || b.getMeta(agyLock(id)) !== MINE || this.left?.()) continue;
      const chat = id.slice('agy:'.length);
      try {
        if (!(await this.api.matches(chat, cwd))) continue;
        const notice = takeBanNotice(b, id);
        if (notice) await this.api.send(chat, notice);
      } catch { /* A closed chat still sees the ban if it tries to join. */ }
    }
    const rows = this.conversation ? [b.session(sessionId(this.conversation))] : b.sessions();
    // Exiting a daemon task itself wakes the old chat, even following /new.
    // Park the existing task until another hook reopens that conversation
    // or the CLI exits. An offline session cannot claim deliveries.
    const own = this.conversation && rows[0];
    if (own && this.active.has(own.session_id) && (own.state === 'offline' || this.left?.())) {
      const key = agyLock(own.session_id);
      if (own.state === 'offline' && Date.now() - this.active.get(own.session_id)! < HEARTBEAT_MS) return true;
      return b.tx(() => {
        if (b.getMeta(key) !== MINE) return false;
        if (own.state !== 'offline') b.setSessionState(own.session_id, 'offline');
        this.active.set(own.session_id, Date.now());
        return b.beatLock(key, MINE);
      });
    }
    const live = rows.filter((row) => this.eligible(row));
    const ids = new Set(live.map((s) => s.session_id));
    for (const id of this.active.keys()) if (!ids.has(id)) this.drop(id);
    for (const id of this.retries.keys()) if (!ids.has(id)) this.retries.delete(id);
    await Promise.all(live.map(async (row) => {
      try {
        await this.visit(row);
        // A visit that got through to the runtime resets the failure count.
        if (this.active.has(row.session_id) && (this.retries.get(row.session_id)?.at ?? 0) <= b.now()) this.retries.delete(row.session_id);
      } catch (err) {
        const attempts = (this.retries.get(row.session_id)?.attempts ?? 0) + 1;
        // One failed call keeps the lock, so the conversation stays live and is
        // retried. Releasing it at once took an unlinked chat off the board for good
        // after a single timeout. Repeated failures let it go, as does a chat
        // that is no longer this board's.
        if (attempts >= 3 || err instanceof LeftBoard) this.drop(row.session_id);
        // A temporary agentapi failure must not leave an unattended CLI asleep.
        // Stop retrying a shell connection once its runtime has gone away.
        if (this.conversation && attempts >= 3) {
          this.retries.delete(row.session_id);
          return;
        }
        this.retries.set(row.session_id, { at: b.now() + Math.min(60_000, 5000 * attempts), attempts });
      }
    }));
    return !this.conversation || this.active.has(sessionId(this.conversation)) || this.retries.has(sessionId(this.conversation));
  }

  close() {
    for (const id of this.active.keys()) this.drop(id);
  }
}

export async function runAgyListener(sidecarRoot?: string): Promise<void> {
  const env = process.env;
  if (env.BOARD_NO_WAKER) return;
  const id = sidecarRoot ? null : env.ANTIGRAVITY_CONVERSATION_ID;
  if (!sidecarRoot && (!validConversation(id) || (env.ANTIGRAVITY_ROOT_CONVERSATION_ID && env.ANTIGRAVITY_ROOT_CONVERSATION_ID !== id))) {
    throw new BoardError('Only a main Antigravity conversation can listen for mentions.');
  }
  const api = agentApi(env);
  const b = Board.open(resolveRoom(sidecarRoot ?? process.cwd(), {}, { create: 'never' }));
  const left = id && cliPresence(id) ? () => cliPresence(id) === false : null;
  const delivery = new AgyDelivery(b, api, id ?? null, left);
  const parent = process.ppid;
  let stopped = false;
  const stop = () => { stopped = true; };
  try {
    // Another sidecar serving the board is not a failure: exiting nonzero made the
    // app's on-failure policy restart this one in a loop.
    if (sidecarRoot && !acquire(b, APP_LOCK)) {
      process.stderr.write('Another Antigravity sidecar serves this board.\n');
      return;
    }
    b.registerProcess(sidecarRoot ? 'agy-sidecar' : 'agy-listener');
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, stop);
    let beat = Date.now();
    while (!stopped && pidAlive(parent)) {
      if (sidecarRoot && Date.now() - beat >= HEARTBEAT_MS) {
        if (!b.beatLock(APP_LOCK, MINE)) break;
        beat = Date.now();
      }
      if (!await delivery.tick()) break;
      await sleep(1000);
    }
  } finally {
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.off(sig, stop);
    delivery.close();
    if (sidecarRoot) b.releaseLock(APP_LOCK, MINE);
    b.unregisterProcess();
    b.close();
  }
}
