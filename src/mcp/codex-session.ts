import type { CodexThread } from '../adapters/codex-client.ts';
import { type Board, type SessionRow, pidAlive } from '../core/index.ts';

export interface ThreadSource {
  listLoaded(): Promise<string[]>;
  readThread(threadId: string): Promise<CodexThread>;
}

/** Codex thread ids are UUIDv7: the first 48 bits are the creation time in unix ms. */
export function threadCreatedMs(id: string): number | null {
  const hex = id.replace(/-/g, '').slice(0, 12);
  return /^[0-9a-f]{12}$/i.test(hex) ? parseInt(hex, 16) : null;
}

export function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/**
 * Whether a thread provably belongs to another board MCP server (a live one).
 * A session recorded as ended does not count: a resumed thread looks exactly
 * like that, so it must stay in the ambiguity count (review R1). Codex unloads
 * a thread when its session ends, so an ended thread that is still loaded is
 * most likely being resumed.
 */
export function claimedElsewhere(board: Board, threadId: string, mcpPid: number): boolean {
  const s = board.session(threadId);
  return !!s && s.state !== 'offline' && s.mcp_pid !== null && s.mcp_pid !== mcpPid && pidAlive(s.mcp_pid);
}

/**
 * Finds the thread this Codex board MCP server belongs to, failing closed.
 * Codex starts one board MCP server per thread as the thread is created, but
 * runs SessionStart only at the first prompt. Nothing at startup names the
 * thread, so this adopts one only when exactly one loaded, top-level, unclaimed
 * thread in this directory was created within `windowMs` before our start.
 * Anything else (a resumed old thread, two new threads, a stale unclaimed one)
 * returns null and identity waits for hook or tool-call metadata (review #1).
 */
export async function discoverThread(
  src: ThreadSource,
  cwd: string,
  startedAt: number,
  isClaimed: (threadId: string) => boolean = () => false,
  windowMs = 2 * 60_000,
): Promise<CodexThread | null> {
  const candidates: CodexThread[] = [];
  let unclaimedInDir = 0;
  for (const id of await src.listLoaded()) {
    if (isClaimed(id)) continue;
    const thread = await src.readThread(id);
    if (thread.parentThreadId || !samePath(thread.cwd, cwd) || thread.status.type === 'notLoaded') continue;
    unclaimedInDir++;
    const created = threadCreatedMs(id);
    if (created !== null && created <= startedAt + 5000 && startedAt - created <= windowMs) candidates.push(thread);
  }
  return candidates.length === 1 && unclaimedInDir === 1 ? candidates[0] : null;
}

/**
 * Registers a Codex thread as a live board session served by this MCP process.
 * `harnessPid` is the Codex process (our parent), recorded as the hooks do.
 */
export function registerThread(board: Board, thread: CodexThread, mcpPid: number, harnessPid: number | null = null): SessionRow | null {
  const existing = board.session(thread.id);
  if (existing) {
    if (existing.mcp_pid !== mcpPid) board.linkMcp(thread.id, mcpPid);
    if (existing.state === 'offline') {
      board.restartSession(thread.id, harnessPid ?? existing.harness_pid);
      board.setSessionState(thread.id, 'idle');
    }
    if (thread.model) board.setSessionModel(thread.id, thread.model);
    return board.session(thread.id);
  }
  if (!thread.model) return null;
  return board.tx(() => {
    board.supersede(thread.id, 'codex', board.handleMap.handleFor(thread.model!), thread.cwd);
    return board.registerSession({
      sessionId: thread.id,
      harness: 'codex',
      model: thread.model,
      cwd: thread.cwd,
      harnessPid,
      mcpPid,
      state: thread.status.type === 'active' ? 'working' : 'idle',
    });
  });
}
