import { type Board, type CodexWindow, type StartedProc, codexWindowKey, codexWindows, pidAlive } from '../core/index.ts';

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
 * session keeps the daemon's view of presence. Once the recorded window has
 * exited the session isn't live (Board.isLive).
 */

/** How long before its board server a thread's window may have started. */
const WINDOW_LEAD_MS = 15_000;
/** How far apart two readings of one process's start time may be. */
const SAME_START_MS = 2000;

/**
 * Records the window a thread was opened in: the one Codex window started in
 * the moments before this board server. Only for a server that found its thread
 * as it started (a fresh launch or a resume). A recorded window still open is
 * kept: a replaced board server finds none near its own start (sonnet review),
 * but only while its pid is still that window, not a process that reused it
 * (sol's review, R2). Returns the recorded pid, or null.
 */
export function recordWindow(board: Board, threadId: string, serverStarted: number, windows: () => StartedProc[] = codexWindows): number | null {
  const known = board.codexWindow(threadId);
  const open = known && !board.codexWindowClosed(threadId) ? known : null;
  let list: StartedProc[];
  try {
    list = windows();
  } catch {
    return open?.pid ?? null; // can't tell: keep it
  }
  if (open && list.some((p) => isWindow(p, open))) return open.pid;
  const found = list.filter((w) => w.started <= serverStarted + 1000 && w.started >= serverStarted - WINDOW_LEAD_MS);
  if (found.length !== 1) {
    board.setMeta(codexWindowKey(threadId), null);
    return null;
  }
  board.setMeta(codexWindowKey(threadId), JSON.stringify({ pid: found[0].pid, started: found[0].started }));
  return found[0].pid;
}

/**
 * Checks that a recorded window's pid is still that window: Windows reuses pids,
 * so a live pid alone doesn't say the window is open (sonnet review). One whose
 * pid now belongs to another process is marked gone. Returns whether it is gone.
 */
export function checkWindow(board: Board, threadId: string, windows: () => StartedProc[] = codexWindows): boolean {
  const w = board.codexWindow(threadId);
  if (!w) return false;
  if (w.gone) return true;
  // Recorded, so a process later given the pid doesn't reopen it (argon's review of 51cd8fc, R2).
  if (!pidAlive(w.pid)) return gone(board, threadId, w);
  if (w.started === null) return false;
  let list: StartedProc[];
  try {
    list = windows();
  } catch {
    return false; // can't tell: keep it
  }
  if (list.some((p) => isWindow(p, w))) return false;
  return gone(board, threadId, w);
}

/**
 * Records window `w` gone, if it is still the thread's recorded window. If
 * another connection recorded a new one (or forgot it) meanwhile, the answer is
 * the record as it is now, not the stale reading: a supervisor told "gone" would
 * take a valid replacement session offline (sol's verification of ee4e145, W2b).
 */
function gone(board: Board, threadId: string, w: CodexWindow): boolean {
  return board.markWindowGone(threadId, w) || board.codexWindowClosed(threadId);
}

/** Whether a process is the recorded window: same pid and, when recorded, the same start. */
function isWindow(p: StartedProc, w: CodexWindow): boolean {
  return p.pid === w.pid && (w.started === null || Math.abs(p.started - w.started) <= SAME_START_MS);
}

/** The recorded window of a thread, if any. */
export function windowOf(board: Board, threadId: string): number | null {
  return board.codexWindow(threadId)?.pid ?? null;
}

/** Whether the thread's recorded window has exited. */
export function windowClosed(board: Board, threadId: string): boolean {
  return board.codexWindowClosed(threadId);
}

/** Drops the record: the thread is back in a window this can't identify (a resume, say). */
export function forgetWindow(board: Board, threadId: string): void {
  board.setMeta(codexWindowKey(threadId), null);
}
