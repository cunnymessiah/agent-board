import { type Board, type CodexWindow, type StartedProc, codexWindowKey, codexWindows, pidAlive } from '../core/index.ts';
import { samePath } from '../mcp/codex-session.ts';

/**
 * Which Codex window (the TUI client process) a thread was opened in, so the
 * board can tell when it closes. Codex's daemon keeps a thread, and the
 * thread's board server, loaded for 30 minutes after its window exits, and its
 * protocol doesn't say whether a window is still attached; the window's own
 * process is the only sign. Hooks and board servers run under the daemon, not
 * the window, so the window is found by time: a fresh `codex` (or `codex
 * resume`) starts its window, then its thread and the thread's board server
 * within about a second. A thread begun with /new in an open window takes the
 * window of the thread it follows (same model, directory and daemon). When that
 * can't be told (two windows opened together, or two of one model open at once),
 * nothing is recorded and the session keeps the daemon's view of presence. Once
 * the recorded window has exited the session isn't live (Board.isLive).
 */

/** How long before its board server a thread's window may have started. */
const WINDOW_LEAD_MS = 15_000;
/** How far apart two readings of one process's start time may be. */
const SAME_START_MS = 2000;

/**
 * Records the window a thread was opened in: the one Codex window started in
 * the moments before this board server, if it found its thread as it started (a
 * fresh launch or a resume; not `joinedLater`, at a first prompt, when a window
 * opened meanwhile isn't its own). With no window started near this server, the
 * thread was begun with /new in an open window: the one of the thread it
 * follows, when that is one window (followedWindow). A recorded window still open is
 * kept: a replaced board server finds none near its own start (sonnet review),
 * but only while its pid is still that window, not a process that reused it
 * (sol's review, R2). Returns the recorded pid, or null.
 */
export function recordWindow(
  board: Board,
  threadId: string,
  serverStarted: number,
  windows: () => StartedProc[] = codexWindows,
  opts: { joinedLater?: boolean } = {},
): number | null {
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
  // No window started with this server: a thread begun with /new in a window
  // already open, which is the window of the thread it follows.
  const window = found.length === 0 ? followedWindow(board, threadId, list) : found.length === 1 && !opts.joinedLater ? found[0] : null;
  if (!window) {
    board.setMeta(codexWindowKey(threadId), null);
    return null;
  }
  board.setMeta(codexWindowKey(threadId), JSON.stringify({ pid: window.pid, started: window.started }));
  return window.pid;
}

/**
 * The window of the thread a /new one follows: the open recorded window of the
 * other threads of its model, directory and Codex daemon, when they are all in
 * one window. In two such windows (two of one model open at once) it can't be
 * told which the /new was typed in: none, as before.
 */
function followedWindow(board: Board, threadId: string, list: StartedProc[]): StartedProc | null {
  const me = board.session(threadId);
  if (!me?.model || !me.cwd) return null;
  const open = new Map<string, StartedProc>();
  for (const key of board.metaKeys('codex-window:')) {
    const id = key.slice('codex-window:'.length);
    if (id === threadId) continue;
    const s = board.session(id);
    if (!s || s.harness !== 'codex' || s.model !== me.model || !s.cwd || !samePath(s.cwd, me.cwd) || s.harness_pid !== me.harness_pid) continue;
    const w = board.codexWindow(id);
    const p = w && !w.gone && w.started !== null ? list.find((p) => isWindow(p, w)) : undefined;
    if (p) open.set(`${p.pid}@${p.started}`, p);
  }
  return open.size === 1 ? [...open.values()][0] : null;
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
