import type { CodexThread } from '../adapters/codex-client.ts';
import type { Board, SessionRow } from '../core/index.ts';

export interface ThreadSource {
  listLoaded(): Promise<string[]>;
  readThread(threadId: string): Promise<CodexThread>;
}

/** Codex thread ids are UUIDv7: the first 48 bits are the creation time in unix ms. */
export function threadCreatedMs(id: string): number | null {
  const hex = id.replace(/-/g, '').slice(0, 12);
  return /^[0-9a-f]{12}$/i.test(hex) ? parseInt(hex, 16) : null;
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

/**
 * Finds the thread this Codex board MCP server belongs to. Codex starts one
 * board MCP server per thread, as the thread is created, but runs SessionStart
 * only at the first prompt; so at startup the server looks for the loaded,
 * top-level thread in its directory created closest to its own start. Returns
 * null when none is within `windowMs`, or when two are too close to tell apart.
 */
export async function discoverThread(src: ThreadSource, cwd: string, startedAt: number, windowMs = 60_000): Promise<CodexThread | null> {
  const candidates: { thread: CodexThread; gap: number }[] = [];
  for (const id of await src.listLoaded()) {
    const created = threadCreatedMs(id);
    if (created === null || Math.abs(created - startedAt) > windowMs) continue;
    const thread = await src.readThread(id);
    if (thread.parentThreadId || !samePath(thread.cwd, cwd) || thread.status.type === 'notLoaded') continue;
    candidates.push({ thread, gap: Math.abs(created - startedAt) });
  }
  candidates.sort((a, b) => a.gap - b.gap);
  if (!candidates.length) return null;
  if (candidates.length > 1 && candidates[1].gap - candidates[0].gap < 2000) return null;
  return candidates[0].thread;
}

/** Registers a Codex thread as a live board session served by this MCP process. */
export function registerThread(board: Board, thread: CodexThread, mcpPid: number): SessionRow | null {
  const existing = board.session(thread.id);
  if (existing) {
    if (existing.mcp_pid !== mcpPid) board.linkMcp(thread.id, mcpPid);
    if (existing.state === 'offline') board.setSessionState(thread.id, 'idle');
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
      mcpPid,
      state: thread.status.type === 'active' ? 'working' : 'idle',
    });
  });
}
