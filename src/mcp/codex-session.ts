import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { CodexThread } from '../adapters/codex-client.ts';
import { type Board, type SessionRow, type StartedProc, samePath, splitCommandLine } from '../core/index.ts';

export interface ThreadSource {
  listLoaded(): Promise<string[]>;
  readThread(threadId: string): Promise<CodexThread>;
  /** The newest of Codex's own helper subagent threads (guardians among them), loaded or not. */
  listHelpers?(): Promise<CodexThread[]>;
}

/** Codex's approval reviewer: a subagent thread it starts for a conversation as it opens or resumes. */
export function isGuardian(t: CodexThread): boolean {
  return t.threadSource === 'guardian_review' || (t.source as { subAgent?: { other?: string } } | null | undefined)?.subAgent?.other === 'guardian';
}

/**
 * When a thread was last resumed, from its rollout file: resuming writes a
 * `thread_settings_applied` event straight away, with no turn (verified live:
 * same second as the new board MCP server). A turn writes one too, but then
 * goes on to record the turn, so the event is the file's last record only
 * after a resume, until the next turn. Null otherwise or if unreadable.
 */
export function rolloutResumedAt(path: string | null | undefined): number | null {
  if (!path) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, 65_536);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    const last = buf.toString('utf8').trimEnd().split('\n').at(-1);
    const rec = last ? (JSON.parse(last) as { timestamp?: string; type?: string; payload?: { type?: string } }) : null;
    if (rec?.type !== 'event_msg' || rec.payload?.type !== 'thread_settings_applied' || !rec.timestamp) return null;
    const t = Date.parse(rec.timestamp);
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/**
 * Who reviews the thread's approvals, from the latest turn's settings in its
 * rollout (`turn_context`'s `approvals_reviewer`): `auto_review` (Codex's
 * guardian), `user`, or null if not found in the file's last `maxBytes`. Read
 * backwards a megabyte at a time: a turn can write megabytes after its
 * settings (deepseek's reviews of a26e99e and bf0318d measured up to 74.5 MB,
 * in a 475 MB rollout). Found, it stops: the cap only bounds a file with none.
 */
