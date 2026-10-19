import { type Board, type StartedProc, codexWindows, pidAlive } from '../core/index.ts';

/**
 * Which Codex window (the TUI client process) a thread was opened in, so the
 * board can tell when it closes. Codex's daemon keeps a thread, and the
 * thread's board server, loaded for 30 minutes after its window exits, and its
 * protocol doesn't say whether a window is still attached; the window's own
 * process is the only sign. Hooks and board servers run under the daemon, not
 * the window, so the window is found by time: a fresh `codex` (or `codex
 * resume`) starts its window, then its thread and the thread's board server
 * within about a second. When that can't be told (a thread begun with /new in
 * an open window, or two windows opened together), nothing is recorded and the
 * session keeps the daemon's view of presence.
 */

const key = (threadId: string) => `codex-window:${threadId}`;

/** How long before its board server a thread's window may have started. */
const WINDOW_LEAD_MS = 15_000;

/**
 * Records the window a thread was opened in: the one Codex window started in
 * the moments before this board server. Returns its pid, or null when there is
 * none or more than one.
 */
export function recordWindow(board: Board, threadId: string, serverStarted: number, windows: () => StartedProc[] = codexWindows): number | null {
  let found: StartedProc[];
  try {
    found = windows().filter((w) => w.started <= serverStarted + 1000 && w.started >= serverStarted - WINDOW_LEAD_MS);
  } catch {
    return null;
  }
  if (found.length !== 1) {
    board.setMeta(key(threadId), null);
    return null;
  }
  board.setMeta(key(threadId), JSON.stringify({ pid: found[0].pid }));
  return found[0].pid;
}

/** The recorded window of a thread, if any. */
export function windowOf(board: Board, threadId: string): number | null {
  const v = board.getMeta(key(threadId));
  return v ? (JSON.parse(v) as { pid: number }).pid : null;
}

/** Whether the thread's recorded window has exited. */
export function windowClosed(board: Board, threadId: string): boolean {
  const pid = windowOf(board, threadId);
  return pid !== null && !pidAlive(pid);
}

/** Drops the record: the thread is back in a window this can't identify (a resume, say). */
export function forgetWindow(board: Board, threadId: string): void {
  board.setMeta(key(threadId), null);
}
