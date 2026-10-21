import { type Board, type CodexWindow, type SessionRow, type StartedProc, codexWindowKey, codexWindows, pidAlive } from '../core/index.ts';
import { samePath } from '../mcp/codex-session.ts';

/**
 * Which Codex window (the TUI client process) a thread was opened in, so the
 * board can tell when it closes. Codex's daemon keeps a thread, and the
 * thread's board server, loaded for 30 minutes after its window exits, and its
 * protocol doesn't say whether a window is still attached; the window's own
 * process is the only sign. Hooks and board servers run under the daemon, not
 * the window, so the window is found by time: a fresh `codex` (or `codex
 * resume`) starts its window, then its thread and the thread's board server
 * within about a second. A thread begun with /new in the only Codex window open
 * takes that window, when another thread of its directory and daemon has it
 * recorded. When that can't be told (two windows opened together, or open at
 * the /new), nothing is recorded and the session keeps the daemon's view of presence. Once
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
 * opened meanwhile isn't its own). Otherwise the thread was begun with /new in an
 * open window: the only one open as the server started (`windowsAtStart`; the
 * list now if not given), when that is certain (followedWindow). A recorded window still open is
 * kept: a replaced board server finds none near its own start (sonnet review),
 * but only while its pid is still that window, not a process that reused it
 * (sol's review, R2). Returns the recorded pid, or null.
 */
export function recordWindow(
  board: Board,
  threadId: string,
  serverStarted: number,
  windows: () => StartedProc[] = codexWindows,
  opts: { joinedLater?: boolean; windowsAtStart?: StartedProc[] | null } = {},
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
  // Otherwise a thread begun with /new in a window already open: the window of
  // the thread it follows, when that is certain. Also when that window itself was
  // launched just before (argon's review of 8adac31, R1).
  const atStart = opts.windowsAtStart === undefined ? list : opts.windowsAtStart;
  const window = found.length === 1 && !opts.joinedLater ? found[0] : followedWindow(board, threadId, atStart);
  if (!window) {
    board.setMeta(codexWindowKey(threadId), null);
    return null;
  }
  // A followed window closed already is recorded closed: by the check its pid
  // might be another process's (argon's verification of ef838d2, F1a).
  const gone = !list.some((p) => isWindow(p, { ...window, gone: false }));
  board.setMeta(codexWindowKey(threadId), JSON.stringify({ pid: window.pid, started: window.started, ...(gone ? { gone: true } : {}) }));
  return window.pid;
}

/**
 * The window a /new thread was begun in, when that is certain: the only Codex
 * window open as the thread's board server started (`atStart`, when /new began
 * it; null if unknown), recorded for another thread of this directory under this
 * same daemon. With two windows open it can't be told which the /new was typed
 * in, whatever their records or models say (a window resumed has none yet; a /new
 * may pick another model): none, as before (sol's review of 8fa1964, F1). What is
 * open by the time the thread is identified doesn't change that: a window opened
 * since isn't the origin, and the origin may have closed since (sol's verification
 * of a99713e), which is recorded too, so the thread goes offline with it
 * (argon's review of 8adac31, R2).
 */
function followedWindow(board: Board, threadId: string, atStart: StartedProc[] | null): StartedProc | null {
  const me = board.session(threadId);
  if (atStart?.length !== 1 || !me?.cwd) return null;
  const only = atStart[0];
  for (const key of board.metaKeys('codex-window:')) {
    const id = key.slice('codex-window:'.length);
    if (id === threadId) continue;
    const s = board.session(id);
    if (!s || s.harness !== 'codex' || !s.cwd || !samePath(s.cwd, me.cwd) || !sameDaemon(board, s, me)) continue;
    const w = board.codexWindow(id);
    if (w && w.started !== null && isWindow(only, w)) return only; // gone too: it closed since
  }
  return null;
}

/**
 * Whether two Codex sessions run under one daemon: the same pid, and the same
 * instance of it, not an exited daemon whose pid the current one reuses (sol's
 * review of 8fa1964, F2).
 */
function sameDaemon(board: Board, a: SessionRow, b: SessionRow): boolean {
  if (a.harness_pid === null || a.harness_pid !== b.harness_pid || !board.harnessAlive(a)) return false;
  const started = (proc: string | null | undefined) => (proc ? Number(proc.split('@')[1]) || null : null);
  const [x, y] = [started(a.harness_proc), started(b.harness_proc)];
  return x === null || y === null || Math.abs(x - y) <= SAME_START_MS;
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