export function rolloutApprovalsReviewer(path: string | null | undefined, maxBytes = 128 << 20): string | null {
  if (!path) return null;
  let fd: number | null = null;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const stop = Math.max(0, size - maxBytes);
    let end = size;
    let carry = Buffer.alloc(0); // the start of a line cut by the chunk before
    while (end > stop) {
      const start = Math.max(stop, end - (1 << 20));
      const chunk = Buffer.alloc(end - start);
      readSync(fd, chunk, 0, chunk.length, start);
      let buf = Buffer.concat([chunk, carry]);
      // Unless at the window's start, the first line may be cut: keep it for the next chunk.
      if (start > stop) {
        const nl = buf.indexOf(0x0a);
        if (nl < 0) {
          carry = buf;
          end = start;
          continue;
        }
        carry = buf.subarray(0, nl);
        buf = buf.subarray(nl + 1);
      }
      const lines = buf.toString('utf8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].includes('"turn_context"')) continue;
        try {
          const rec = JSON.parse(lines[i]) as { type?: string; payload?: { approvals_reviewer?: unknown } };
          if (rec.type === 'turn_context') return typeof rec.payload?.approvals_reviewer === 'string' ? rec.payload.approvals_reviewer : null;
        } catch {
          // A line cut at the window's start, or one still being written: keep looking.
        }
      }
      end = start;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Codex thread ids are UUIDv7: the first 48 bits are the creation time in unix ms. */
export function threadCreatedMs(id: string): number | null {
  const hex = id.replace(/-/g, '').slice(0, 12);
  return /^[0-9a-f]{12}$/i.test(hex) ? parseInt(hex, 16) : null;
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
  return !!s && s.state !== 'offline' && s.mcp_pid !== null && s.mcp_pid !== mcpPid && board.mcpAlive(s);
}

/**
 * Finds the thread this Codex board MCP server belongs to, failing closed.
 * Codex starts one board MCP server per session window, but runs SessionStart
 * only at the first prompt. Nothing at startup names the thread, so this adopts
 * one only when exactly one loaded, top-level, unclaimed thread is in this
 * directory and it either was created within `windowMs` before our start (a
 * fresh launch) or was resumed within `resumeWindowMs` of it (its rollout ends
 * in the resume record, see rolloutResumedAt; from Codex 0.166, its guardian
 * thread was made then, see discover). Anything else (two candidates, a
 * thread left loaded after /new, a stale unclaimed one) returns null and
 * identity waits for hook or tool-call metadata (review #1).
 */
export async function discoverThread(
  src: ThreadSource,
  cwd: string,
  startedAt: number,
  isClaimed: (threadId: string) => boolean = () => false,
  windowMs = 2 * 60_000,
  resumedAt: (thread: CodexThread) => number | { at: number; opened: number } | null = (t) => rolloutResumedAt(t.path),
  resumeWindowMs = 15_000,
  windowClosed: (threadId: string) => boolean = () => false,
): Promise<CodexThread | null> {
  return (await discover(src, cwd, startedAt, isClaimed, windowMs, resumedAt, resumeWindowMs, windowClosed)).thread;
}

/** How long before our start Codex creates a subagent's thread, at most; it starts the board server after. */
const SUBAGENT_START_MS = 15_000;

/**
 * discoverThread, also saying whether this server is a subagent's: Codex starts
 * a board server for each subagent thread too, just after creating it. When
 * the newest thread that turned up around our start is a subagent's, newer
 * than any we would adopt, the server is that subagent's: it adopts nothing,
 * not even the parent (found new itself when the subagent came in its first
 * turn), and isn't a window waiting for its first prompt (seen live: "Codex
 * open, waiting for first prompt" while sol ran a subagent).
 */
export async function discover(
  src: ThreadSource,
  cwd: string,
  startedAt: number,
  isClaimed: (threadId: string) => boolean = () => false,
  windowMs = 2 * 60_000,
  resumedAt: (thread: CodexThread) => number | { at: number; opened: number } | null = (t) => rolloutResumedAt(t.path),
  resumeWindowMs = 15_000,
  windowClosed: (threadId: string) => boolean = () => false,
  notes?: DiscoverNotes,
  restoredParent?: (threadId: string) => boolean,
): Promise<{ thread: CodexThread | null; subagent: boolean }> {
  if (notes) notes.resumed = false;
  const candidates: { thread: CodexThread; at: number; resumed: boolean }[] = [];
  let unclaimedInDir = 0;
  let newestChild = -Infinity;
  let restoredChild = false;
  // Codex 0.166 no longer writes the resume record, but resuming a thread starts
  // a guardian thread for it, a moment before this server: the one nearest our
  // start says when its parent was resumed (found live, Nov 1). Listed once, and
  // only if a thread needs it.
  let guardians: Map<string, number[]> | null = null;
  const guardianAt = async (id: string): Promise<number | null> => {
    if (!guardians) {
      guardians = new Map();
      let helpers: CodexThread[] = [];
      try {
        helpers = (await src.listHelpers?.()) ?? [];
      } catch {
        // An older daemon, or none to list: the rollout record is all there is.
      }
      for (const g of helpers) {
        const at = threadCreatedMs(g.id);
        if (g.parentThreadId && at !== null && isGuardian(g)) guardians.set(g.parentThreadId, [...(guardians.get(g.parentThreadId) ?? []), at]);
      }
    }
    const times = guardians.get(id) ?? [];
    return times.length ? times.reduce((a, b) => (Math.abs(b - startedAt) < Math.abs(a - startedAt) ? b : a)) : null;
  };
  for (const id of await src.listLoaded()) {
    if (isClaimed(id)) continue;
    const thread = await src.readThread(id);
    if (!samePath(thread.cwd, cwd) || thread.status.type === 'notLoaded') continue;
    // Codex's own helper thread (ephemeral, `threadSource: 'system'`), no window's
    // conversation: the TUI made one in this directory while the user was away,
    // which kept a resume from being found (the user, live, Oct 22).
    if (thread.ephemeral || thread.threadSource === 'system') continue;
    const created = threadCreatedMs(id);
    // A guardian gets no board server: it says nothing about whose server this is.
    if (thread.parentThreadId && isGuardian(thread)) continue;
    if (thread.parentThreadId) {
      // Only one made before we started can be ours: a later child is another
      // server's (sol's verification of b90b06b, V1).
      if (created !== null && created <= startedAt && startedAt - created <= SUBAGENT_START_MS) newestChild = Math.max(newestChild, created);
      else if (created !== null && created < startedAt && restoredParent?.(thread.parentThreadId)) restoredChild = true;
      continue;
    }
    // One whose window closed is still loaded for a while, but it isn't another
    // window here unless it is the one just resumed (found live, Oct 19); new or
    // not, its own window is gone (argon's review, R2).
    const closed = windowClosed(id);
    const fresh = !closed && created !== null && created <= startedAt + 5000 && startedAt - created <= windowMs;
    // The rollout's record unless it's out of the window: one left by an earlier
    // resume mustn't hide this one's guardian (sol's review of 42481c9, R1).
    const near = (t: number | null) => t !== null && Math.abs(t - startedAt) <= resumeWindowMs;
    // A signal may say when it happened apart from the time that counts it as near:
    // a picker window opened a minute ago is counted near, but a subagent made since
    // is still newer (astra's verification of 6e14aa2, 1).
    const said = fresh ? null : resumedAt(thread);
    const rollout = said !== null && typeof said === 'object' ? said.at : said;
    const resumed = fresh || near(rollout) ? rollout : ((await guardianAt(id)) ?? rollout);
    const recent = fresh || near(resumed);
    if (!recent) notes?.unrecognised.push(id);
    if (!recent && closed) continue;
    unclaimedInDir++;
    const happened = said !== null && typeof said === 'object' && resumed === said.at ? said.opened : resumed;
    if (recent) candidates.push({ thread, at: fresh ? created! : happened!, resumed: !fresh });
  }
  // A resumed child keeps its old creation time. This is a display hint
  // only, never evidence for adopting or rejecting a top-level thread.
  if (restoredChild && !unclaimedInDir) return { thread: null, subagent: true };
  if (candidates.every((c) => c.at < newestChild)) return { thread: null, subagent: newestChild > -Infinity };
  const found = candidates.length === 1 && unclaimedInDir === 1 ? candidates[0] : null;
  if (notes) notes.resumed = !!found?.resumed;
  return { thread: found?.thread ?? null, subagent: false };
}

/** How long before its board server a `codex resume` window may have opened: the picker takes a while. */
export const RESUME_WINDOW_MS = 2 * 60_000;

/** Codex's options that take a value (`codex --help`, `codex resume --help`, 0.171). */
const VALUE_OPTIONS = new Set([
  '-c', '--config', '--enable', '--disable', '--remote', '--remote-auth-token-env', '-i', '--image', '-m', '--model',
  '--local-provider', '--oss-provider', '-p', '--profile', '-s', '--sandbox', '-C', '--cd', '--add-dir', '-a', '--ask-for-approval',
]);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The resume a Codex window says it is, from its command line: `codex resume
 * [SESSION_ID] [PROMPT]`, where the session is a UUID (`thread`) or a session's
 * name (`name`); neither for the picker or `--last`. Options and their values
 * are passed over, quoted ones whole (`--cd "C:/Work Tree"`); only the first
 * positional after `resume` is the session, so a UUID in the prompt isn't one
 * (astra's review of 076e726, 3). Null for any other window (a launch, `codex exec`).
 */
export function resumeArgs(args: string): { thread: string | null; name: string | null } | null {
  const words = splitCommandLine(args);
  /** The index of the first positional word from `from`, past options and their values. */
  const positional = (from: number): number => {
    for (let i = from; i < words.length; i++) {
      const w = words[i];
      if (w === '--') return i + 1 < words.length ? i + 1 : -1;
      if (w.startsWith('-') && w.length > 1) {
        if (!w.includes('=') && VALUE_OPTIONS.has(w)) i++;
        continue;
      }
      return i;
    }
    return -1;
  };
  const at = positional(0);
  if (at < 0 || words[at] !== 'resume') return null; // another subcommand, a prompt, or a launch
  const s = positional(at + 1);
  const session = s < 0 ? null : words[s];
  if (!session) return { thread: null, name: null };
  return UUID.test(session) ? { thread: session.toLowerCase(), name: null } : { thread: null, name: session };
}

/**
 * Codex 0.171 leaves nothing on a resume (no rollout record, no guardian, seen live
 * Nov 21), but the window that resumed says so on its command line. The resume a
 * board server just started for: the one Codex window opened in the RESUME_WINDOW_MS
 * before it (the picker takes a while), when that window is a resume. Only one: the
 * listing is machine-wide and says no window's directory, so any other window opened
 * in that span, or just after the server (up to 5 s), might be the one, and nothing is
 * taken (astra's review of 076e726, 1); nor a window opened after the server, which
 * can't have started it. `at` is when the window opened, so a subagent made since
 * still reads as newer (2). discover still takes a thread only when it is the one
 * unclaimed thread here, or the one `resume <id>` or `resume <name>` names.
 */
export function resumeWindowSignal(
  windows: StartedProc[] | null,
  startedAt: number,
): { thread: string | null; name: string | null; at: number } | null {
  const near = (windows ?? []).filter((w) => w.started >= startedAt - RESUME_WINDOW_MS && w.started <= startedAt + 5000);
  if (near.length !== 1) return null;
  const [w] = near;
  // Opened before the server, as far as the listing can tell: `ps` rounds to the second.
  if (w.started - (w.precision ?? 0) > startedAt || w.args === undefined) return null;
  const r = resumeArgs(w.args);
  // Never after the server's start: a rounded time mustn't read as newer than a subagent made since.
  return r && { ...r, at: Math.min(w.started, startedAt) };
}

/** What discover saw, beyond its answer: for noticing when it misses a resume. */
export interface DiscoverNotes {
  /** Threads loaded in the directory, unclaimed and top-level, with no sign they had just opened. */
  unrecognised: string[];
  /** The thread found was found as just resumed (not as new). */
  resumed?: boolean;
}

/** On resume, Codex 0.177 can also start MCP for a child created hours ago.
 * Only hide the spare server when the same, uniquely identified resume
 * window already has a live parent server from this startup. */
export function restoredParent(
  board: Board, id: string, server: number, startedAt: number, windows: StartedProc[] | null,
): boolean {
  const resume = resumeWindowSignal(windows, startedAt);
  if (!resume || (resume.thread && resume.thread !== id.toLowerCase()) || !claimedElsewhere(board, id, server)) return false;
  const parent = board.session(id)!;
  const win = board.codexWindow(id);
  if (parent.harness !== 'codex' || !win || win.gone || !board.isLive(parent)) return false;
  const start = Number(parent.mcp_proc?.split('@')[1]);
  if (!(Math.abs(start - startedAt) <= SUBAGENT_START_MS)) return false;
  return !!windows?.some((w) => w.pid === win.pid && Math.min(w.started, startedAt) === resume.at &&
    win.started !== null && Math.abs(w.started - win.started) <= (w.precision ?? 0));
}

/**
 * Records how resume detection went: `true` when discovery found a thread as
 * resumed, `false` when a server turned out to belong to a thread it had seen
 * loaded with no sign of a resume. Each Codex update can change what a resume
 * leaves behind (0.166 dropped the rollout record), so a miss is shown in
 * board doctor and the web view until a resume is recognised again.
 */
export function noteResumeDetection(board: Board, recognised: boolean, at = Date.now()): void {
  // A recognition clears the miss, rather than both keeping times: two in the
  // same millisecond would leave their order unknown (sol's review of 9f95612, R1).
  board.setMeta('codex-resume-missed', recognised ? null : String(at));
  board.setMeta('codex-resume-recognised', null); // 9f95612's, superseded by this record
}

/** What board doctor and the web view say about a missed resume. */
export function resumeMissedText(at: number): string {
  const when = new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return (
    `a resumed Codex session (${when}) wasn't recognised until its first prompt, so it showed as waiting and couldn't be woken until then. ` +
    'A Codex update may have changed what a resume leaves behind: board discovery needs updating for it (see docs/codex-delivery.md). ' +
    'This clears at the next resume the board recognises.'
  );
}

/** When a Codex resume was last missed, if none has been recognised since; else null. */
export function resumeDetectionMissed(board: Board): number | null {
  const missed = Number(board.getMeta('codex-resume-missed'));
  // 9f95612 kept a recognition's time beside the miss rather than clearing it:
  // a later one there still clears it (sol's verification of 0fc69cc).
  const legacy = Number(board.getMeta('codex-resume-recognised'));
  return missed > 0 && !(legacy > missed) ? missed : null;
}

/**
 * Registers a Codex thread as a live board session served by this MCP process.
 * `harnessPid` is the Codex process (our parent), recorded as the hooks do.
 */
export function registerThread(board: Board, thread: CodexThread, mcpPid: number, harnessPid: number | null = null, handle: string | null = null): SessionRow | null {
  const existing = board.session(thread.id);
  if (existing) {
    // Offline, or its board MCP server died: it comes back, and may find its
    // handle taken meanwhile (argon's review #2).
    const back = existing.state === 'offline' || !board.isLive(existing);
    return board.tx(() => {
      if (thread.model) board.setSessionModel(thread.id, thread.model);
      if (back) board.restartSession(thread.id, harnessPid ?? existing.harness_pid);
      // Linked after the restart, which drops a link made under another harness
      // process: a new Codex daemon (an update restarts it) made this server's own
      // link look like another window's, so the thread came back with no server
      // and stayed offline (the user, live, Nov 11, Codex 0.167.1).
      if (!board.linkedTo(board.session(thread.id)!, mcpPid)) board.linkMcp(thread.id, mcpPid);
      if (existing.state === 'offline') board.setSessionState(thread.id, 'idle');
      board.settleHandle(thread.id);
      return board.session(thread.id);
    });
  }
  if (!thread.model) return null;
  return board.tx(() => {
    // BOARD_AGENT on the board server: the thread is that handle, so it can be
    // woken under it (argon's review of 22a591f..ecb12ce, R1); but not while
    // another live thread has it (a second window, or one /new left loaded), or
    // two would share one inbox: then its model's handle (deepseek's review of
    // 5d7e719..867968d, F1).
    const wanted = handle?.toLowerCase() ?? null;
    if (wanted) board.supersede(thread.id, 'codex', wanted, thread.cwd);
    const own = wanted && !board.liveSessions().some((x) => x.handle === wanted && x.session_id !== thread.id) ? wanted : null;
    if (!own) board.supersede(thread.id, 'codex', board.handleMap.handleFor(thread.model!), thread.cwd);
    return board.registerSession({
      sessionId: thread.id,
      harness: 'codex',
      model: thread.model,
      handle: own,
      cwd: thread.cwd,
      harnessPid,
      mcpPid,
      state: thread.status.type === 'active' ? 'working' : 'idle',
    });
  });
}
