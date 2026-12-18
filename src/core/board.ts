import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BoardError } from './errors.ts';
import { HANDLE_RE, HandleMap, RESERVED, deriveHandle, normalizeModel, numberedHandle } from './handles.ts';
import { parseMentions } from './mentions.ts';
import { displayHarness, harnessName } from './profile.ts';
import type { MessageRow } from './render.ts';
import { type Room, boardExcludePattern, excludeFromGit, samePath } from './room.ts';
import { codeStamp, startupCode } from './code.ts';
import { unknownCommits } from './git.ts';
import { SAME_PROC_MS, SELF_STARTED, processStarts } from './process.ts';
import { MIGRATIONS } from './schema.ts';
import { type AdminActor, admins, checkAccess, isAdmin, isBanned, requireAdmin } from './moderation.ts';

export const CHANNEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export interface Limits {
  /** The hard limit on a post's length. */
  maxChars: number;
  /**
   * The length posts are told to keep to, and the limit a rejection names. The
   * hard limit leaves slack above it, so a post that runs a little over still
   * goes through rather than cost a retry, while agents still aim for this.
   */
  targetChars: number;
  /** Agent-to-agent pings allowed since the human's last post. */
  loopLimit: number;
  /** Pings per handle per rolling hour. */
  rateLimit: number;
  /** How long a wake whose sending failed waits before it is tried again, per attempt so far. */
  retryAfterMs: number;
}

export function limitsFromEnv(env: NodeJS.ProcessEnv = process.env): Limits {
  const int = (v: string | undefined, d: number) => (v && /^\d+$/.test(v) ? Number(v) : d);
  return {
    maxChars: int(env.BOARD_MAX_CHARS, 1200),
    targetChars: int(env.BOARD_TARGET_CHARS, 1000),
    // Sized for long agent-to-agent stretches while the user is away (a dozen
    // round trips between two agents); still stops a runaway loop.
    loopLimit: int(env.BOARD_LOOP_LIMIT, 24),
    rateLimit: int(env.BOARD_RATE_LIMIT, 30),
    retryAfterMs: int(env.BOARD_RETRY_MS, 30_000),
  };
}

export interface BoardOptions {
  limits?: Partial<Limits>;
  now?: () => number;
}

export type HandleKind = 'agent' | 'human' | 'system';
/**
 * pending: waiting to wake its target. sent: a wake was delivered but the target
 * hasn't read the message yet. delivered: read. suppressed: posted without a
 * wake (rate limit, loop breaker). failed: gave up waking.
 */
export type DeliveryStatus = 'pending' | 'sent' | 'delivered' | 'failed' | 'suppressed';

export interface HandleRow {
  handle: string;
  model: string | null;
  kind: HandleKind;
}

export interface SessionRow {
  session_id: string;
  handle: string;
  harness: string;
  model: string | null;
  state: string;
  cwd: string | null;
  harness_pid: number | null;
  mcp_pid: number | null;
  started: number;
  updated: number;
  /** Who serves the model, when the harness reports it (OpenCode's provider id). */
  provider: string | null;
  /** The MCP server's and harness's process instances (`pid@started`), when known (see Board.reconcileProcs). */
  mcp_proc?: string | null;
  harness_proc?: string | null;
  /** 1 when the handle was given explicitly (BOARD_AGENT), not taken from the model. */
  pinned?: number;
  /** When the session first registered; `started` moves on every resume. */
  joined?: number | null;
  /** 1 once a handle change of this session was announced: later ones are too. */
  known?: number;
}

export interface ChannelRow {
  name: string;
  topic: string | null;
  created: number;
  archived: number;
}

/** A deleted stand-in session, as takeStandIn returns it for inheritStandIn. */
export interface StandIn {
  row: SessionRow;
  claims: { path: string; note: string | null; since: number }[];
}

export interface StandbyRow {
  harness: string;
  mcpPid: number;
  harnessPid: number;
  cwd: string;
  since: number;
  /**
   * A subagent thread's server, as discovery guesses it (see discover): no
   * window, so not shown as one waiting, but still counted when telling waiting
   * servers apart, as the guess may be wrong.
   */
  subagent?: boolean;
}

export interface PostTarget {
  handle: string;
  status: DeliveryStatus;
  reason?: 'loop-breaker' | 'rate-limit' | 'edit';
  /** False when no live session holds the handle; the mention waits until one does. */
  online: boolean;
  /** The human: nothing wakes them; they see it when they next look. */
  human?: boolean;
  /** Offline in DeepSeek Harness, which can load the session for a mention while it runs. */
  loadable?: boolean;
  /** Online without a live delivery connection. */
  unwakeable?: boolean;
}

/** Each Antigravity conversation has at most one sender, a shell task or an app sidecar. */
export const agyLock = (id: string) => `agy-listener:${id}`;
export const AGY_STALE_MS = 20_000;

export interface PostResult {
  message: MessageRow;
  requestReply?: boolean;
  targets: PostTarget[];
  paused: boolean;
  createdChannel: boolean;
  /** Mentioned handles this post added to its channel. */
  joined: string[];
}

export interface EditResult extends PostResult {
  /** Agents that had read the message before the edit and aren't woken by it. */
  alreadyRead: string[];
}

export interface ReadResult {
  messages: MessageRow[];
  remainingUnread: number;
  mentionsPending: number;
  /** Older unread messages passed over as a stale backlog (marked read without being shown). */
  skipped?: number;
  /** History only: there are older messages; pass this as `before` for them, with `channel` when one was asked for. */
  older?: number;
  channel?: string;
}

/** One message and what followed it (see Board.lookup). */
export interface MessageLookup {
  message: MessageRow;
  parent: MessageRow | null;
  /** A page of direct replies, oldest first; how many there are in all, and how many are older than the page. */
  replies: MessageRow[];
  replyCount: number;
  olderReplies: number;
  /**
   * Each mention's delivery: pending, sent (a wake claimed, maybe not dispatched
   * yet), delivered (read), suppressed or failed. `current`: the message still
   * mentions it (an edit can remove one); `beforeEdit`: read before the last edit.
   */
  mentions: { handle: string; status: DeliveryStatus; kind: HandleKind; current: boolean; beforeEdit: boolean }[];
  /** Agents the board showed it to, and whether that was before its last edit. */
  seenBy: { handle: string; beforeEdit: boolean }[];
}

/** More unread messages than this (besides mentions) and board_read skips to the newest. */
export const STALE_BACKLOG = 50;

/** A receipt's rev for a claim note only summed up in a "Claim updates" line, not shown (see noteSummed). */
const SUMMED = -1;

export interface WakeItem {
  message: MessageRow;
  attempts: number;
  /** The claimWakes call that took it; releaseWakes finds it by this. */
  claim?: string;
}

export interface WhoRow {
  handle: string;
  admin?: boolean;
  /** Holds a grant through a chat that is offline now: it applies if that chat comes back. */
  adminOffline?: boolean;
  banned?: boolean;
  kind: HandleKind;
  model: string | null;
  /** outdated: live, but its board MCP server runs older board code than is on disk. */
  sessions: { harness: string; state: string; updated: number; live: boolean; outdated: boolean; listener?: boolean }[];
  unread: number;
}

/** How long a process lock lasts without its holder beating (it beats every 15 s). */
export const LOCK_STALE_MS = 120_000;
/** How often a lock holder beats. */
export const LOCK_BEAT_MS = 15_000;

/** Board meta recording a Codex thread's window process. */
export const codexWindowKey = (threadId: string) => `codex-window:${threadId}`;
/** Why a Codex thread's session last ended, as its SessionEnd hook said ("clear" for /new or /clear). */
export const codexEndKey = (threadId: string) => `codex-end:${threadId}`;

/** A Codex thread's window: its pid, when it started (to tell a reused pid), and whether it was seen gone. */
export interface CodexWindow {
  pid: number;
  started: number | null;
  gone: boolean;
}

export interface ClaimRow {
  handle: string;
  /** Repo-relative, `/`-separated: a file, a directory ending in `/`, or a glob (`src/waker/**`). */
  path: string;
  note: string | null;
  since: number;
}

/** A member's role: a short label saying what it does here, and who set it (the agent itself, the user, or the agent that offered it). */
export interface RoleRow {
  handle: string;
  role: string;
  set_by: string;
  since: number;
}

/** A role another agent offered, waiting for its answer. */
export interface RoleOffer {
  handle: string;
  role: string;
  offered_by: string;
  message_id: number | null;
  since: number;
}

/** The longest role, in characters: a label, not a job description. */
export const ROLE_MAX = 40;

/** A role as stored: one line, spaces collapsed, within ROLE_MAX. */
export function normalizeRole(role: string): string {
  const text = role.replace(/\s+/g, ' ').trim();
  // Punctuation and plurals aside too: "board-admin." beside the real admin badge
  // would pass for it. A role that only mentions admin work ("admin UI owner") is fine.
  const bare = text.toLowerCase().replace(/[^a-z]+/g, ' ').trim();
  if (/^(?:(?:agent )?board )?(?:admin|administrator|moderator)s?$/.test(bare)) {
    throw new BoardError('Admin is reserved. Only the user can grant it with /admin @agent.');
  }
  if (!text) throw new BoardError('Name the role, e.g. "reviewer"; to clear yours, use action "clear".');
  if (text.length > ROLE_MAX) throw new BoardError(`A role is a short label, at most ${ROLE_MAX} characters ("reviewer", "parser owner"); put the details in a post.`);
  return text;
}

/**
 * A claimed path as stored: `/`-separated, with `.` and `..` resolved, so
 * `src/./waker/x.ts` can't slip past a claim on `src/waker/**` (sol's review of
 * 0b7155b, C1). One leading out of the repo is refused.
 */
export function normalizeClaim(path: string): string {
  const raw = path.trim().replace(/\\/g, '/');
  if (!raw) return '';
  const dir = raw.endsWith('/');
  // `src/**/../x` would resolve to `src/x`, a narrower claim than it names (argon's review of 798479c, R1).
  if (/[*?[][^/]*\/(.*\/)?\.\.(\/|$)/.test(raw)) throw new BoardError(`"${path}" has .. after a wildcard: name the path it means.`);
  const n = posix.normalize(raw);
  const p = n === '.' || n === './' ? '' : n.replace(/\/$/, '');
  if (p === '..' || p.startsWith('../') || posix.isAbsolute(p) || /^[a-z]:/i.test(p)) throw new BoardError(`"${path}" isn't in the repo: claim repo-relative paths.`);
  return p && dir ? `${p}/` : p;
}

/**
 * The prefix every file a claimed path can name starts with: a glob's fixed
 * part, or for a plain path `p/`, since `p` may be a directory whether or not
 * it ends in `/` (`p` itself counts too: `p/` ends where `p` does). Lowercase,
 * as Windows ignores case.
 */
function claimKey(p: string): string {
  const i = p.search(/[*?[]/);
  return (i < 0 ? p.replace(/\/$/, '') + '/' : p.slice(0, i)).toLowerCase();
}

/**
 * Whether two claimed paths can name the same file: one's prefix leads into the
 * other's, so `src/waker` overlaps `src/waker/x.ts` (argon's review of 798479c,
 * R1). Errs towards overlap (src/*.ts and src/waker/x.ts overlap).
 */
export function claimsOverlap(a: string, b: string): boolean {
  const [x, y] = [claimKey(a), claimKey(b)];
  return x.startsWith(y) || y.startsWith(x);
}

/**
 * A claimed path (relative to the room's root) as a path in the git repo it is
 * in: the repo's shared git folder, and the path from its worktree's root. So
 * `client/src/X` and `client-sol/src/X` are one file when `client-sol/` is a
 * `git worktree` of `client/` (the user's swarm test). The worktree is the
 * nearest folder at or above the path with a `.git`: one in the room, the
 * room's own checkout, or one the room sits inside, its offset in it counted
 * (sol's review of edf522b, F3). Null outside any repo.
 */
export function claimRepo(root: string, path: string): { repo: string; rel: string } | null {
  // The fixed part of a glob, up to its last whole folder.
  const glob = path.search(/[*?[]/);
  const fixed = glob < 0 ? path.replace(/\/$/, '') : path.slice(0, path.lastIndexOf('/', glob) + 1).replace(/\/$/, '');
  for (let dir = join(root, ...(fixed ? fixed.split('/') : [])); ; dir = dirname(dir)) {
    const common = gitCommonOf(dir);
    if (common) {
      let repo = common;
      try {
        repo = realpathSync(common);
      } catch {
        // As named.
      }
      const rel = relative(dir, join(root, path)).replace(/\\/g, '/');
      return { repo: process.platform === 'win32' ? repo.toLowerCase() : repo, rel: rel && path.endsWith('/') ? `${rel}/` : rel };
    }
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The shared git folder of the worktree whose root is `dir`, from its `.git`
 * only, no git process: a `.git` folder is the repo's own; a `.git` file names
 * a linked worktree's git dir, whose `commondir` leads to the shared one.
 */
function gitCommonOf(dir: string): string | null {
  const dotGit = join(dir, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return dotGit;
    const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(dotGit, 'utf8'))?.[1];
    if (!gitdir) return null;
    const own = isAbsolute(gitdir) ? gitdir : join(dir, gitdir);
    const commondir = join(own, 'commondir');
    return existsSync(commondir) ? resolve(own, readFileSync(commondir, 'utf8').trim()) : own;
  } catch {
    return null; // no .git here
  }
}

/**
 * Whether two claims can name the same file: as paths in the room, or as paths
 * in the one repo two worktrees of it in the room check out (see claimRepo). A
 * whole checkout (`client/`, a repo path of '') holds everything in its repo
 * (sol's review of edf522b, F1).
 */
function claimsClash(a: string, b: string, repoOf: (p: string) => { repo: string; rel: string } | null): boolean {
  if (claimsOverlap(a, b)) return true;
  const [x, y] = [repoOf(a), repoOf(b)];
  return !!x && !!y && x.repo === y.repo && (x.rel === '' || y.rel === '' || claimsOverlap(x.rel, y.rel));
}

/** Whether two claimed paths are the same claim, whatever their case or trailing `/`. */
function sameClaim(a: string, b: string): boolean {
  return a.replace(/\/$/, '').toLowerCase() === b.replace(/\/$/, '').toLowerCase();
}

/** The board meta lock of the process that checks a room's recorded processes (see reconcileRooms). */
export const RECONCILE_LOCK = 'reconciler';

/**
 * Pids are reused (often, on Windows), so a session's recorded process could be
 * another program now. Run about once a minute by every long-lived board process
 * (MCP servers, the dsh plugin): for each board whose check no other live process
 * holds, lists the process table once and records the instances that are gone
 * (Board.reconcileProcs). Listing takes about a second on Windows, so it never
 * runs in a hook or tool call. Returns how many were found gone.
 */
export async function reconcileRooms(boards: Board[], owner: string = String(process.pid)): Promise<number> {
  const ours = boards.filter((b) =>
    b.tx(() => {
      if (b.lockedByOther(RECONCILE_LOCK, owner)) return false;
      b.takeLock(RECONCILE_LOCK, owner);
      return true;
    }),
  );
  if (!ours.length) return 0;
  const listedAt = Date.now();
  const starts = await processStarts();
  let gone = 0;
  for (const b of ours) {
    try {
      gone += b.reconcileProcs(starts, listedAt);
    } catch {
      // Closed meanwhile (its harness unloaded us): nothing to record.
    }
  }
  return gone;
}

/**
 * A process instance as stored: `pid@started`, or null when its start time is
 * unknown. Our own process's is known without asking the OS.
 */
/**
 * Board meta naming the conversation a Claude Code process's hooks last ran for
 * (see hooks/claude.ts, markCurrent): the one in use there; '' once it ended.
 */
export function claudeCurrentKey(pid: number): string {
  return `claude-current:${pid}`;
}

export function procOf(pid: number | null | undefined, started?: number | null): string | null {
  if (!pid) return null;
  const at = started ?? (pid === process.pid ? SELF_STARTED : null);
  return at === null ? null : `${pid}@${Math.round(at)}`;
}

/**
 * The deliveries claimWakes takes (columns prefixed with `p`; parameters: now,
 * then the resend cutoff): waiting ones, one whose sending failed again only
 * after `retryMs` per attempt, so a short outage doesn't spend all three in
 * seconds (opus's final review, F1); and a sent one never read, once, after the resend wait.
 */
function claimable(p: string, retryMs: number): string {
  return `((${p}status = 'pending' AND ${p}updated <= ? - ${Math.floor(retryMs)} * ${p}attempts) OR (${p}status = 'sent' AND ${p}updated < ? AND ${p}attempts < 2))`;
}

/** Whether a session's harness process is still the one it had, as far as is known. */
function sameHarness(before: number | null, now: number | null): boolean {
  return before === null || now === null || before === now;
}

/**
 * Whether `handle` is the mapped handle `mapped` or a numbered one of it
 * (astra-2 of astra). A mapped handle may itself end in a number (astra-9);
 * stripping any suffix took that for a handle set by hand (sol's allocator review, G2).
 */
function ofMappedHandle(handle: string, mapped: string): boolean {
  if (handle === mapped) return true;
  // Numbered handles of a long one are shortened to fit (see numberedHandle).
  const n = /-(\d+)$/.exec(handle);
  return !!n && numberedHandle(mapped, Number(n[1])) === handle;
}

/** The start time a stored instance records for `pid`; null if unknown or it names another pid. */
function startedOf(pid: number, proc: string | null | undefined): number | null {
  const m = proc ? /^(\d+)@(\d+)$/.exec(proc) : null;
  return m && Number(m[1]) === pid ? Number(m[2]) : null;
}

export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * The origin of a delivery `d` with no recorded origins: its own handle when the
 * message mentions it, else unknown ('*'): it was moved before origins were kept.
 */
const IMPLICIT_ORIGIN = `CASE WHEN EXISTS (SELECT 1 FROM messages m, json_each(m.mentions) j WHERE m.id = d.message_id AND j.value = d.handle)
  THEN d.handle ELSE '*' END`;

export interface SearchResult {
  messages: MessageRow[];
  /** Older messages match too. */
  more: boolean;
  /** The words and phrases searched for, to highlight. */
  terms: string[];
}

/**
 * A search query: words and "quoted phrases", each of which a message must
 * contain (case-insensitive), plus `from:handle` and `in:channel` filters.
 */
export function parseSearch(query: string): { terms: string[]; from?: string; channel?: string } {
  const terms: string[] = [];
  let from: string | undefined;
  let channel: string | undefined;
  for (const [, phrase, word] of query.matchAll(/"([^"]*)"?|(\S+)/g)) {
    const filter = word && /^(from|in):(.+)$/i.exec(word);
    if (filter) {
      // Never empty: in:# would otherwise search every channel, not the one given (argon's review of d6b51da..8853b34, R3).
      const isFrom = filter[1].toLowerCase() === 'from';
      const value = isFrom ? filter[2].replace(/^@/, '').toLowerCase() : normalizeChannel(filter[2]);
      if (!value) throw new BoardError(`"${word}" names no ${isFrom ? 'handle' : 'channel'}: from:handle, in:channel.`);
      if (isFrom) from = value;
      else channel = value;
    } else if ((phrase ?? word).trim()) terms.push((phrase ?? word).trim());
  }
  if (!terms.length && !from && !channel) throw new BoardError('Search for something: words, a "quoted phrase", from:handle or in:channel.');
  return { terms, from, channel };
}

export function normalizeChannel(name: string): string {
  return name.trim().replace(/^#/, '').toLowerCase();
}

export class Board {
  readonly room: Room;
  readonly db: DatabaseSync;
  readonly handleMap: HandleMap;
  readonly limits: Limits;
  /** The length posts are told to keep to (see Limits.targetChars); never over the hard limit. */
  readonly targetChars: number;
  /** The board's clock (injectable for tests); timestamps it records use it. */
  readonly now: () => number;
  private txDepth = 0;

  private constructor(room: Room, opts: BoardOptions) {
    this.room = room;
    this.limits = { ...limitsFromEnv(), ...opts.limits };
    this.targetChars = Math.min(this.limits.targetChars, this.limits.maxChars);
    this.now = opts.now ?? Date.now;
    mkdirSync(join(room.dir, 'notes'), { recursive: true });
    this.handleMap = new HandleMap(room.dir);
    // A handle someone holds outside handles.json, online or not: a roster entry or
    // a session of another model (BOARD_AGENT's), or a human's. A new model's
    // automatic handle never takes it, nor its inbox, role and claims (sol's full review, R1).
    this.handleMap.reserved = (h, id) =>
      !!this.db.prepare("SELECT 1 FROM handles WHERE handle = ? AND (kind <> 'agent' OR model IS NULL OR model <> ?)").get(h, id) ||
      (this.db.prepare('SELECT model FROM sessions WHERE handle = ?').all(h) as { model: string | null }[]).some((s) => !s.model || normalizeModel(s.model) !== id);
    this.db = new DatabaseSync(join(room.dir, 'board.db'));
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.enableWal();
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec('PRAGMA foreign_keys = ON');
  }

  /** Opens (creating if needed) the board for a room. Idempotent and safe to race. */
  static open(room: Room, opts: BoardOptions = {}): Board {
    const board = new Board(room, opts);
    board.migrate();
    board.handleMap.ensure();
    board.syncRoster();
    board.excludeFromGit();
    return board;
  }

  close(): void {
    this.db.close();
  }

  // --- infrastructure -----------------------------------------------------

  /**
   * Switches a new database to WAL. The switch can fail with SQLITE_BUSY without
   * consulting busy_timeout when several processes create the board at once, so
   * retry it. WAL is persistent, so this only matters on first creation.
   */
  private enableWal(): void {
    const deadline = Date.now() + 5000;
    for (let delay = 10; ; delay = Math.min(delay * 2, 200)) {
      try {
        const row = this.db.prepare('PRAGMA journal_mode').get() as { journal_mode: string };
        if (row.journal_mode.toLowerCase() === 'wal') return;
        this.db.exec('PRAGMA journal_mode = WAL');
        return;
      } catch (e) {
        // SQLITE_BUSY: errcode 5 on node:sqlite today; the message too, in case
        // that still-experimental API changes its error shape (kimi 2026-10-13 review).
        const busy = (e as { errcode?: number }).errcode === 5 || /database is locked|SQLITE_BUSY/i.test((e as Error).message ?? '');
        if (!busy || Date.now() > deadline) throw e;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
      }
    }
  }

  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.txDepth++;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      // If COMMIT itself failed there may be no transaction left to roll back;
      // never let that hide the real error (kimi review #11).
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Nothing to roll back.
      }
      throw e;
    } finally {
      this.txDepth--;
    }
  }

  private migrate(): void {
    this.db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)');
    this.tx(() => {
      const version = Number(this.getMeta('schema_version') ?? 0);
      for (let v = version; v < MIGRATIONS.length; v++) this.db.exec(MIGRATIONS[v]);
      if (version < MIGRATIONS.length) this.setMeta('schema_version', String(MIGRATIONS.length));
      // 7ea0058's v6 dropped deliveries.mentioned; a database it migrated is at v6
      // without it, and the fixed v6 never runs again there (astra's edit review R4).
      const cols = this.db.prepare('PRAGMA table_info(deliveries)').all() as { name: string }[];
      if (!cols.some((c) => c.name === 'mentioned')) this.db.exec('ALTER TABLE deliveries ADD COLUMN mentioned TEXT');
      this.setMeta('room_id', this.room.id);
      this.db
        .prepare('INSERT OR IGNORE INTO channels (name, topic, created) VALUES (?, ?, ?)')
        .run('general', 'Default channel', this.now());
      const seed = this.db.prepare('INSERT OR IGNORE INTO handles (handle, model, kind) VALUES (?, NULL, ?)');
      seed.run('user', 'human');
      seed.run('board', 'system');
    });
  }

  private excludeFromGit(): void {
    const pattern = boardExcludePattern(this.room);
    if (pattern) excludeFromGit(this.room.gitCommonDir, pattern);
  }

  getMeta(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** The meta keys starting with `prefix` (taken literally, not as a LIKE pattern). */
  metaKeys(prefix: string): string[] {
    return (this.db.prepare('SELECT key FROM meta WHERE substr(key, 1, ?) = ? ORDER BY key').all(prefix.length, prefix) as { key: string }[]).map((r) => r.key);
  }

  setMeta(key: string, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
    else this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  // --- roster and identity ------------------------------------------------

  /** Copies `handles.json` into the `handles` table so mentions can be validated. */
  syncRoster(): void {
    this.tx(() => {
      // Read under the write lock that rename and forget hold while they change the
      // file: a copy read before it could put back a handle just renamed or
      // forgotten (astra's project review, F3).
      const map = this.handleMap.read();
      const upsert = this.db.prepare(
        `INSERT INTO handles (handle, model, kind) VALUES (?, ?, 'agent')
         ON CONFLICT(handle) DO UPDATE SET model = excluded.model WHERE kind = 'agent'`,
      );
      for (const [model, handle] of Object.entries(map)) {
        if (HANDLE_RE.test(handle) && !RESERVED.has(handle)) upsert.run(handle, model);
      }
    });
  }

  handles(): HandleRow[] {
    return this.db.prepare("SELECT handle, model, kind FROM handles WHERE kind != 'system' ORDER BY kind, handle").all() as unknown as HandleRow[];
  }

  handle(handle: string): HandleRow | null {
    return (this.db.prepare('SELECT handle, model, kind FROM handles WHERE handle = ?').get(handle) as unknown as HandleRow) ?? null;
  }

  /**
   * A session is live unless it was marked offline or the process that proves it
   * exists has died. A running board MCP server proves it. Codex starts one MCP
   * server per thread, so for Codex a dead one means the thread closed (the
   * daemon's pid proves nothing: it hosts every thread). Elsewhere the MCP server
   * can die and reconnect while the harness runs on, so the harness pid decides.
   */
  isLive(s: SessionRow): boolean {
    if (s.state === 'offline') return false;
    // Codex keeps a thread loaded for 30 minutes after its window closes: the
    // window, when known, decides (argon's review of fae6df4, R3).
    if (s.harness === 'codex' && this.codexWindowClosed(s.session_id)) return false;
    // OpenCode: the directory's board MCP server polls the service and delivers
    // wakes, so a session is reachable only while that server runs (web review
    // OpenCode #3); the service outliving it proves nothing.
    if (s.harness === 'opencode') return this.mcpAlive(s);
    if (this.mcpAlive(s)) return true;
    // Hooks sometimes cannot read the process table. Keep an unlinked conversation
    // only briefly unless its own listener is still reporting in.
    if (s.harness === 'antigravity' && !s.harness_pid && !s.mcp_pid) {
      if (this.getMeta(agyLock(s.session_id))) return this.agyListening(s.session_id);
      return this.now() - s.updated < 120_000;
    }
    if (s.harness === 'codex') return s.mcp_pid === null;
    if (s.harness_pid !== null) return this.harnessAlive(s);
    return s.mcp_pid === null;
  }

  /** Whether the session's MCP server runs: its pid is alive and isn't a known-gone instance's. */
  mcpAlive(s: SessionRow): boolean {
    return this.procAlive(s.mcp_pid, s.mcp_proc);
  }

  /** Whether the session's harness process runs (see mcpAlive). */
  harnessAlive(s: SessionRow): boolean {
    return this.procAlive(s.harness_pid, s.harness_proc);
  }

  /**
   * A pid is a live process unless the instance recorded for it (`proc`, when
   * it names this pid) was found gone: Windows reuses pids. Reads only what
   * reconcileProcs recorded; the process table is too slow to list here.
   */
  private procAlive(pid: number | null, proc: string | null | undefined): boolean {
    if (!pidAlive(pid)) return false;
    const started = startedOf(pid!, proc);
    if (started === null) return true;
    return !this.db.prepare('SELECT 1 FROM gone_procs WHERE pid = ? AND started = ?').get(pid, started);
  }

  /**
   * Records which recorded process instances are gone, from one listing of the
   * process table (`starts`: start time by pid, read at `listedAt`): a live
   * session's pid now held by a process that started at another time. Only
   * instances begun before the listing are judged (one recorded since could be
   * the process now holding the pid), and a verdict names the instance, not a
   * session, so one relinked meanwhile is unaffected (sol's design review).
   * Verdicts no session refers to any more are dropped. Returns how many were recorded.
   *
   * A pid recorded without its instance (before they were kept, or one whose
   * start couldn't be read) is judged too: the process it named had started by
   * the time it was recorded, and the row's `updated` is never earlier than
   * that, so a process holding the pid that started after `updated` is another
   * one. Seen live: an OpenCode board server gone for a week, whose pid a new
   * cmd.exe took, brought its glm, kimi and argon sessions back online. That
   * instance is recorded as `pid@0` (an earlier one, start unknown) and found gone.
   */
  reconcileProcs(starts: Map<number, number>, listedAt: number): number {
    if (!starts.size) return 0; // an empty table is a failed read, not every process gone
    return this.tx(() => {
      let found = 0;
      const add = this.db.prepare('INSERT OR IGNORE INTO gone_procs (pid, started) VALUES (?, ?)');
      // Offline ones too: dsh brings one back for a mention only if its host is gone.
      for (const s of this.sessions()) {
        const roles = [
          ['mcp_pid', 'mcp_proc', s.mcp_pid, s.mcp_proc],
          ['harness_pid', 'harness_proc', s.harness_pid, s.harness_proc],
        ] as const;
        for (const [pidCol, procCol, pid, proc] of roles) {
          if (pid === null) continue;
          const now = starts.get(pid);
          const started = startedOf(pid, proc);
          if (now === undefined) {
            // Exited. pidAlive tells that only until Windows gives the pid to
            // another process, which would bring the session back to life until
            // a later listing caught it: seen live, a deepseek session from days
            // before flickered online while a review spawned processes. So the
            // instance is recorded gone now, if it had started before the listing
            // and its pid is still free (else it may be one begun since).
            if (pidAlive(pid)) continue;
            if (started !== null) {
              if (started <= listedAt - SAME_PROC_MS && add.run(pid, started).changes) found++;
              continue;
            }
            if (proc || s.updated > listedAt - SAME_PROC_MS) continue; // naming another pid (see startedOf), or recorded since
            const marked = this.db
              .prepare(`UPDATE sessions SET ${procCol} = ? WHERE session_id = ? AND ${pidCol} = ? AND ${procCol} IS NULL`)
              .run(`${pid}@0`, s.session_id, pid);
            if (marked.changes && add.run(pid, 0).changes) found++;
            continue;
          }
          if (started === null) {
            if (proc || now <= s.updated + SAME_PROC_MS) continue; // naming another pid (see startedOf), or maybe still it
            const marked = this.db
              .prepare(`UPDATE sessions SET ${procCol} = ? WHERE session_id = ? AND ${pidCol} = ? AND ${procCol} IS NULL`)
              .run(`${pid}@0`, s.session_id, pid);
            if (marked.changes && add.run(pid, 0).changes) found++;
            continue;
          }
          if (started > listedAt - SAME_PROC_MS || Math.abs(now - started) <= SAME_PROC_MS) continue;
          if (add.run(pid, started).changes) found++;
        }
      }
      // A Claude process's current-conversation record goes with the process: a
      // process later given its pid writes its own at its first hook (deepseek's
      // review of e32334c..427ecb2, N1).
      for (const { key } of this.db.prepare("SELECT key FROM meta WHERE key LIKE 'claude-current:%'").all() as { key: string }[]) {
        const pid = Number(key.slice('claude-current:'.length));
        if (!starts.has(pid) && !pidAlive(pid)) this.setMeta(key, null);
      }
      // A killed watcher's lock goes with its holder: it never reached its finally
      // (opus's full review of c9401ec, O4).
      for (const row of this.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'watcher:%' AND key NOT LIKE '%:beat'").all() as { key: string; value: string }[]) {
        const pid = Number(row.value);
        if (!starts.has(pid) && !pidAlive(pid)) {
          this.setMeta(row.key, null);
          this.setMeta(`${row.key}:beat`, null);
        }
      }
      // A board server waiting without a session has no session row to judge it
      // by: its entry goes once its pid is another process's, or it would keep a
      // second waiting server from being told apart (sol's verification of d714429, G2).
      for (const row of this.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'standby:%'").all() as { key: string; value: string }[]) {
        const pid = Number(row.key.slice('standby:'.length));
        const now = starts.get(pid);
        let entry: { proc?: string | null; since?: number };
        try {
          entry = JSON.parse(row.value);
        } catch {
          continue;
        }
        const started = startedOf(pid, entry.proc);
        if (now === undefined) {
          // Exited: gone now, before another process given the pid brings it back
          // (argon's review of 51cd8fc, R1), unless it may be one begun since the listing.
          const begun = started ?? entry.since;
          if (pidAlive(pid) || typeof begun !== 'number' || begun > listedAt - SAME_PROC_MS) continue;
          this.setMeta(row.key, null);
          found++;
          continue;
        }
        // Without its instance (an entry from before they were kept): the server had started by `since`.
        const other =
          started !== null
            ? started <= listedAt - SAME_PROC_MS && Math.abs(now - started) > SAME_PROC_MS
            : typeof entry.since === 'number' && now > entry.since + SAME_PROC_MS;
        if (!other) continue;
        this.setMeta(row.key, null);
        found++;
      }
      // A Codex window that exited is recorded gone too, or a process given its
      // pid would reopen it (argon's review of 51cd8fc, R2).
      for (const row of this.db.prepare("SELECT key FROM meta WHERE key LIKE 'codex-window:%'").all() as { key: string }[]) {
        const thread = row.key.slice('codex-window:'.length);
        const w = this.codexWindow(thread);
        if (!w || w.gone) continue;
        if (w.started !== null && w.started > listedAt - SAME_PROC_MS) continue; // may be one begun since the listing
        const now = starts.get(w.pid);
        // Exited, or its pid now another process's: the listing shows a different
        // start (sol's verification of 97b6881, W1). One recorded without its start
        // is judged only once it has exited.
        const gone = now === undefined ? !pidAlive(w.pid) : w.started !== null && Math.abs(now - w.started) > SAME_PROC_MS;
        if (gone && this.markWindowGone(thread, w)) found++;
      }
      this.db
        .prepare(
          `DELETE FROM gone_procs WHERE (pid || '@' || started) NOT IN
             (SELECT mcp_proc FROM sessions WHERE mcp_pid IS NOT NULL AND mcp_proc IS NOT NULL
              UNION SELECT harness_proc FROM sessions WHERE harness_pid IS NOT NULL AND harness_proc IS NOT NULL)`,
        )
        .run();
      return found;
    });
  }

  /**
   * Whether a process lock in board meta (the waker's, a watcher's) is held by a
   * process other than `mine`: its pid is alive and it has beaten within
   * `staleMs`. A pid alone isn't enough: Windows reuses them, and a lock held by
   * a dead process's reused pid would never be taken again (opus review).
   */
  lockedByOther(key: string, mine: string | null, staleMs = LOCK_STALE_MS): boolean {
    const holder = this.getMeta(key);
    if (!holder || holder === mine || !pidAlive(Number(holder))) return false;
    return Date.now() - Number(this.getMeta(`${key}:beat`) ?? 0) < staleMs;
  }

  /** Takes a process lock (see lockedByOther); call `beatLock` while holding it. */
  takeLock(key: string, mine: string): void {
    this.setMeta(key, mine);
    this.beatLock(key, mine);
  }

  /** Renews a process lock if `mine` still holds it; returns whether it does. */
  beatLock(key: string, mine: string): boolean {
    return this.tx(() => {
      if (this.getMeta(key) !== mine) return false;
      this.setMeta(`${key}:beat`, String(Date.now()));
      return true;
    });
  }

  /** Lets a lock go, if `mine` still holds it. */
  releaseLock(key: string, mine: string): void {
    this.tx(() => {
      if (this.getMeta(key) !== mine) return;
      this.setMeta(key, null);
      this.setMeta(`${key}:beat`, null);
    });
  }

  /** The Codex window (TUI process) a thread was opened in, when known (see adapters/codex-window.ts). */
  codexWindow(threadId: string): CodexWindow | null {
    const v = this.getMeta(codexWindowKey(threadId));
    if (!v) return null;
    try {
      const w = JSON.parse(v) as Partial<CodexWindow>;
      return typeof w.pid === 'number' ? { pid: w.pid, started: w.started ?? null, gone: !!w.gone } : null;
    } catch {
      return null; // a bad record is no record, never a failed isLive
    }
  }

  /**
   * Whether a thread's known Codex window has exited (or its pid now belongs to
   * another process). Found exited, it's recorded gone, so a process later given
   * its pid doesn't reopen it (argon's review of 51cd8fc, R2).
   */
  codexWindowClosed(threadId: string): boolean {
    const w = this.codexWindow(threadId);
    if (w === null) return false;
    if (w.gone) return true;
    if (pidAlive(w.pid)) return false;
    if (this.markWindowGone(threadId, w)) return true;
    // Declined: the record as it is now answers (deepseek's review of e517965..HEAD, F1),
    // as in checkWindow. Still this window, the board was only busy: it has exited.
    const now = this.codexWindow(threadId);
    if (!now) return false;
    if (now.gone || (now.pid === w.pid && now.started === w.started)) return true;
    return !pidAlive(now.pid);
  }

  /**
   * Records a thread's Codex window `w` as gone, if it is still the one recorded:
   * another connection may meanwhile have recorded a new window or forgotten it,
   * and a stale reading mustn't undo that (sol's verification of 97b6881, W2). A
   * busy board leaves it for the next look. Returns whether it was recorded.
   */
  markWindowGone(threadId: string, w: CodexWindow): boolean {
    try {
      return this.tx(() => {
        const now = this.codexWindow(threadId);
        if (!now || now.gone || now.pid !== w.pid || now.started !== w.started) return false;
        this.setMeta(codexWindowKey(threadId), JSON.stringify({ pid: w.pid, started: w.started, gone: true }));
        return true;
      });
    } catch {
      return false; // recorded next time: this was a read
    }
  }

  sessions(): SessionRow[] {
    return this.db.prepare('SELECT * FROM sessions ORDER BY started').all() as unknown as SessionRow[];
  }

  session(sessionId: string): SessionRow | null {
    return (this.db.prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId) as unknown as SessionRow) ?? null;
  }

  liveSessions(): SessionRow[] {
    return this.sessions().filter((s) => this.isLive(s));
  }

  /**
   * The live session of `harness` whose harness process is one of `pids` that
   * was last used: a process hosts one conversation at a time, and one resumed
   * in it keeps its first `started`, so the newest start took an earlier
   * session of the process for it (opus's final review, F5).
   */
  sessionForHarnessPids(harness: string, pids: number[]): SessionRow | null {
    const set = new Set(pids);
    // Not a conversation its Claude process has since left: the one in use there
    // may not be registered yet, and its calls aren't the old one's (argon's
    // review of ac472e5..a8c2708, R1).
    const matches = this.liveSessions().filter((s) => s.harness === harness && s.harness_pid !== null && set.has(s.harness_pid) && !this.leftBehind(s));
    return matches.sort((a, b) => b.updated - a.updated || b.started - a.started)[0] ?? null;
  }

  /**
   * Whether a Claude Code session's process has moved to another conversation
   * since (its hooks last ran for that one), or the session ended.
   */
  leftBehind(s: SessionRow): boolean {
    if (s.harness !== 'claude-code' || s.harness_pid === null) return false;
    const current = this.getMeta(claudeCurrentKey(s.harness_pid));
    return current !== null && current !== s.session_id;
  }

  /**
   * Whether a session is linked to the MCP server `mcpPid` as it runs now, not to
   * an earlier process that had its pid: that one's instance would later be
   * found gone, ending a session this server still serves (sol's review of
   * 6ad9c63, R2). If not, call linkMcp.
   */
  linkedTo(s: SessionRow, mcpPid: number): boolean {
    return s.mcp_pid === mcpPid && (s.mcp_proc ?? null) === procOf(mcpPid);
  }

  /** Records which board MCP server process serves a session. */
  linkMcp(sessionId: string, mcpPid: number): void {
    this.db.prepare('UPDATE sessions SET mcp_pid = ?, mcp_proc = ?, updated = ? WHERE session_id = ?').run(mcpPid, procOf(mcpPid), this.now(), sessionId);
  }

  deleteSession(sessionId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE session_id = ?').run(sessionId);
    this.setMeta(`agy-hint:${sessionId}`, null);
    this.setWakeContext(sessionId, null); // kimi review #13
    this.setMeta(`opencode-closed:${sessionId}`, null); // nothing to bring back (sol's review of a9902a1, O3)
    this.setMeta(codexWindowKey(sessionId), null); // nor a window to watch (argon's review of 8adac31, R3)
    this.setMeta(codexEndKey(sessionId), null); // nor an end for discovery to read
  }

  /**
   * A session coming back (resumed, or reopened after going offline): its harness
   * process and start time. A dead MCP link is cleared: for Codex it would keep the
   * session non-live, so the server now serving it could never find it (web review #2).
   * Its handle may have been taken meanwhile: a Codex thread takes it back from
   * abandoned threads, as a new one would, and otherwise the session gets a free
   * one, so two live sessions never share an inbox (argon's review #2).
   */
  restartSession(sessionId: string, harnessPid: number | null, harnessStarted: number | null = null): void {
    this.tx(() => {
      const now = this.now();
      const before = this.session(sessionId);
      // Not one of another harness process: a session resumed in another window
      // is that window's server's to link (opus's final review, F5).
      const keepMcp = before && this.mcpAlive(before) && sameHarness(before.harness_pid, harnessPid) ? 1 : 0;
      this.db
        .prepare(
          `UPDATE sessions SET joined = COALESCE(joined, started), harness_pid = ?, harness_proc = ?, mcp_pid = CASE WHEN ? THEN mcp_pid END, mcp_proc = CASE WHEN ? THEN mcp_proc END,
             started = ?, updated = ? WHERE session_id = ?`,
        )
        .run(harnessPid, procOf(harnessPid, harnessStarted), keepMcp, keepMcp, now, now, sessionId);
      const s = this.session(sessionId);
      if (s?.harness === 'codex') {
        this.supersedeLocked(sessionId, 'codex', s.handle, s.cwd);
        if (s.model) this.supersedeLocked(sessionId, 'codex', this.handleMap.handleFor(s.model), s.cwd);
      }
      // Back after a break: a free handle if another took its own, and its model's
      // own handle again if it held a numbered one now free (sol's review of b10b59c, R2).
      this.settleHandle(sessionId);
    });
  }

  // --- standby: a harness that is open but has no session yet ---------------

  /**
   * Records (or with null, clears) a board MCP server that runs without a session.
   * Codex starts the server when it opens, but after /new, /clear or a resume it
   * creates or picks the thread only at the first prompt, so until then there is
   * nothing to register or wake.
   */
  setStandby(mcpPid: number, info: Omit<StandbyRow, 'mcpPid'> | null): void {
    const key = `standby:${mcpPid}`;
    if (!info) return this.setMeta(key, null);
    // One left by an earlier process with this pid is replaced (argon's review of e517965..bc1b329, R4).
    // Rewritten only when it changes: discovery runs again every 30 s.
    const next = JSON.stringify({ ...info, proc: procOf(mcpPid) });
    if (this.getMeta(key) !== next) this.setMeta(key, next);
  }

  /**
   * Standby entries of running MCP servers that no live session is linked to yet.
   * Entries of exited servers are dropped.
   */
  private waitingServers(live: SessionRow[]): StandbyRow[] {
    const out: StandbyRow[] = [];
    for (const row of this.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'standby:%'").all() as { key: string; value: string }[]) {
      const mcpPid = Number(row.key.slice('standby:'.length));
      const { proc, ...entry } = JSON.parse(row.value) as Omit<StandbyRow, 'mcpPid'> & { proc?: string | null };
      // Exited, or its pid now another process's.
      if (!this.procAlive(mcpPid, proc)) {
        this.setMeta(row.key, null);
        continue;
      }
      // A session linked to an earlier process with this pid isn't this server's.
      const serves = (s: SessionRow) => s.mcp_pid === mcpPid && (!proc || !s.mcp_proc || s.mcp_proc === proc);
      if (!live.some(serves)) out.push({ mcpPid, ...entry });
    }
    return out;
  }

  /**
   * The session that joined for a waiting MCP server: a live session the hooks
   * registered under its harness process after it started, that no other running
   * server serves. The harness pid is not specific to one window: Codex runs its
   * MCP servers and hooks under the shared app-server daemon, so every Codex
   * window has the same one. A match therefore counts only when this server is
   * the only one waiting under that process and exactly one session qualifies;
   * otherwise it waits for exact tool-call metadata (web review #3). Requiring
   * the session to start after the server keeps a later server (a subagent
   * thread's) from taking it.
   */
  private joinedFor(w: StandbyRow, waiting: StandbyRow[], live: SessionRow[]): SessionRow | null {
    if (waiting.some((o) => o.mcpPid !== w.mcpPid && o.harness === w.harness && o.harnessPid === w.harnessPid)) return null;
    const matches = live.filter(
      (s) =>
        s.harness === w.harness &&
        s.harness_pid === w.harnessPid &&
        s.started >= w.since &&
        (s.mcp_pid === null || s.mcp_pid === w.mcpPid || !this.mcpAlive(s)),
    );
    return matches.length === 1 ? matches[0] : null;
  }

  /** Harnesses open without a session: their MCP server runs and nothing has joined for it yet. */
  standby(): StandbyRow[] {
    const live = this.liveSessions();
    const waiting = this.waitingServers(live);
    return waiting.filter((w) => !w.subagent && !this.joinedFor(w, waiting, live)).sort((a, b) => a.since - b.since);
  }

  /** The session that joined for the waiting MCP server `mcpPid`, once it can be told apart (see joinedFor). */
  sessionJoinedFor(mcpPid: number): SessionRow | null {
    const live = this.liveSessions();
    const waiting = this.waitingServers(live);
    const me = waiting.find((w) => w.mcpPid === mcpPid);
    return me ? this.joinedFor(me, waiting, live) : null;
  }

  agyListening(id: string): boolean {
    return this.lockedByOther(agyLock(id), null, AGY_STALE_MS);
  }

  /** An MCP connection alone can read the board but can't start a turn. */
  private unwakeable(handle: string): boolean {
    const live = this.liveSessions().filter((s) => s.handle === handle);
    return live.length > 0 && live.every((s) => s.harness === 'antigravity' && !this.agyListening(s.session_id));
  }

  /**
   * Whether an offline handle's latest session is DeepSeek Harness's: a running
   * dsh loads the session to deliver a mention (see dsh/plugin.ts), so "they'll
   * see it when they next start" would undersell it (the user, live).
   */
  private loadable(handle: string): boolean {
    const latest = this.sessions()
      .filter((s) => s.handle === handle)
      .sort((a, b) => b.updated - a.updated)[0];
    return latest?.harness === 'dsh';
  }

  private heldByOther(handle: string, sessionId: string): boolean {
    return this.liveSessions().some((s) => s.handle === handle && s.session_id !== sessionId);
  }

  /** Whether a session's handle is its model's (or a numbered one of it), not one set with BOARD_AGENT. */
  private modelHandled(s: SessionRow): s is SessionRow & { model: string } {
    return !s.pinned && !!s.model && ofMappedHandle(s.handle, this.handleMap.handleFor(s.model));
  }

  /**
   * Settles which handle a session holds, once a presence or model change is
   * complete (sol's design review, open-design-sol-2026-10-20.md). Every adapter
   * ends its transition with this rather than picking among separate steps, which
   * is how a numbered session came to keep its mentions after its base handle
   * freed (opus review, P2-3 and P2-5). In order:
   *
   * 1. A numbered handle the board made up (glm-2) moves to its model's own
   *    handle once no other live session on the board holds that, with its
   *    unread mentions: on a resume, after a quiet peer that ran beside it was
   *    retired (argon's review #3), or once a provisional session left.
   * 2. A handle no other live session holds is kept.
   * 3. Otherwise (another took it while this one was away) it gets a free one:
   *    its model's handle if free, else a numbered one.
   *
   * It never takes a handle from a live session: retiring one is the adapter's
   * decision. Nor does a session that isn't live take one: adapters settle
   * from their polls too (argon's review of e517965..bc1b329, R2), and one
   * restarting settles again once it is back. Handles set with BOARD_AGENT are
   * left alone, unless another live session took one meanwhile: then it gives
   * way as on joining (see overrideHeld), whichever way it came back
   * (registerSession, restartSession, a hook setting it idle) (sol's
   * verification of the fixes, R2). Returns the handle.
   */
  settleHandle(sessionId: string): string {
    return this.tx(() => {
      const s = this.session(sessionId);
      if (s?.pinned && this.isLive(s) && this.heldByOther(s.handle, sessionId)) {
        const next = this.overrideHeld(sessionId, s.handle, s.model);
        // On the roster, as on joining, so it can be mentioned (sol's verification of b90b06b, V2).
        if (next.pinned) this.db.prepare("INSERT OR IGNORE INTO handles (handle, model, kind) VALUES (?, ?, 'agent')").run(next.handle, s.model);
        this.startInbox(next.handle);
        this.db.prepare('UPDATE sessions SET handle = ?, pinned = ?, updated = ? WHERE session_id = ?').run(next.handle, next.pinned ? 1 : 0, this.now(), sessionId);
        return next.handle;
      }
      if (!s || !this.modelHandled(s) || !this.isLive(s)) return s?.handle ?? '';
      const base = this.handleMap.handleFor(s.model);
      const shared = this.heldByOther(s.handle, sessionId);
      if (this.isNumberedHandle(s.handle) && !this.heldByOther(base, sessionId)) {
        const used = !!s.known || (!shared && this.mentionsPending(s.handle) > 0) || this.usedSince(s.handle, s.joined ?? s.started);
        if (shared) this.startInbox(base);
        this.db.prepare('UPDATE sessions SET handle = ?, updated = ? WHERE session_id = ?').run(base, this.now(), sessionId);
        if (!shared) {
          this.moveInbox(s.handle, base);
          // The same conversation: requests it read as the numbered handle are
          // answered by its replies as the base one (/waiting).
          this.recordNameMove(s.handle, base);
        }
        // Who took over which conversation: the old handle is free for a new session (the user's wording).
        if (used) this.announce(sessionId, `${base} took over ${s.handle}'s ${harnessName(s.harness)} session (the handle was free again).`);
        return base;
      }
      if (!shared) {
        // A live session always has an inbox, even on a handle whose inbox moved away while it was offline.
        this.startInbox(s.handle);
        return s.handle;
      }
      const next = this.handleForModel(s.model, sessionId);
      this.startInbox(next);
      this.db.prepare('UPDATE sessions SET handle = ?, updated = ? WHERE session_id = ?').run(next, this.now(), sessionId);
      return next;
    });
  }

  /**
   * A board server's stand-in session (board_join's, before the harness said
   * which session it serves) goes once the real one is known: that one settles
   * its handle and gets what the stand-in left on its own. A BOARD_AGENT handle
   * (`override`) it takes first, once the stand-in no longer holds it, so what the
   * stand-in left there stays there (argon's review of c9401ec..02f40bd, R1).
   * Returns the handle, or null when there was no stand-in.
   */
  replaceStandIn(standInId: string, sessionId: string, override: string | null = null): string | null {
    return this.tx(() => {
      const standIn = this.takeStandIn(standInId);
      if (!standIn) return null;
      if (override) this.takeHandle(sessionId, override);
      return this.inheritStandIn(sessionId, standIn) || null;
    });
  }

  /**
   * Deletes a stand-in session, returning its row and the claims on its handle
   * for inheritStandIn, in the same transaction. The claims are kept from before
   * anything settles a session onto that handle, which replaces the claims there
   * (an ended session's, as a rule): these are the conversation's own (sol's
   * review of 414023f, R2, and verification of 0b60b76). Only those made while it
   * stood in: older ones are an ended session's (argon's review of c9401ec..02f40bd, R2).
   */
  takeStandIn(standInId: string): StandIn | null {
    return this.tx(() => {
      const row = this.session(standInId);
      if (!row) return null;
      const claims = this.db
        .prepare('SELECT path, note, since FROM claims WHERE handle = ? AND since >= ?')
        .all(row.handle, row.joined ?? row.started) as StandIn['claims'];
      // A grant is for one session and never moves to another by itself. Say
      // that it ended rather than let it vanish while the chat carries on.
      if (isAdmin(this, standInId)) {
        this.system(`@user @${row.handle}'s admin grant was for its temporary board connection, which its chat has now replaced. Use /admin @${row.handle} to grant it again.`, 'general', ['user']);
      }
      this.deleteSession(standInId);
      return { row, claims };
    });
  }

  /**
   * After takeStandIn: the session the stand-in stood in for settles its handle
   * (taking its model's back when the stand-in held that), and the unread
   * mentions, read positions, channels and claims the stand-in left on its handle
   * go to it, the same conversation: a reply to the stand-in would otherwise wake
   * nobody, and later a new session given that handle (opus's full review of
   * c9401ec, O1). Not when another live session holds the handle, whose inbox it
   * is too; an offline one's leftovers there were the stand-in's while it held it
   * (sol's review of 414023f, R1), unless the stand-in never used the handle
   * while an ended session had it too: as in takeHandle, those are that one's
   * (argon's review of c9401ec..02f40bd, R2). Returns the session's handle.
   */
  inheritStandIn(sessionId: string, standIn: StandIn): string {
    return this.tx(() => {
      const { row, claims } = standIn;
      const handle = this.settleHandle(sessionId);
      const s = this.session(sessionId);
      if (!s) return handle;
      if (s.handle !== row.handle) {
        // Not reached while one live session holds a handle (the stand-in held this
        // one); should two ever, its claims stay with that inbox too (deepseek's
        // review of c9401ec..247070f, N1).
        if (this.heldByOther(row.handle, sessionId)) return s.handle;
        const since = row.joined ?? row.started;
        const others = this.sessions().some((o) => o.session_id !== sessionId && o.handle === row.handle);
        const read = !!this.db.prepare('SELECT 1 FROM receipts WHERE handle = ? AND read_at >= ? LIMIT 1').get(row.handle, since);
        const used = this.usedSince(row.handle, since);
        if (others && !read && !row.known && !used && !claims.length) return s.handle;
        this.moveInbox(row.handle, s.handle, false);
        if (used) this.announce(sessionId, `${s.handle} took over ${row.handle}'s ${harnessName(s.harness)} session (its harness registered it).`);
      }
      // Its own claims, made while it stood in; older ones there stay an ended session's.
      const add = this.db.prepare('INSERT OR IGNORE INTO claims (handle, path, note, since) VALUES (?, ?, ?, ?)');
      const drop = this.db.prepare('DELETE FROM claims WHERE handle = ? AND path = ?');
      for (const c of claims) {
        add.run(s.handle, c.path, c.note, c.since);
        if (s.handle !== row.handle) drop.run(row.handle, c.path);
      }
      return s.handle;
    });
  }

  /**
   * Picks the handle a session should hold for `model`: the mapped handle, or a
   * numbered suffix (`opus-2`) when another live session already holds it.
   */
  private handleForModel(model: string, sessionId: string): string {
    const base = this.handleMap.handleFor(model);
    const owned = this.ownedElsewhere(normalizeModel(model), sessionId);
    let handle = base;
    for (let n = 2; this.heldByOther(handle, sessionId) || (handle !== base && owned(handle)); n++) handle = numberedHandle(base, n);
    if (handle !== base) {
      this.db.prepare("INSERT OR IGNORE INTO handles (handle, model, kind) VALUES (?, ?, 'agent')").run(handle, normalizeModel(model));
    }
    return handle;
  }

  /**
   * Whether a handle is someone else's, online or not, for a numbered one made
   * up for a session of model `id` (null: none known): another model's mapped
   * handle (the human may map one to astra-2), a human's, an agent of another
   * model's, or one set with BOARD_AGENT. Its inbox would come with it (sol's
   * final review, F2; for a session without a model, sol's verification, R1).
   * A row without a model (a BOARD_AGENT one's) is no model's to reuse (argon's
   * review of afcd135..e642aa4, R1), and a session without a model reuses no row:
   * nothing says two such are one owner (sol's review of e642aa4..329cccc, F1).
   */
  private ownedElsewhere(id: string | null, sessionId: string): (h: string) => boolean {
    this.syncRoster();
    const map = this.handleMap.read();
    return (h) =>
      Object.entries(map).some(([m, v]) => v === h && m !== id) ||
      !!this.db.prepare("SELECT 1 FROM handles WHERE handle = ? AND (kind <> 'agent' OR ? IS NULL OR model IS NULL OR model <> ?)").get(h, id, id) ||
      !!this.db.prepare('SELECT 1 FROM sessions WHERE handle = ? AND pinned = 1 AND session_id <> ?').get(h, sessionId);
  }

  /**
   * The handle for a session asking for `asked` (BOARD_AGENT) while another live
   * session holds it, as when two windows inherit one BOARD_AGENT: never two
   * live sessions on one inbox. As takeHandle, its model's handle instead
   * (unpinned, so it settles like any other), or without a model a numbered one
   * of it (sol's and opus's final reviews, F3 and F4).
   */
  private overrideHeld(sessionId: string, asked: string, model: string | null): { handle: string; pinned: boolean } {
    if (model) return { handle: this.handleForModel(model, sessionId), pinned: false };
    const owned = this.ownedElsewhere(null, sessionId);
    let handle = asked;
    for (let n = 2; this.heldByOther(handle, sessionId) || (handle !== asked && owned(handle)); n++) handle = numberedHandle(asked, n);
    return { handle, pinned: true };
  }

  /**
   * Registers or refreshes a harness session. Identity comes from `handle` (an
   * explicit override) or `model`. Returns the session as stored.
   */
  registerSession(input: {
    sessionId: string;
    harness: string;
    model?: string | null;
    handle?: string | null;
    cwd?: string | null;
    harnessPid?: number | null;
    /** When the harness process started, if known (our own process's always is). */
    harnessStarted?: number | null;
    mcpPid?: number | null;
    state?: string;
    provider?: string | null;
  }): SessionRow {
    return this.tx(() => {
      checkAccess(this, input.sessionId, input.model, input.handle);
      const existing = this.session(input.sessionId);
      if ((input.state ?? 'idle') !== 'offline') this.setMeta(codexEndKey(input.sessionId), null); // back, as in setSessionState
      // Its BOARD_AGENT, once no other live session holds it: also one that gave
      // way to another window, or ran without it before (argon's review of afcd135..e642aa4, R2).
      if (existing && input.handle) this.takeHandle(input.sessionId, input.handle);
      if (existing && input.model && !input.handle) {
        this.setSessionModel(input.sessionId, input.model);
      }
      let handle = existing?.handle;
      let pinned = !!input.handle;
      if (!existing) {
        const asked = input.handle?.toLowerCase();
        if (asked && (!HANDLE_RE.test(asked) || RESERVED.has(asked))) throw new BoardError(`"${input.handle}" can't be used as an agent handle.`);
        if (asked && this.heldByOther(asked, input.sessionId)) {
          ({ handle, pinned } = this.overrideHeld(input.sessionId, asked, input.model ?? null));
        } else if (asked) {
          handle = asked;
        } else if (input.model) {
          handle = this.handleForModel(input.model, input.sessionId);
        } else {
          throw new BoardError('A session needs a model or a handle.');
        }
        if (pinned) this.db.prepare("INSERT OR IGNORE INTO handles (handle, model, kind) VALUES (?, ?, 'agent')").run(handle!, input.model ? normalizeModel(input.model) : null);
        this.startInbox(handle!);
      }
      const t = this.now();
      // Keep a linked MCP server only while it is alive: a dead pid left by an
      // ungraceful exit would otherwise hide a resumed session (review #3).
      const keepMcp = !input.mcpPid && !!existing && this.mcpAlive(existing) && sameHarness(existing.harness_pid, input.harnessPid ?? null);
      this.db
        .prepare(
          `INSERT INTO sessions (session_id, handle, harness, model, state, cwd, harness_pid, mcp_pid, started, updated, provider, harness_proc, mcp_proc, pinned, joined)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(session_id) DO UPDATE SET
             harness = excluded.harness,
             model = COALESCE(excluded.model, sessions.model),
             provider = COALESCE(excluded.provider, sessions.provider),
             state = excluded.state,
             cwd = COALESCE(excluded.cwd, sessions.cwd),
             harness_proc = CASE WHEN excluded.harness_pid IS NULL THEN sessions.harness_proc ELSE excluded.harness_proc END,
             harness_pid = COALESCE(excluded.harness_pid, sessions.harness_pid),
             mcp_pid = excluded.mcp_pid,
             mcp_proc = excluded.mcp_proc,
             joined = COALESCE(sessions.joined, sessions.started),
             updated = excluded.updated`,
        )
        .run(
          input.sessionId,
          handle!,
          input.harness,
          input.model ? normalizeModel(input.model) : null,
          input.state ?? existing?.state ?? 'unknown',
          input.cwd ?? null,
          input.harnessPid ?? null,
          keepMcp ? existing!.mcp_pid : (input.mcpPid ?? null),
          existing?.started ?? t,
          t,
          input.provider ?? null,
          procOf(input.harnessPid, input.harnessStarted),
          keepMcp ? (existing!.mcp_proc ?? null) : procOf(input.mcpPid),
          // Only a new session's: an existing one keeps what it was given (see setSessionModel).
          pinned ? 1 : 0,
          t, // joined: kept by an existing row (not in the update)
        );
      // A resumed session's handle may have been taken, or a base one freed
      // (argon's review #2), and so may a live one's that registers again: a
      // Claude SessionStart left astra-2 with astra free (sol's allocator review, G1).
      if (existing) {
        this.settleHandle(input.sessionId);
        // Back on a handle whose inbox moved away meanwhile (argon's review of bbe7676, R2): a fresh one.
        this.startInbox(this.session(input.sessionId)!.handle);
      }
      return this.session(input.sessionId)!;
    });
  }

  /**
   * A handle joining for the first time starts with the history read, as on
   * joining a chat server: otherwise its first board_read pages through old
   * messages before reaching the mention that woke it. Mentions waiting for it
   * stay unread (read returns undelivered mentions behind the cursor), and the
   * history is one board_read with unread_only false away.
   */
  startInbox(handle: string): void {
    // An inbox always has a cursor in every channel (at 0 in one with no messages
    // yet), so cursors alone say whether it exists. A session row proves nothing:
    // an old offline one keeps the handle after its cursors moved on with a model
    // switch (sol's review of 6b5356e, R2).
    const seen = this.db.prepare('SELECT 1 FROM cursors WHERE handle = ? LIMIT 1').get(handle);
    if (seen) return;
    this.db
      .prepare(
        `INSERT INTO cursors (handle, channel, last_read_id)
         SELECT ?, c.name, COALESCE((SELECT MAX(m.id) FROM messages m WHERE m.channel = c.name), 0) FROM channels c`,
      )
      .run(handle);
  }

  setSessionProvider(sessionId: string, provider: string | null): void {
    this.db.prepare('UPDATE sessions SET provider = ? WHERE session_id = ?').run(provider, sessionId);
  }

  setSessionState(sessionId: string, state: string): void {
    this.db.prepare('UPDATE sessions SET state = ?, updated = ? WHERE session_id = ?').run(state, this.now(), sessionId);
    // Back: why it last ended no longer applies (argon's review of a26e99e..4869e8c, R1).
    if (state !== 'offline') this.setMeta(codexEndKey(sessionId), null);
  }

  /**
   * Moves a handle's unread mentions, read positions and channels to another handle. The
   * destination keeps its own unread mentions: `read` returns every undelivered
   * mention even behind the cursor, so taking the newer cursor strands nothing.
   */
  private moveInbox(from: string, to: string, moveClaims = true): void {
    const unread = "status IN ('pending', 'sent', 'suppressed', 'failed')";
    const moving = `SELECT message_id FROM deliveries WHERE handle = $from AND ${unread}`;
    // Which mentions each wake stands for travels with it, so an edit that drops
    // one cancels the wake only once none is left (astra's edit review R2). Make
    // both sides' origins explicit before the rows merge, then carry them over.
    this.db
      .prepare(
        `INSERT OR IGNORE INTO delivery_origins (message_id, handle, mentioned)
         SELECT d.message_id, d.handle, COALESCE(d.mentioned, ${IMPLICIT_ORIGIN}) FROM deliveries d
         WHERE d.handle IN ($from, $to) AND d.message_id IN (${moving})
           AND NOT EXISTS (SELECT 1 FROM delivery_origins o WHERE o.message_id = d.message_id AND o.handle = d.handle)`,
      )
      .run({ $from: from, $to: to });
    this.db
      .prepare(
        `INSERT OR IGNORE INTO delivery_origins (message_id, handle, mentioned)
         SELECT message_id, $to, mentioned FROM delivery_origins WHERE handle = $from AND message_id IN (${moving})`,
      )
      .run({ $from: from, $to: to });
    // A wake in flight that merges into the destination's row for the same message
    // takes it over, unless the destination's own wake was claimed later: the
    // newest attempt is the one whose failure gives the mention back (sol's
    // project review R1). An older claim's late failure then finds nothing. A sent
    // wake keeps its claim time through every move, so that comparison holds
    // across successive handoffs (R4).
    this.db
      .prepare(
        `UPDATE deliveries AS d SET status = 'sent', via = s.via, attempts = MAX(d.attempts, s.attempts), claim = s.claim, updated = s.updated
         FROM deliveries AS s
         WHERE d.handle = $to AND s.handle = $from AND s.message_id = d.message_id
           AND s.status = 'sent' AND (d.status = 'pending' OR (d.status = 'sent' AND s.updated >= d.updated))`,
      )
      .run({ $from: from, $to: to });
    // Likewise a wake, waiting or in flight, merging into a mention the policy
    // suppressed for the destination: the conversation was cleared to be woken.
    this.db
      .prepare(
        `UPDATE deliveries AS d SET status = s.status, via = s.via, attempts = s.attempts, claim = s.claim, updated = s.updated
         FROM deliveries AS s
         WHERE d.handle = $to AND s.handle = $from AND s.message_id = d.message_id
           AND s.status IN ('pending', 'sent') AND d.status = 'suppressed'`,
      )
      .run({ $from: from, $to: to });
    this.db
      .prepare(
        `INSERT OR IGNORE INTO deliveries (message_id, handle, status, via, attempts, claim, updated)
         SELECT message_id, ?, status, via, attempts, claim, CASE WHEN status = 'sent' THEN updated ELSE ? END FROM deliveries
         WHERE handle = ? AND ${unread}`,
      )
      .run(to, this.now(), from);
    this.db.prepare(`DELETE FROM delivery_origins WHERE handle = $from AND message_id IN (${moving})`).run({ $from: from });
    this.db.prepare(`DELETE FROM deliveries WHERE handle = ? AND ${unread}`).run(from);
    // What it wrote under `from` it has read: past the cursor (a reply between
    // two mentions), those would come back unread under `to` (argon's review of bbe7676, R1).
    this.db
      .prepare(
        `INSERT OR IGNORE INTO receipts (message_id, handle, read_at, rev)
         SELECT id, ?, ts, rev FROM messages WHERE author = ? AND id > COALESCE((SELECT MIN(last_read_id) FROM cursors WHERE handle = ?), 0)`,
      )
      .run(to, from, from);
    this.db
      .prepare(
        `INSERT INTO cursors (handle, channel, last_read_id)
         SELECT ?, channel, last_read_id FROM cursors WHERE handle = ?
         ON CONFLICT(handle, channel) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
      )
      .run(to, from);
    // Moved, not copied: a later session given the old handle starts fresh
    // rather than inherit this conversation's read position (deepseek's project review #5).
    this.db.prepare('DELETE FROM cursors WHERE handle = ?').run(from);
    // Channels move rather than copy: the old handle keeping them would bring a
    // channel this session left back the moment it switched to that model again
    // (astra's channel review #1). Callers only move an inbox nobody else holds.
    this.db
      .prepare('INSERT OR IGNORE INTO channel_members (channel, handle, joined) SELECT channel, ?, joined FROM channel_members WHERE handle = ?')
      .run(to, from);
    this.db.prepare('DELETE FROM channel_members WHERE handle = ?').run(from);
    // Its claims too: the work goes on under the new handle. Claims already on
    // it are an ended session's, and would come back to life as this one's
    // (argon's review of 798479c, R2). Unless the caller moves claims itself (moveClaims false).
    if (moveClaims) {
      this.db.prepare('DELETE FROM claims WHERE handle = ?').run(to);
      this.db.prepare('INSERT OR IGNORE INTO claims (handle, path, note, since) SELECT ?, path, note, since FROM claims WHERE handle = ?').run(to, from);
      this.db.prepare('DELETE FROM claims WHERE handle = ?').run(from);
    }
    // What the conversation has read, it has read under its new handle too.
    // One the new handle has already: the earliest showing, and the latest version
    // shown to either (astra's verification of 91147a6, 2: a round trip between models).
    this.db
      .prepare(
        `INSERT INTO receipts (message_id, handle, read_at, rev) SELECT message_id, ?, read_at, rev FROM receipts WHERE handle = ? AND true
         ON CONFLICT(message_id, handle) DO UPDATE SET read_at = MIN(receipts.read_at, excluded.read_at),
           rev = CASE WHEN excluded.rev IS NULL THEN receipts.rev WHEN receipts.rev IS NULL THEN excluded.rev ELSE MAX(receipts.rev, excluded.rev) END`,
      )
      .run(to, from);
    // Its role and a role offered to it go with it, unless the new handle has its
    // own (which stays, as the old one's stays there); and the offers it made and
    // roles it set are answered and credited under the new handle (argon's review
    // of the roles feature, R1).
    for (const table of ['roles', 'role_offers']) this.db.prepare(`UPDATE OR IGNORE ${table} SET handle = ? WHERE handle = ?`).run(to, from);
    this.db.prepare('UPDATE role_offers SET offered_by = ? WHERE offered_by = ?').run(to, from);
    // Not the old handle's own role, which stayed there: it set that as itself (argon's verification of bf58d7b, R1a).
    this.db.prepare('UPDATE roles SET set_by = ? WHERE set_by = ? AND handle <> ?').run(to, from, from);
    // An offer it made to the handle it moved to is one to itself now: moot.
    this.db.prepare('DELETE FROM role_offers WHERE handle = offered_by').run();
    // A numbered handle nobody holds any more is hidden and never answers: what
    // stayed on it (the new handle had its own) goes.
    if (this.isNumberedHandle(from) && !this.sessions().some((s) => s.handle === from)) {
      for (const table of ['roles', 'role_offers']) this.db.prepare(`DELETE FROM ${table} WHERE handle = ?`).run(from);
    }
  }

  /**
   * Records a model for a session and moves it to that model's handle when it
   * differs: a model switch, or a rename in handles.json. The session's unread
   * mentions and read positions move with it (it is the same conversation),
   * unless another live session still holds the old handle.
   */
  /**
   * Whether a session used `handle` since it started (`since`): it posted under
   * it, or someone mentioned it. A handle change is announced only then, or when
   * unread mentions move with it (sent before a resume, say: argon's review of
   * ee2abfc), to tell whoever was talking to it where it went. One never used has
   * nobody to tell: a new Pi session switching models before its first message
   * got "argon is now fable" for a name nobody had seen (the user, live).
   */
  private usedSince(handle: string, since: number): boolean {
    return !!this.db
      .prepare(
        `SELECT 1 FROM messages WHERE ts >= ? AND kind != 'system'
           AND (author = ? OR EXISTS (SELECT 1 FROM json_each(messages.mentions) WHERE value = ?)) LIMIT 1`,
      )
      .get(since, handle, handle);
  }

  /** Announces a session's handle change; the session is known to the room from then on. */
  private announce(sessionId: string, body: string): void {
    this.system(body);
    this.db.prepare('UPDATE sessions SET known = 1 WHERE session_id = ?').run(sessionId);
  }

  /**
   * Gives a session a handle set with BOARD_AGENT, pinned, when it registered
   * first under its model's (a Codex thread's hooks don't see the board server's
   * environment). Not while another live session holds it. Its inbox goes with
   * it when nothing else holds the old handle, as on a model switch. Returns
   * whether the session now has the handle (sonnet's review of 22a591f..031b369, 2).
   */
  takeHandle(sessionId: string, handle: string): boolean {
    return this.tx(() => {
      const s = this.session(sessionId);
      const to = handle.toLowerCase();
      if (!s) return false;
      checkAccess(this, sessionId, s.model, to);
      if (s.handle === to) {
        this.pinHandle(sessionId, to);
        return true;
      }
      if (!HANDLE_RE.test(to) || RESERVED.has(to) || this.heldByOther(to, sessionId)) return false;
      this.db.prepare("INSERT OR IGNORE INTO handles (handle, model, kind) VALUES (?, ?, 'agent')").run(to, s.model);
      // As on a model switch: its inbox goes with it unless another session's,
      // an earlier one on the handle not counting once this one used it (argon's
      // review of ac472e5..a8c2708, R4).
      const others = this.sessions().some((o) => o.session_id !== sessionId && o.handle === s.handle);
      const read = !!this.db.prepare('SELECT 1 FROM receipts WHERE handle = ? AND read_at >= ? LIMIT 1').get(s.handle, s.joined ?? s.started);
      const moving = !this.heldByOther(s.handle, sessionId) && (!others || read || !!s.known || this.usedSince(s.handle, s.joined ?? s.started));
      if (!moving) this.startInbox(to);
      this.db.prepare('UPDATE sessions SET handle = ?, pinned = 1, updated = ? WHERE session_id = ?').run(to, this.now(), sessionId);
      if (moving) this.moveInbox(s.handle, to);
      return true;
    });
  }

  /**
   * A live session's BOARD_AGENT handle once no other live session holds it:
   * one that gave way to another window takes it when that one goes, while
   * idle, not only at its next hook or tool call. Every harness's board server
   * calls it from its timer (argon's review of afcd135..e642aa4, R2; deepseek's
   * catch-up review of ac472e5, C1). Looked at without the write lock first, as
   * it runs every few seconds. Returns whether the session holds it.
   */
  reclaimOverride(sessionId: string, handle: string): boolean {
    const want = handle.toLowerCase();
    const s = this.session(sessionId);
    if (!s || !this.isLive(s)) return false;
    if (s.handle === want) return true;
    if (this.liveSessions().some((o) => o.handle === want)) return false;
    return this.takeHandle(sessionId, want);
  }

  /**
   * Pins a session's handle as given by hand (BOARD_AGENT), if the session still
   * holds `handle`. Harnesses call it whenever BOARD_AGENT is set, so a session
   * registered before pins were kept gets one before its next model report
   * (sol's verification of d714429, G1). One whose handle has since changed is
   * left alone: nothing says that one was set by hand.
   */
  pinHandle(sessionId: string, handle: string): void {
    this.db.prepare('UPDATE sessions SET pinned = 1 WHERE session_id = ? AND handle = ? AND pinned = 0').run(sessionId, handle.toLowerCase());
  }

  setSessionModel(sessionId: string, model: string): { handle: string; previous: string | null } {
    return this.tx(() => {
      const s = this.session(sessionId);
      if (!s) throw new BoardError(`Unknown session ${sessionId}.`);
      const id = normalizeModel(model);
      checkAccess(this, sessionId, id);
      // A handle set with BOARD_AGENT stays whatever model the session reports (argon's review of e517965..bc1b329, R1).
      if (s.pinned) {
        if (s.model !== id) this.db.prepare('UPDATE sessions SET model = ?, updated = ? WHERE session_id = ?').run(id, this.now(), sessionId);
        return { handle: s.handle, previous: null };
      }
      const mapped = this.handleMap.handleFor(id);
      // Same model under its mapped handle (or a numbered variant like astra-2): nothing to do.
      if (s.model === id && ofMappedHandle(s.handle, mapped)) return { handle: s.handle, previous: null };
      // A Codex thread switching models takes the new handle from abandoned
      // threads first, as a new thread does, rather than end up numbered (argon's review #3).
      if (s.harness === 'codex') this.supersedeLocked(sessionId, 'codex', mapped, s.cwd);
      const next = this.handleForModel(id, sessionId);
      // The inbox goes with the conversation using it. One that never used its
      // handle leaves the inbox to another session holding it, an offline one
      // included: a new Pi session on argon switching to fable before its first
      // message took the inbox of the argon session it would resume (argon's review of bbe7676, R2).
      // A known one takes it back too: a mention it brought to astra goes back to sol with it (sol's review of e92f55a, N1).
      const others = this.sessions().some((o) => o.session_id !== sessionId && o.handle === s.handle);
      const read = !!this.db.prepare('SELECT 1 FROM receipts WHERE handle = ? AND read_at >= ? LIMIT 1').get(s.handle, s.joined ?? s.started);
      const moving = next !== s.handle && !this.heldByOther(s.handle, sessionId) && (!others || read || !!s.known || this.usedSince(s.handle, s.joined ?? s.started));
      // A new handle whose inbox doesn't come from this one starts at the latest
      // message, as on registering; done before this session holds it, since
      // startInbox leaves a handle with a session alone.
      if (next !== s.handle && !moving) this.startInbox(next);
      this.db.prepare('UPDATE sessions SET model = ?, handle = ?, updated = ? WHERE session_id = ?').run(id, next, this.now(), sessionId);
      if (next === s.handle) return { handle: next, previous: null };
      const carried = moving && this.mentionsPending(s.handle) > 0;
      const used = !!s.known || carried || this.usedSince(s.handle, s.joined ?? s.started);
      if (moving) this.moveInbox(s.handle, next);
      // The session changed model, not the handle: @old is free for a new session,
      // and says whether what waited for it went along (the user's wording). "Was
      // switched", not by whom: Claude Code can fall back to another model itself.
      const went = carried ? `; ${s.handle}'s unread mentions went with it` : '';
      if (used) this.announce(sessionId, `${next} took over ${s.handle}'s ${harnessName(s.harness)} session (its model was switched to ${id})${went}.`);
      return { handle: next, previous: s.handle };
    });
  }

  /**
   * A numbered handle (astra-2) that isn't in handles.json: one the board made
   * up so two sessions of a model wouldn't share an inbox. A new Codex window
   * gets one while a closed one still looks live (Codex takes up to a minute to
   * report it). It is only hidden from the roster once unused (see who), never
   * deleted: the loop breaker and rate limit count past pings through its
   * handle row and deliveries (lifecycle review #1).
   */
  isNumberedHandle(handle: string): boolean {
    return /-\d+$/.test(handle) && !Object.values(this.handleMap.read()).includes(handle);
  }

  /**
   * Renames a model's handle (`board handles set`): updates handles.json, moves
   * the model's sessions and their unread mentions to the new handle, and drops
   * the old handle from the roster so nobody can mention a name nobody answers to.
   */
  renameModelHandle(model: string, handle: string): { from: string | null; to: string } {
    // The check and the handles.json write happen under the board's write lock,
    // like every other change to the file (kimi review #4).
    return this.tx(() => {
      const id = normalizeModel(model);
      const from = this.handleMap.read()[id] ?? null;
      const to = handle.toLowerCase();
      // A rename must never land on a handle that exists already: its sessions
      // would share one inbox and read each other's mentions. That includes a
      // numbered handle of the same model, like astra-2 (review R2).
      const owner = Object.entries(this.handleMap.read()).find(([m, h]) => h === to && m !== id);
      const holder = this.handle(to);
      if (to !== from && (owner || holder || this.sessions().some((x) => x.handle === to))) {
        throw new BoardError(`@${to} is already taken${owner ? ` by ${owner[0]}` : ''}; pick a different handle.`);
      }
      this.handleMap.set(id, handle);
      this.syncRoster();
      if (!from || from === to) return { from, to };
      const live = this.liveSessions().filter((x) => x.handle === from);
      this.moveModelSessions(id, from, to);
      if (live.length) this.system(`${from} is now ${to} (renamed in handles.json).`);
      return { from, to };
    });
  }

  /** Shared by rename and converge. The caller owns the model map update. */
  private moveModelSessions(id: string, from: string, to: string): void {
    this.db.prepare('UPDATE sessions SET handle = ? WHERE handle = ? AND model = ?').run(to, from, id);
    if (!this.sessions().some((x) => x.handle === from)) {
      this.moveInbox(from, to);
      this.db.prepare("DELETE FROM handles WHERE handle = ? AND kind = 'agent'").run(from);
      // A role belongs to the name, so it is renamed with it, with any offer to or from it.
      for (const table of ['roles', 'role_offers']) {
        this.db.prepare(`UPDATE OR IGNORE ${table} SET handle = ? WHERE handle = ?`).run(to, from);
        this.db.prepare(`DELETE FROM ${table} WHERE handle = ?`).run(from);
      }
      this.db.prepare('UPDATE role_offers SET offered_by = ? WHERE offered_by = ?').run(to, from);
      this.db.prepare('UPDATE roles SET set_by = ? WHERE set_by = ?').run(to, from); // who set a role, under its new name (sol's review of d4ff196, R1)
      // Its past pings still count toward the loop and rate budgets: the budget
      // queries take a deleted handle for an agent, and the rate limit follows
      // the author's earlier names (sol's project review #1). Messages sent
      // under `from` so far are `to`'s, even if another model takes `from` later
      // (R2). With nothing sent since an earlier rename away, that one's owner keeps them.
      this.recordNameMove(from, to);
    }
  }

  /** What was said and read under `from` so far is `to`'s (see handle_history). */
  private recordNameMove(from: string, to: string): void {
    this.db.prepare('UPDATE handle_history SET owner = ? WHERE owner = ?').run(to, from);
    this.db
      .prepare('INSERT OR IGNORE INTO handle_history (name, owner, until_id, at) SELECT ?, ?, COALESCE(MAX(id), 0), ? FROM messages')
      .run(from, to, this.now());
  }

  /**
   * Give a replacement model an offline model's name. Unlike forget followed by
   * rename, this keeps the destination inbox and membership throughout.
   */
  convergeHandles(source: string, destination?: string): MessageRow {
    return this.tx(() => {
      const map = this.handleMap.read();
      const sessions = this.sessions();
      const owner = (h: string) => {
        const row = this.handle(h);
        if (!row) throw new BoardError(`No member @${h}. Nothing was changed.`);
        if (row.kind !== 'agent') throw new BoardError(`@${h} isn't an agent. Nothing was changed.`);
        const models = Object.keys(map).filter((model) => map[model] === h);
        if (sessions.some((s) => s.handle === h && s.pinned)) {
          throw new BoardError(`@${h} is pinned with BOARD_AGENT. Change the override first. Nothing was changed.`);
        }
        if (models.length !== 1 || !HANDLE_RE.test(h) || RESERVED.has(h)) {
          throw new BoardError(`@${h} must be the permanent handle of exactly one model. Check /handles. Nothing was changed.`);
        }
        const model = models[0];
        if (row.model !== model || sessions.some((s) => s.handle === h && s.model !== model)) {
          throw new BoardError(`@${h} has conflicting model identities. Nothing was changed.`);
        }
        return model;
      };
      const from = source.trim().replace(/^@/, '').toLowerCase();
      const model = owner(from);
      let to = destination?.trim().replace(/^@/, '').toLowerCase();
      if (to === undefined) {
        // Match the allocator's suffix on the model's own base. An intrinsic
        // digit (o3), or a second session (astra-2), is not an upgrade suffix.
        const base = deriveHandle(model);
        const suffix = from.slice(base.length);
        if (!from.startsWith(base) || !/^(?:[2-9]|[1-9]\d+)$/.test(suffix)) {
          throw new BoardError(`Cannot infer the old handle for @${from}. Specify both handles, e.g. /converge @astra2 @astra.`);
        }
        to = base;
      }
      if (from === to) throw new BoardError('Choose two different model handles. Nothing was changed.');
      const retired = owner(to);
      if (isBanned(this, null, model, from)) throw new BoardError(`@${from} is banned. Lift its ban with /unban first. Nothing was changed.`);
      if (isBanned(this, null, retired, to)) throw new BoardError(`@${to} is banned. Lift its ban with /unban first. Nothing was changed.`);
      const online = sessions.find((s) => (s.handle === to || s.model === retired) && this.isLive(s));
      if (online) throw new BoardError(`@${online.handle} is online. End the old model's session first. Nothing was changed.`);

      const a = this.role(from), b = this.role(to);
      if (a && b && a.role !== b.role) {
        throw new BoardError(`@${from} and @${to} have different roles. Clear one with /role @handle --clear first. Nothing was changed.`);
      }
      // An offer between the two names would become an offer to oneself.
      this.db.prepare('DELETE FROM role_offers WHERE (handle = ? AND offered_by = ?) OR (handle = ? AND offered_by = ?)').run(from, to, to, from);
      if (this.roleOffer(from) && this.roleOffer(to)) {
        throw new BoardError(`@${from} and @${to} both have pending role offers. Resolve one first. Nothing was changed.`);
      }
      for (const s of sessions) if (s.handle === to) this.deleteSession(s.session_id);
      this.db.prepare('UPDATE handles SET model = ? WHERE handle = ?').run(model, to);
      // The old agent may have read a message before an edit mentioned its
      // replacement. Keep the historical receipt, but let the unread delivery
      // win the shared slot. A failed wake must not swallow a pending one either.
      this.db.prepare(
        `UPDATE deliveries AS d SET status = s.status, via = s.via, attempts = s.attempts, claim = s.claim, updated = s.updated
         FROM deliveries AS s WHERE d.handle = ? AND s.handle = ? AND d.message_id = s.message_id
           AND ((d.status = 'delivered' AND s.status <> 'delivered')
             OR (d.status = 'failed' AND s.status IN ('pending', 'sent')))`,
      ).run(to, from);
      // The other way round: the replacement already read what still waits for the
      // retired model. Left unread, the merged inbox would wake it for it again.
      this.db.prepare(
        `UPDATE deliveries AS d SET status = 'delivered', via = s.via, updated = s.updated
         FROM deliveries AS s WHERE d.handle = ? AND s.handle = ? AND d.message_id = s.message_id
           AND s.status = 'delivered' AND d.status IN ('pending', 'sent', 'suppressed', 'failed')`,
      ).run(to, from);
      this.moveModelSessions(model, from, to);
      const notice = this.system(`@${from} is now @${to}. ${model} takes over from ${retired}.`);
      // A file write can't be rolled back by SQLite. Do it once, last, under
      // the same write lock used by registration, forget and rename.
      delete map[retired];
      map[model] = to;
      this.handleMap.write(map);
      return notice;
    });
  }

  /**
   * Takes a stale agent off the board: its roster entry, old sessions, inbox and
   * channels, and its models' mappings in handles.json, so it comes back only if
   * one of those models joins again. Its messages stay. Not for a handle a live
   * session holds, nor the human's. All or nothing: every handle is checked
   * first, and handles.json, which a rollback can't undo, is written once, last
   * (deepseek's /forget review).
   */
  forgetHandles(handles: string[]): { handle: string; models: string[] }[] {
    const names = [...new Set(handles.map((h) => h.replace(/^@/, '').toLowerCase()))];
    return this.tx(() => {
      const mapped = new Set(Object.values(this.handleMap.read()));
      const found = names.map((h) => {
        const row = this.handle(h);
        if (row && row.kind !== 'agent') throw new BoardError(`@${h} isn't an agent; only agents can be removed. Nothing was changed.`);
        const sessions = this.sessions().filter((s) => s.handle === h);
        if (!row && !sessions.length && !mapped.has(h)) throw new BoardError(`No member @${h}. Nothing was changed.`);
        if (sessions.some((s) => this.isLive(s))) throw new BoardError(`@${h} is online; remove it once its session has ended. Nothing was changed.`);
        return { h, sessions };
      });
      for (const { h, sessions } of found) {
        for (const s of sessions) this.deleteSession(s.session_id);
        // Read state goes with it, so one joining again starts fresh.
        this.db.prepare('DELETE FROM cursors WHERE handle = ?').run(h);
        this.db.prepare('DELETE FROM receipts WHERE handle = ?').run(h);
        this.db.prepare('DELETE FROM channel_members WHERE handle = ?').run(h);
        // Mentions still waiting would wake nobody; delivered ones stay as history.
        this.db.prepare("DELETE FROM delivery_origins WHERE handle = ? AND message_id IN (SELECT message_id FROM deliveries WHERE handle = ? AND status IN ('pending', 'sent', 'suppressed', 'failed'))").run(h, h);
        this.db.prepare("DELETE FROM deliveries WHERE handle = ? AND status IN ('pending', 'sent', 'suppressed', 'failed')").run(h);
        this.db.prepare("DELETE FROM handles WHERE handle = ? AND kind = 'agent'").run(h);
        this.db.prepare('DELETE FROM claims WHERE handle = ?').run(h);
        this.db.prepare('DELETE FROM roles WHERE handle = ?').run(h);
        this.db.prepare('DELETE FROM role_offers WHERE handle = ? OR offered_by = ?').run(h, h);
      }
      const models = this.handleMap.unset(names);
      return names.map((handle) => ({ handle, models: models[handle] ?? [] }));
    });
  }

  // --- claims -------------------------------------------------------------

  /** Every claim, oldest first, with whether its holder is online. */
  claims(): (ClaimRow & { live: boolean })[] {
    const live = new Set(this.liveSessions().map((s) => s.handle));
    const rows = this.db.prepare('SELECT handle, path, note, since FROM claims ORDER BY since, handle, path').all() as unknown as ClaimRow[];
    return rows.map((r) => ({ ...r, live: live.has(r.handle) }));
  }

  /**
   * Claims `paths` for `handle` (repo-relative paths or globs). One overlapping
   * another online member's claim is refused, naming it, and nothing is claimed;
   * an offline member's overlapping claim is taken over. Returns what was taken over.
   */
  claim(handle: string, paths: string[], note: string | null): { from: string; path: string }[] {
    const want = [...new Set(paths.map(normalizeClaim).filter(Boolean))];
    if (!want.length) throw new BoardError('Name at least one path to claim, e.g. "src/waker/**".');
    return this.tx(() => {
      const others = this.claims().filter((c) => c.handle !== handle);
      // The same file checked out in two worktrees in the room is one claim (see claimRepo).
      const repos = new Map<string, { repo: string; rel: string } | null>();
      const repoOf = (p: string) => (repos.has(p) ? repos.get(p)! : repos.set(p, claimRepo(this.room.root, p)).get(p)!);
      const clash = (a: string, b: string) => claimsClash(a, b, repoOf);
      const blocked = others.filter((c) => c.live && want.some((p) => clash(p, c.path)));
      if (blocked.length) {
        const list = blocked.map((c) => `${c.path} is @${c.handle}'s${c.note ? ` (${c.note})` : ''}`).join('; ');
        throw new BoardError(`Not claimed: ${list}. Ask them, or work elsewhere. Nothing was claimed.`);
      }
      const taken = others.filter((c) => want.some((p) => clash(p, c.path)));
      const drop = this.db.prepare('DELETE FROM claims WHERE handle = ? AND path = ?');
      for (const c of taken) drop.run(c.handle, c.path);
      const add = this.db.prepare(
        'INSERT INTO claims (handle, path, note, since) VALUES (?, ?, ?, ?) ON CONFLICT(handle, path) DO UPDATE SET note = excluded.note, since = excluded.since',
      );
      // Claimed again, it dates from now: one an ended session left on the handle
      // becomes this one's (see takeStandIn; argon's review of c9401ec..02f40bd, R2).
      // One time for the whole claim: listed by time, then path, paths claimed
      // together keep one order. Per path, a millisecond clock (Linux CI)
      // listed them in the order given.
      const t = this.now();
      for (const p of want) add.run(handle, p, note, t);
      return taken.map((c) => ({ from: c.handle, path: c.path }));
    });
  }

  /** Releases `handle`'s claims on `paths`, or all of them; returns the paths released. */
  release(handle: string, paths?: string[]): string[] {
    return this.tx(() => {
      const mine = (this.db.prepare('SELECT path FROM claims WHERE handle = ? ORDER BY since, path').all(handle) as { path: string }[]).map((r) => r.path);
      // Named as claimed or not: src/core/board.ts releases src/Core/Board.ts (argon's review of 798479c, R1).
      const want = paths?.length ? paths.map(normalizeClaim).filter(Boolean) : null;
      const gone = want ? mine.filter((p) => want.some((w) => sameClaim(w, p))) : mine;
      const drop = this.db.prepare('DELETE FROM claims WHERE handle = ? AND path = ?');
      for (const p of gone) drop.run(handle, p);
      return gone;
    });
  }

  // --- roles --------------------------------------------------------------

  /** Every member's role, by handle. */
  roles(): RoleRow[] {
    return this.db.prepare('SELECT handle, role, set_by, since FROM roles ORDER BY handle').all() as unknown as RoleRow[];
  }

  role(handle: string): RoleRow | null {
    return (this.db.prepare('SELECT handle, role, set_by, since FROM roles WHERE handle = ?').get(handle.toLowerCase()) as RoleRow | undefined) ?? null;
  }

  /** The role another member offered `handle`, until it accepts or declines. */
  roleOffer(handle: string): RoleOffer | null {
    return (
      (this.db.prepare('SELECT handle, role, offered_by, message_id, since FROM role_offers WHERE handle = ?').get(handle.toLowerCase()) as RoleOffer | undefined) ?? null
    );
  }

  /** An agent's handle, or an error naming the members. */
  private agentHandle(handle: string): string {
    const h = handle.replace(/^@/, '').toLowerCase();
    const row = this.handle(h);
    if (row?.kind === 'agent') return h;
    if (row) throw new BoardError(`@${h} isn't an agent; only agents have roles.`);
    throw new BoardError(`No member @${h}. Members: ${this.handles().map((x) => '@' + x.handle).join(', ')}.`);
  }

  /** Sets an agent's role, or with null clears it. `by` is who did: the agent itself or the user. */
  setRole(handle: string, role: string | null, by: string): RoleRow | null {
    return this.tx(() => {
      const h = this.agentHandle(handle);
      const text = role === null ? null : normalizeRole(role);
      // An offer this settles goes: any, when the user decides; the same role, when
      // the agent takes it itself (argon's review of the roles feature, R3).
      const offer = this.roleOffer(h);
      if (offer && (by === 'user' || (text !== null && offer.role.toLowerCase() === text.toLowerCase()))) {
        this.db.prepare('DELETE FROM role_offers WHERE handle = ?').run(h);
      }
      if (text === null) {
        this.db.prepare('DELETE FROM roles WHERE handle = ?').run(h);
        return null;
      }
      this.db
        .prepare('INSERT INTO roles (handle, role, set_by, since) VALUES (?, ?, ?, ?) ON CONFLICT(handle) DO UPDATE SET role = excluded.role, set_by = excluded.set_by, since = excluded.since')
        .run(h, text, by, this.now());
      return this.role(h);
    });
  }

  /**
   * Records `by`'s offer of a role to another agent, replacing any earlier offer
   * to it; it takes effect only once that agent accepts. `messageId` is the post
   * that made it.
   */
  offerRole(to: string, role: string, by: string, messageId: number | null = null): RoleOffer {
    return this.tx(() => {
      const h = this.agentHandle(to);
      if (h === by) throw new BoardError('That is you: set your own role with action "set".');
      const text = normalizeRole(role);
      this.db
        .prepare(
          `INSERT INTO role_offers (handle, role, offered_by, message_id, since) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(handle) DO UPDATE SET role = excluded.role, offered_by = excluded.offered_by, message_id = excluded.message_id, since = excluded.since`,
        )
        .run(h, text, by, messageId, this.now());
      return this.roleOffer(h)!;
    });
  }

  /** Accepts (the role becomes `handle`'s) or declines the role offered to `handle`. Returns the offer. */
  answerRoleOffer(handle: string, accept: boolean): RoleOffer {
    return this.tx(() => {
      const offer = this.roleOffer(handle);
      if (!offer) throw new BoardError('Nobody has offered you a role.');
      this.db.prepare('DELETE FROM role_offers WHERE handle = ?').run(offer.handle);
      if (accept) this.setRole(offer.handle, offer.role, offer.offered_by);
      return offer;
    });
  }

  // --- processes ----------------------------------------------------------

  /**
   * Records a long-running board process (MCP server, web view, waker) and the
   * code it started with, so the board can tell when it runs older code than is
   * on disk. Forgets processes that have exited.
   */
  registerProcess(kind: string, pid: number = process.pid, code: string = startupCode()): void {
    this.tx(() => {
      for (const r of this.db.prepare('SELECT pid FROM processes').all() as { pid: number }[]) {
        if (r.pid !== pid && !pidAlive(r.pid)) this.db.prepare('DELETE FROM processes WHERE pid = ?').run(r.pid);
      }
      this.db
        .prepare(
          `INSERT INTO processes (pid, kind, code, started) VALUES (?, ?, ?, ?)
           ON CONFLICT(pid) DO UPDATE SET kind = excluded.kind, code = excluded.code, started = excluded.started`,
        )
        .run(pid, kind, code, this.now());
    });
  }

  unregisterProcess(pid: number = process.pid): void {
    this.db.prepare('DELETE FROM processes WHERE pid = ?').run(pid);
  }

  /** Live board processes running older code than is on disk now. */
  oldCodeProcesses(current: string = codeStamp()): { pid: number; kind: string; started: number }[] {
    const rows = this.db.prepare('SELECT pid, kind, code, started FROM processes ORDER BY started').all() as { pid: number; kind: string; code: string; started: number }[];
    return rows.filter((r) => r.code !== current && pidAlive(r.pid));
  }

  /**
   * Whether the process `pid` (a session's MCP server) runs older board code than
   * is on disk. One that never recorded its code started before the board kept
   * track, so it is older too. A dead or unknown pid isn't flagged.
   */
  runsOldCode(pid: number | null, current: string = codeStamp()): boolean {
    if (!pid || !pidAlive(pid)) return false;
    const row = this.db.prepare('SELECT code FROM processes WHERE pid = ?').get(pid) as { code: string } | undefined;
    return row?.code !== current;
  }

  // --- channels -----------------------------------------------------------

  channels(includeArchived = false): ChannelRow[] {
    const sql = includeArchived ? 'SELECT * FROM channels ORDER BY created' : 'SELECT * FROM channels WHERE archived = 0 ORDER BY created';
    return this.db.prepare(sql).all() as unknown as ChannelRow[];
  }

  channel(name: string): ChannelRow | null {
    return (this.db.prepare('SELECT * FROM channels WHERE name = ?').get(normalizeChannel(name)) as unknown as ChannelRow) ?? null;
  }

  createChannel(name: string, topic: string | null = null): ChannelRow {
    const n = normalizeChannel(name);
    if (!CHANNEL_RE.test(n)) throw new BoardError(`"${name}" is not a valid channel name (a-z, 0-9 and -, up to 32 characters).`);
    return this.tx(() => {
      const existing = this.channel(n);
      if (existing) {
        if (existing.archived) this.db.prepare('UPDATE channels SET archived = 0 WHERE name = ?').run(n);
        if (topic) this.db.prepare('UPDATE channels SET topic = ? WHERE name = ?').run(topic, n);
      } else {
        this.db.prepare('INSERT INTO channels (name, topic, created) VALUES (?, ?, ?)').run(n, topic, this.now());
      }
      return this.channel(n)!;
    });
  }

  archiveChannel(name: string): void {
    const n = normalizeChannel(name);
    if (n === 'general') throw new BoardError('#general cannot be archived.');
    const r = this.db.prepare('UPDATE channels SET archived = 1 WHERE name = ?').run(n);
    if (r.changes === 0) throw new BoardError(`No channel #${n}.`);
  }

  setTopic(name: string, topic: string | null): ChannelRow {
    const n = normalizeChannel(name);
    const r = this.db.prepare('UPDATE channels SET topic = ? WHERE name = ?').run(topic?.trim() || null, n);
    if (r.changes === 0) throw new BoardError(`No channel #${n}.`);
    return this.channel(n)!;
  }

  /**
   * Members of a channel, by handle. Everyone is always in #general; elsewhere
   * a handle sees the channel's messages as unread only while it is a member.
   * Mentions reach a handle wherever they are posted, member or not.
   */
  channelMembers(name: string): string[] {
    const n = normalizeChannel(name);
    if (n === 'general') return this.handles().map((h) => h.handle);
    return (this.db.prepare('SELECT handle FROM channel_members WHERE channel = ? ORDER BY handle').all(n) as { handle: string }[]).map((r) => r.handle);
  }

  isMember(handle: string, channel: string): boolean {
    const n = normalizeChannel(channel);
    return n === 'general' || !!this.db.prepare('SELECT 1 FROM channel_members WHERE channel = ? AND handle = ?').get(n, handle);
  }

  /**
   * Adds a handle to a channel. Its read position starts at the channel's latest
   * message, as on joining a chat channel: the history is there to read, but it
   * isn't dumped on the newcomer as unread. Returns false if it was a member already.
   */
  joinChannel(handle: string, channel: string): boolean {
    const n = normalizeChannel(channel);
    return this.tx(() => {
      const ch = this.channel(n);
      if (!ch) throw new BoardError(`No channel #${n}. Open channels: ${this.openChannelList()}.`);
      if (ch.archived) throw new BoardError(`#${n} is archived.`);
      const h = this.handle(handle);
      if (!h || h.kind === 'system') throw new BoardError(`No member @${handle}.`);
      if (this.isMember(handle, n)) return false;
      // A handle that never had an inbox (one of the defaults, mentioned in
      // #auth before it ever joined) gets one first: given only this channel's
      // cursor, it began with all of #general unread (opus's final review, F7).
      this.startInbox(handle);
      this.db.prepare('INSERT INTO channel_members (channel, handle, joined) VALUES (?, ?, ?)').run(n, handle, this.now());
      this.db
        .prepare(
          `INSERT INTO cursors (handle, channel, last_read_id)
           VALUES (?, ?, (SELECT COALESCE(MAX(id), 0) FROM messages WHERE channel = ?))
           ON CONFLICT(handle, channel) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
        )
        .run(handle, n, n);
      return true;
    });
  }

  /** Removes a handle from a channel. Returns false if it wasn't a member. */
  leaveChannel(handle: string, channel: string): boolean {
    const n = normalizeChannel(channel);
    if (n === 'general') throw new BoardError('Everyone is always in #general.');
    if (!this.channel(n)) throw new BoardError(`No channel #${n}.`);
    return this.db.prepare('DELETE FROM channel_members WHERE channel = ? AND handle = ?').run(n, handle).changes > 0;
  }

  private openChannelList(): string {
    return this.channels().map((c) => '#' + c.name).join(', ');
  }

  // --- posting ------------------------------------------------------------

  get paused(): boolean {
    return this.getMeta('paused') === '1';
  }

  /**
   * Hands a wake's text from the Codex waker to that session's UserPromptSubmit
   * hook: the waker starts the turn with only a marker, and the hook adds the
   * wake as context, which Codex gives the developer role.
   */
  setWakeContext(sessionId: string, text: string | null): void {
    this.setMeta(`wake-context:${sessionId}`, text);
  }

  /** Takes (and clears) the wake text waiting for a session's prompt hook. */
  takeWakeContext(sessionId: string): string | null {
    return this.tx(() => {
      const text = this.getMeta(`wake-context:${sessionId}`);
      if (text !== null) this.setMeta(`wake-context:${sessionId}`, null);
      return text;
    });
  }

  setPaused(paused: boolean): void {
    this.setMeta('paused', paused ? '1' : null);
  }

  /**
   * Whether the user lifted the agent ping cap (the loop breaker and hourly rate
   * limit), say while away for hours. Off unless they turn it on.
   */
  get uncapped(): boolean {
    return this.getMeta('uncapped') === '1';
  }

  /**
   * Lifts or restores the agent ping cap. Restoring it starts both budgets
   * afresh, as a user post would: pings sent while it was lifted don't count.
   */
  setUncapped(uncapped: boolean): void {
    this.tx(() => {
      if (!uncapped && this.uncapped) {
        const row = this.db.prepare('SELECT MAX(id) AS id FROM messages').get() as { id: number | null };
        this.setMeta('cap_after', String(row.id ?? 0));
      }
      this.setMeta('uncapped', uncapped ? '1' : null);
    });
  }

  /** Posts a system message (author `board`). System messages never trip policy. */
  /**
   * A board notice. It wakes only `mentions`, never handles that happen to appear
   * in its text: that can quote what an agent supplied, such as a model id (opus review, P2-1).
   */
  system(body: string, channel = 'general', mentions: string[] = []): MessageRow {
    return this.tx(() => {
      mentions = mentions.filter((h) => this.handle(h));
      const msg = this.insertMessage(channel, 'board', body, mentions, 'system', false);
      for (const h of mentions) this.insertDelivery(msg.id, h, 'pending');
      return msg;
    });
  }

  private insertMessage(channel: string, author: string, body: string, mentions: string[], kind: string, viaSubagent: boolean, replyTo: number | null = null): MessageRow {
    const r = this.db
      .prepare('INSERT INTO messages (ts, channel, author, via_subagent, body, mentions, kind, reply_to) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(this.now(), channel, author, viaSubagent ? 1 : 0, body, JSON.stringify(mentions), kind, replyTo);
    return this.message(Number(r.lastInsertRowid))!;
  }

  private insertDelivery(messageId: number, handle: string, status: DeliveryStatus): void {
    this.db
      .prepare('INSERT OR IGNORE INTO deliveries (message_id, handle, status, updated) VALUES (?, ?, ?, ?)')
      .run(messageId, handle, this.isHuman(handle) ? 'delivered' : status, this.now());
  }

  /**
   * The human reads in the web view or a terminal, which mark nothing read and
   * wake nobody: a mention of them is delivered as it is posted. Left pending, they
   * only ever piled up (fable's project review, Nov 11).
   */
  private isHuman(handle: string): boolean {
    return this.handle(handle)?.kind === 'human';
  }

  /**
   * The model behind a handle now, for bans: a live session's, else the latest
   * session's, else the roster's. A pinned (BOARD_AGENT) handle's roster row keeps
   * the model that first took it, so banning that model would otherwise silence
   * the handle after it moved to another one.
   */
  modelOf(handle: string): string | null {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE handle = ? AND model IS NOT NULL ORDER BY updated DESC')
      .all(handle) as unknown as SessionRow[];
    return (rows.find((s) => this.isLive(s)) ?? rows[0])?.model ?? this.handle(handle)?.model ?? null;
  }

  message(id: number): MessageRow | null {
    return (this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as unknown as MessageRow) ?? null;
  }

  /**
   * The loop breaker counts agent-to-agent pings after this message id: the
   * user's last board post, or the board's position when the user last
   * prompted any agent directly (see noteHumanPrompt), or restored the ping cap,
   * whichever is later.
   */
  private lastHumanPostId(): number {
    const row = this.db
      .prepare("SELECT MAX(m.id) AS id FROM messages m JOIN handles h ON h.handle = m.author WHERE h.kind = 'human' AND m.kind = 'chat'")
      .get() as { id: number | null };
    return Math.max(row.id ?? 0, Number(this.getMeta('human_prompt_after') ?? 0), this.capAfter());
  }

  /** Pings up to this message were sent before the cap was last restored. */
  private capAfter(): number {
    return Number(this.getMeta('cap_after') ?? 0);
  }

  /** A user prompt to any agent counts as the user taking part: it resets the loop breaker. */
  noteHumanPrompt(): void {
    // Read and written in one transaction, so two prompts at once can't move it back (opus's full review of c9401ec, O5).
    this.tx(() => {
      const row = this.db.prepare('SELECT MAX(id) AS id FROM messages').get() as { id: number | null };
      this.setMeta('human_prompt_after', String(row.id ?? 0));
    });
  }

  // The budgets below count past pings by who sent and received them. A handle
  // with no row any more was an agent's, renamed away (only those are deleted),
  // so it still counts as an agent (sol's project review #1).

  /**
   * How many more agents `handle` can wake before a limit stops its pings: the
   * loop breaker's (shared, reset when the user posts) and its own hourly rate.
   * Null when nothing limits it: the cap is lifted, or it isn't an agent. Shown
   * in board_who, so an agent knows before its mentions stop waking anyone
   * (a fresh fable session's review).
   */
  pingBudget(handle: string): { loop: number; rate: number } | null {
    if (this.uncapped || this.handle(handle)?.kind !== 'agent') return null;
    return {
      loop: Math.max(0, this.limits.loopLimit - this.agentPingsSince(this.lastHumanPostId())),
      rate: Math.max(0, this.limits.rateLimit - this.pingsInLastHour(handle)),
    };
  }

  private agentPingsSince(messageId: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM deliveries d
         JOIN messages m ON m.id = d.message_id
         LEFT JOIN handles a ON a.handle = m.author
         LEFT JOIN handles t ON t.handle = d.handle
         WHERE COALESCE(a.kind, 'agent') = 'agent' AND COALESCE(t.kind, 'agent') = 'agent' AND d.status != 'suppressed' AND m.id > ?`,
      )
      .get(messageId) as { n: number };
    return row.n;
  }

  private pingsInLastHour(author: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM deliveries d
         JOIN messages m ON m.id = d.message_id
         LEFT JOIN handles t ON t.handle = d.handle
         WHERE m.ts > $since AND m.id > $capAfter
           AND COALESCE(
             (SELECT h.owner FROM handle_history h WHERE h.name = m.author AND h.until_id >= m.id ORDER BY h.until_id LIMIT 1),
             m.author) = $a AND COALESCE(t.kind, 'agent') = 'agent' AND d.status != 'suppressed'`,
      )
      .get({ $a: author, $since: this.now() - 3_600_000, $capAfter: this.capAfter() }) as { n: number };
    return row.n;
  }

  /**
   * `kind: 'claim'` marks a claim or release note (see claimAction), which agents'
   * reads collapse into one line and their searches skip.
   */
  post(input: { author: string; body: string; channel?: string; createChannel?: boolean; viaSubagent?: boolean; replyTo?: number; requestReply?: boolean; kind?: 'chat' | 'claim' }): PostResult {
    const body = input.body.trim();
    if (!body) throw new BoardError('Message is empty.');
    if (body.length > this.limits.maxChars) {
      throw new BoardError(
        `Message is ${body.length} chars; the limit is ${this.targetChars}. ` +
          `Write the details to .board/notes/<slug>.md and post a short pointer.`,
      );
    }
    const authorRow = this.handle(input.author);
    if (!authorRow || authorRow.kind === 'system') throw new BoardError(`Unknown author "${input.author}".`);
    // The message it answers has to exist, as one a reader can look up (deleted ones can't be).
    let parent: MessageRow | null = null;
    if (input.replyTo !== undefined) {
      parent = Number.isInteger(input.replyTo) ? this.message(input.replyTo) : null;
      if (!parent || parent.deleted) throw new BoardError(`No message #${input.replyTo} to reply to.`);
    }
    // A reply with no channel goes where the message it answers is, so someone
    // following that channel sees the answer (astra's agent-experience review, 2).
    // Not into an archived one: the caller picks (a channel given always wins).
    if (parent && input.channel === undefined && this.channel(parent.channel)?.archived) {
      throw new BoardError(`#${parent.id} is in #${parent.channel}, which is archived: pass channel to say where your reply goes. Open channels: ${this.openChannelList()}.`);
    }
    const channelName = normalizeChannel(input.channel ?? parent?.channel ?? 'general');

    return this.tx(() => {
      if (authorRow.kind === 'agent') checkAccess(this, null, this.modelOf(authorRow.handle), authorRow.handle);
      let createdChannel = false;
      const ch = this.channel(channelName);
      if (!ch || ch.archived) {
        if (ch?.archived) throw new BoardError(`#${channelName} is archived. Open channels: ${this.openChannelList()}.`);
        if (!input.createChannel) {
          throw new BoardError(`No channel #${channelName}. Open channels: ${this.openChannelList()}. Pass create_channel to create it.`);
        }
        this.createChannel(channelName);
        createdChannel = true;
      }

      const live = this.liveSessions();
      const liveHandles = new Set(live.map((s) => s.handle));
      const known = new Map(this.handles().map((h) => [h.handle, h]));
      const targets: string[] = [];
      const unknown: string[] = [];
      for (const h of parseMentions(body)) {
        if (h === 'all') {
          // Everyone online in this channel; in #general that is everyone online.
          for (const lh of liveHandles) if (lh !== input.author && !targets.includes(lh) && this.isMember(lh, channelName)) targets.push(lh);
        } else if (!known.has(h)) {
          unknown.push(h);
        } else if (h !== input.author && !targets.includes(h)) {
          targets.push(h);
        }
      }
      if (unknown.length) {
        const list = [...known.keys()].map((h) => '@' + h).join(', ');
        throw new BoardError(`Unknown handle${unknown.length > 1 ? 's' : ''} ${unknown.map((h) => '@' + h).join(', ')}. Known: ${list}, @all.`);
      }

      this.checkMentionTargets(targets, known);
      // Posting in a channel joins it, and a mention pulls its target in: they're
      // part of that conversation now, so its follow-ups reach them too.
      this.joinChannel(input.author, channelName);
      const joined = targets.filter((h) => this.joinChannel(h, channelName));

      const msg = this.insertMessage(channelName, input.author, body, targets, input.kind ?? 'chat', !!input.viaSubagent, input.replyTo ?? null);
      if (input.requestReply) this.trackReplies(msg.id, true);
      // With the cap lifted, agents ping each other freely: nothing is counted.
      const counted = authorRow.kind === 'agent' && !this.uncapped;
      const lastHuman = this.lastHumanPostId();
      let loopCount = counted ? this.agentPingsSince(lastHuman) : 0;
      let rateCount = counted ? this.pingsInLastHour(input.author) : 0;
      const results: PostTarget[] = [];
      let loopTripped = false;

      for (const h of targets) {
        const targetIsAgent = known.get(h)!.kind === 'agent';
        let status: DeliveryStatus = 'pending';
        let reason: PostTarget['reason'];
        if (counted && targetIsAgent) {
          if (loopCount >= this.limits.loopLimit) {
            status = 'suppressed';
            reason = 'loop-breaker';
            loopTripped = true;
          } else if (rateCount >= this.limits.rateLimit) {
            status = 'suppressed';
            reason = 'rate-limit';
          } else {
            loopCount++;
            rateCount++;
          }
        }
        this.insertDelivery(msg.id, h, status);
        const online = !targetIsAgent || liveHandles.has(h);
        results.push({ handle: h, status, reason, online, ...(!targetIsAgent && { human: true }), ...(!online && this.loadable(h) && { loadable: true }), ...(online && targetIsAgent && this.unwakeable(h) && { unwakeable: true }) });
      }

      if (loopTripped && this.getMeta('loop_notice_after') !== String(lastHuman)) {
        const agents = this.db
          .prepare(
            `SELECT DISTINCT m.author AS a FROM messages m LEFT JOIN handles h ON h.handle = m.author
             WHERE COALESCE(h.kind, 'agent') = 'agent' AND m.id > ? ORDER BY m.id`,
          )
          .all(lastHuman) as { a: string }[];
        const names = agents.map((r) => r.a);
        const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0] ?? 'agents';
        const notice =
          this.limits.loopLimit === 0
            ? `@user pings between agents are off (loop limit 0), so ${who}'s didn't wake anyone.`
            : `@user ${who} ${names.length > 1 ? 'have' : 'has'} exchanged ${this.limits.loopLimit} pings without you; pings are paused until you post.`;
        this.system(notice, 'general', ['user']);
        this.setMeta('loop_notice_after', String(lastHuman));
      }

      return { message: msg, targets: results, paused: this.paused, createdChannel, joined, ...(input.requestReply && { requestReply: true }) };
    });
  }

  private checkMentionTargets(targets: string[], known: Map<string, HandleRow>): void {
    for (const h of targets) {
      if (isBanned(this, null, this.modelOf(h), h)) {
        throw new BoardError(`@${h} is banned from this board. Use backticks to name them without sending a mention.`);
      }
    }
  }

  /** Tracking is independent of reading, waking and the original chat text. */
  tracksReplies(id: number): boolean {
    return !!this.db.prepare('SELECT 1 FROM reply_requests WHERE message_id = ?').get(id);
  }

  trackReplies(id: number, track: boolean): void {
    this.tx(() => {
      const m = Number.isSafeInteger(id) ? this.message(id) : null;
      if (!m || m.deleted || m.kind !== 'chat') throw new BoardError(`No chat message #${id}.`);
      if (track) {
        if (!JSON.parse(m.mentions).length) throw new BoardError('Mention at least one other member to request a reply.');
        this.db.prepare('INSERT OR IGNORE INTO reply_requests (message_id) VALUES (?)').run(id);
      } else if (!this.db.prepare('DELETE FROM reply_requests WHERE message_id = ?').run(id).changes) {
        throw new BoardError(`#${id} is not being tracked.`);
      }
    });
  }

  // --- editing and deleting ----------------------------------------------

  /** Numbers each edit or delete, so a viewer can stream changes after a known one. */
  private nextRev(): number {
    const rev = Number(this.getMeta('message_rev') ?? 0) + 1;
    this.setMeta('message_rev', String(rev));
    return rev;
  }

  /**
   * The latest hidden edit an agent made to a message, for the user's view: a
   * hidden edit drops the public marker, which is the user's own choice for their
   * edits but shouldn't hide an agent's change from them.
   */
  hiddenAgentEdit(m: MessageRow): { by: string; at: number } | null {
    if (!m.rev || m.deleted) return null;
    const row = this.db
      .prepare(
        `SELECT e.editor AS by, e.edited_at AS at FROM message_edits e LEFT JOIN handles h ON h.handle = e.editor
         WHERE e.message_id = ? AND e.rev = ? AND e.hidden = 1 AND COALESCE(h.kind, 'agent') <> 'human'`,
      )
      .get(m.id, m.rev) as { by: string; at: number } | undefined;
    return row ?? null;
  }

  /** Edited or deleted messages whose change came after `rev`, oldest change first. */
  changedSince(rev: number): MessageRow[] {
    return this.db.prepare('SELECT * FROM messages WHERE rev > ? ORDER BY rev').all(rev) as unknown as MessageRow[];
  }

  lastRev(): number {
    return Number(this.getMeta('message_rev') ?? 0);
  }

  /** Called under the mutation lock. Admins can manage their own and other
   * agents' posts, including old handles, but never speak for the user. */
  private messageForChange(id: number, actor: string | AdminActor, action: 'edit' | 'delete'): MessageRow {
    if (typeof actor !== 'string') requireAdmin(this, actor);
    const m = this.message(id);
    if (!m || m.deleted) throw new BoardError(`No message #${id}.`);
    if (action === 'delete' && actor === 'user') return m;
    if (m.kind !== 'chat' && m.kind !== 'claim') {
      throw new BoardError('Only chat messages and file claim notes can be edited or deleted this way.');
    }
    if (typeof actor !== 'string') {
      if (this.isHuman(m.author)) throw new BoardError(`Admins cannot ${action} a user message.`);
    } else if (actor !== m.author && (actor !== 'user' || this.isHuman(m.author))) {
      throw new BoardError("Only the author, the user or a board admin can edit an agent's message.");
    }
    return m;
  }

  /**
   * Replaces message text without changing authorship or the claims table. A mention the edit adds
   * wakes its target and pulls it into the channel, as a post would; one the edit
   * drops cancels a wake not yet read. Agents that already read the old text are
   * not woken again: `alreadyRead` names them, so the editor can mention them.
   */
  editMessage(id: number, editor: string | AdminActor, text: string, options: { hidden?: boolean; expectedRev?: number } = {}): EditResult {
    const { hidden = false, expectedRev } = options;
    if (typeof hidden !== 'boolean') throw new BoardError('hidden must be a boolean.');
    const body = text.trim();
    if (!body) throw new BoardError('Message is empty; delete it instead.');
    if (body.length > this.limits.maxChars) throw new BoardError(`Message is ${body.length} chars; the limit is ${this.targetChars}.`);
    return this.tx(() => {
      const m = this.messageForChange(id, editor, 'edit');
      const by = typeof editor === 'string' ? editor : editor.handle;
      if (expectedRev !== undefined && expectedRev !== (m.rev ?? 0)) {
        throw new BoardError('This message changed while you were editing. Copy your draft, cancel and reopen the latest version.');
      }

      const known = new Map(this.handles().map((h) => [h.handle, h]));
      const liveHandles = new Set(this.liveSessions().map((s) => s.handle));
      const targets: string[] = [];
      const unknown: string[] = [];
      for (const h of parseMentions(body)) {
        if (h === 'all') {
          for (const lh of liveHandles) if (lh !== m.author && !targets.includes(lh) && this.isMember(lh, m.channel)) targets.push(lh);
        } else if (!known.has(h)) unknown.push(h);
        else if (h !== m.author && !targets.includes(h)) targets.push(h);
      }
      if (unknown.length) throw new BoardError(`Unknown handle${unknown.length > 1 ? 's' : ''} ${unknown.map((h) => '@' + h).join(', ')}.`);

      const before = JSON.parse(m.mentions) as string[];
      const added = targets.filter((h) => !before.includes(h));
      this.checkMentionTargets(added, known);
      // Who was actually shown the old text (receipts, not read cursors).
      const read = this.seenBy(id).filter((h) => h !== m.author);

      // Cancel an unread wake once none of the mentions it stands for is left. A
      // model switch may have moved it to another handle and merged several into
      // it (astra's edit review #3, R2); one moved before origins were recorded
      // stands for any of the old mentions, so it goes only when they all do (R1).
      const originsOf = (handle: string): string[] => {
        // deliveries.mentioned is where a v5 process still running records one.
        const rows = this.db
          .prepare(
            `SELECT mentioned FROM delivery_origins WHERE message_id = $id AND handle = $h
             UNION SELECT mentioned FROM deliveries WHERE message_id = $id AND handle = $h AND mentioned IS NOT NULL`,
          )
          .all({ $id: id, $h: handle }) as { mentioned: string }[];
        return rows.length ? rows.map((r) => r.mentioned) : [before.includes(handle) ? handle : '*'];
      };
      const stillMentioned = (o: string) => (o === '*' ? before.some((h) => targets.includes(h)) : targets.includes(o));
      const unread = this.db.prepare("SELECT handle FROM deliveries WHERE message_id = ? AND status IN ('pending', 'sent', 'suppressed', 'failed')").all(id) as { handle: string }[];
      for (const { handle } of unread) {
        const origins = originsOf(handle);
        if (!origins.some(stillMentioned)) {
          this.db.prepare('DELETE FROM deliveries WHERE message_id = ? AND handle = ?').run(id, handle);
          this.db.prepare('DELETE FROM delivery_origins WHERE message_id = ? AND handle = ?').run(id, handle);
        } else {
          for (const o of origins.filter((x) => !stillMentioned(x))) {
            this.db.prepare('DELETE FROM delivery_origins WHERE message_id = ? AND handle = ? AND mentioned = ?').run(id, handle, o);
            this.db.prepare('UPDATE deliveries SET mentioned = NULL WHERE message_id = ? AND handle = ? AND mentioned = ?').run(id, handle, o);
          }
        }
      }

      const joined = added.filter((h) => this.joinChannel(h, m.channel));
      const addOrigin = this.db.prepare('INSERT OR IGNORE INTO delivery_origins (message_id, handle, mentioned) VALUES (?, ?, ?)');
      const wake = this.db.prepare(
        `INSERT INTO deliveries (message_id, handle, status, updated) VALUES (?, ?, 'pending', ?)
         ON CONFLICT(message_id, handle) DO UPDATE SET status = 'pending', attempts = 0, updated = excluded.updated`,
      );
      // An agent's edit bypasses the budgets a post spends (edits of old posts
      // aren't counted, and removing and re-adding a mention would wake again),
      // so while the cap is on it records the mention without waking anyone.
      const quiet = this.db.prepare(
        `INSERT INTO deliveries (message_id, handle, status, updated) VALUES (?, ?, 'suppressed', ?)
         ON CONFLICT(message_id, handle) DO NOTHING`,
      );
      const capped = !this.uncapped && (typeof editor !== 'string' || !this.isHuman(editor));
      const muted = new Set(capped ? added.filter((h) => known.get(h)!.kind === 'agent') : []);
      for (const h of added) {
        // A wake already here (moved in) keeps what it stood for, plus this mention.
        if (this.db.prepare('SELECT 1 FROM deliveries WHERE message_id = ? AND handle = ?').get(id, h)) {
          for (const o of originsOf(h)) addOrigin.run(id, h, o);
        }
        addOrigin.run(id, h, h);
        (muted.has(h) ? quiet : wake).run(id, h, this.now());
        if (this.isHuman(h)) this.db.prepare("UPDATE deliveries SET status = 'delivered' WHERE message_id = ? AND handle = ?").run(id, h);
      }
      const rev = this.nextRev();
      const at = this.now();
      this.db.prepare('INSERT INTO message_edits (rev, message_id, editor, edited_at, hidden) VALUES (?, ?, ?, ?, ?)')
        .run(rev, id, by, at, Number(hidden));
      this.db
        .prepare('UPDATE messages SET body = ?, mentions = ?, edited = ?, rev = ? WHERE id = ?')
        .run(body, JSON.stringify(targets), hidden ? null : at, rev, id);

      return {
        message: this.message(id)!,
        targets: added.map((h) => {
          const agent = known.get(h)!.kind === 'agent';
          // The human isn't woken, as in post (argon's review, R1).
          const online = !agent || liveHandles.has(h);
          if (muted.has(h)) return { handle: h, status: 'suppressed' as const, reason: 'edit' as const, online };
          return { handle: h, status: 'pending' as const, online, ...(!agent && { human: true }), ...(!online && this.loadable(h) && { loadable: true }), ...(online && agent && this.unwakeable(h) && { unwakeable: true }) };
        }),
        paused: this.paused,
        createdChannel: false,
        joined,
        alreadyRead: read.filter((h) => !added.includes(h)),
      };
    });
  }

  /**
   * Deletes a message: it disappears from reads and history, its unsent wakes
   * are cancelled, and its text is wiped (it may have been pasted by mistake).
   * The row stays, so ids and delivery accounting don't shift.
   */
  deleteMessage(id: number, actor: AdminActor | 'user' = 'user'): MessageRow {
    return this.tx(() => {
      this.messageForChange(id, actor, 'delete');
      this.db.prepare("DELETE FROM deliveries WHERE message_id = ? AND status IN ('pending', 'sent', 'suppressed', 'failed')").run(id);
      this.db.prepare('DELETE FROM delivery_origins WHERE message_id = ?').run(id);
      this.db.prepare("UPDATE messages SET deleted = 1, body = '', rev = ? WHERE id = ?").run(this.nextRev(), id);
      this.db.prepare('INSERT INTO message_deletions (message_id, deleted_by, deleted_at) VALUES (?, ?, ?)')
        .run(id, actor === 'user' ? actor : actor.handle, this.now());
      return this.message(id)!;
    });
  }

  // --- reading ------------------------------------------------------------

  /**
   * Unread for `$me`: messages after the read cursor in the open channels `$me`
   * is in (or in the channel asked for, even if archived or not joined), plus
   * every mention of `$me` not yet delivered wherever it is, so no mention can
   * become unreadable behind a cursor, in an archived channel (review #4, #6) or
   * in a channel `$me` isn't in.
   */
  private unreadWhere(channel?: string): string {
    const undelivered = `EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.handle = $me
      AND d.status IN ('pending', 'sent', 'suppressed', 'failed'))`;
    // A message already shown (a mention read ahead of the backlog) isn't unread again once the cursor reaches it.
    // A pending mention may have been written by the previous owner of our
    // handle. Only exclude our own posts from the ordinary channel backlog.
    const afterCursor = 'm.author != $me AND m.id > COALESCE(k.last_read_id, 0) AND NOT EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = m.id AND r.handle = $me)';
    const member = `(m.channel = 'general' OR EXISTS (SELECT 1 FROM channel_members cm WHERE cm.channel = m.channel AND cm.handle = $me))`;
    return `FROM messages m
      JOIN channels c ON c.name = m.channel
      LEFT JOIN cursors k ON k.handle = $me AND k.channel = m.channel
      WHERE m.deleted = 0 AND (${channel ? afterCursor : `(c.archived = 0 AND ${member} AND ${afterCursor})`} OR ${undelivered})
      ${channel ? 'AND m.channel = $channel' : ''}`;
  }

  /**
   * The newest `n` unread messages and the unread total, without reading them:
   * the cursor and deliveries don't move, so board_read still returns them.
   * Claim notes come apart (the newest 50), for a preview that sums them up, so
   * they don't crowd out the message that matters.
   */
  peekUnread(handle: string, n = 2): { total: number; latest: MessageRow[]; claims: MessageRow[] } {
    const params = { $me: handle, $limit: n };
    const pick = (kind: string, p: Record<string, string | number>) =>
      (this.db.prepare(`SELECT m.* ${this.unreadWhere()} AND m.kind ${kind} ORDER BY m.id DESC LIMIT $limit`).all(p) as unknown as MessageRow[]).reverse();
    const latest = pick("<> 'claim'", params);
    const claims = pick("= 'claim'", { ...params, $limit: 50 });
    return { total: latest.length || claims.length ? this.unreadCount(handle) : 0, latest, claims };
  }

  /**
   * Marks exactly these messages read for `handle`, as board_read would: for
   * when an agent has been shown them in full some other way (an unread peek).
   * Cursors only move forward, so a message newer than these stays unread.
   */
  markRead(handle: string, messages: MessageRow[], summed: MessageRow[] = []): boolean {
    if (!messages.length && !summed.length) return false;
    return this.tx(() => {
      // Only as shown: one edited or deleted since (an edit can add a mention)
      // leaves them all unread, for board_read to show as they are now (astra's
      // project review, F2).
      const now = this.db.prepare('SELECT rev, deleted FROM messages WHERE id = ?');
      for (const m of [...messages, ...summed]) {
        const cur = now.get(m.id) as { rev: number | null; deleted: number } | undefined;
        if (!cur || cur.deleted || (cur.rev ?? 0) !== (m.rev ?? 0)) return false;
      }
      const delivered = this.db.prepare(
        "UPDATE deliveries SET status = 'delivered', via = COALESCE(via, 'peek'), updated = ? WHERE message_id = ? AND handle = ? AND status IN ('pending', 'sent', 'suppressed', 'failed')",
      );
      for (const m of messages) delivered.run(this.now(), m.id, handle);
      this.noteReceipts(handle, messages);
      this.noteSummed(handle, summed);
      this.advanceOver(handle, [...messages, ...summed]);
      return true;
    });
  }

  /**
   * Moves `handle`'s cursors over messages it was just shown (their receipts and
   * deliveries already recorded): each channel up to its last one shown, but
   * never past a message still unread there. A mention read ahead of a backlog,
   * or a peek at the newest messages, so skips nothing, and every channel shown
   * gets a cursor, so the handle has an inbox from then on (argon's review of
   * bbe7676, R1 and R3).
   */
  private advanceOver(handle: string, messages: MessageRow[]): void {
    const last = new Map<string, number>();
    for (const m of messages) last.set(m.channel, Math.max(last.get(m.channel) ?? 0, m.id));
    const advance = this.db.prepare(
      `INSERT INTO cursors (handle, channel, last_read_id) VALUES (?, ?, ?)
       ON CONFLICT(handle, channel) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
    );
    for (const [ch, id] of last) {
      const first = this.db.prepare(`SELECT MIN(m.id) AS id ${this.unreadWhere(ch)}`).get({ $me: handle, $channel: ch }) as { id: number | null };
      advance.run(handle, ch, first.id !== null && first.id <= id ? first.id - 1 : id);
    }
  }

  /** Records that `handle` was shown these messages (see seenBy). */
  private noteReceipts(handle: string, messages: MessageRow[]): void {
    // The version shown, kept up to date by later showings; when it was first shown stays.
    const add = this.db.prepare(
      'INSERT INTO receipts (message_id, handle, read_at, rev) VALUES (?, ?, ?, ?) ON CONFLICT(message_id, handle) DO UPDATE SET rev = excluded.rev',
    );
    for (const m of messages) add.run(m.id, handle, this.now(), m.rev ?? 0);
  }

  /**
   * Marks claim notes read as summed up in a "Claim updates" line, not shown: a
   * receipt with rev SUMMED, which seenBy and lookups pass over (astra's review of
   * 29f1a56, 3). One that was shown keeps its receipt.
   */
  private noteSummed(handle: string, claims: MessageRow[]): void {
    const add = this.db.prepare('INSERT OR IGNORE INTO receipts (message_id, handle, read_at, rev) VALUES (?, ?, ?, ?)');
    for (const m of claims) add.run(m.id, handle, this.now(), SUMMED);
  }

  /**
   * The agents that have been shown a message: by board_read, or an unread
   * preview shown in full. Read cursors don't count; joining and later reads move
   * them past messages nobody showed the agent (astra's receipts review #1).
   */
  /**
   * One message by id, with what follows a handoff (astra's agent-experience
   * review, 1 and 4): the message it answers, its direct replies, each mention's
   * wake state, and which agents were shown it. A deleted one is a tombstone (no
   * body). Marks nothing read.
   */
  lookup(id: number, opts: { before?: number; limit?: number } = {}): MessageLookup {
    const message = Number.isInteger(id) ? this.message(id) : null;
    if (!message) throw new BoardError(`No message #${id}.`);
    const parent = message.reply_to ? this.message(message.reply_to) : null;
    // The newest `limit` replies older than `before`, a page at a time (astra's review of 553638b, 3).
    const limit = Math.max(1, Math.min(opts.limit ?? 10, 50));
    const below = opts.before !== undefined && Number.isFinite(opts.before) ? Math.floor(opts.before) : Number.MAX_SAFE_INTEGER;
    const replies = (
      this.db.prepare('SELECT * FROM messages WHERE reply_to = ? AND id < ? AND deleted = 0 ORDER BY id DESC LIMIT ?').all(id, below, limit) as unknown as MessageRow[]
    ).reverse();
    const count = (sql: string, ...args: number[]) => (this.db.prepare(sql).get(...args) as { n: number }).n;
    const replyCount = count('SELECT COUNT(*) AS n FROM messages WHERE reply_to = ? AND deleted = 0', id);
    const olderReplies = replies.length ? count('SELECT COUNT(*) AS n FROM messages WHERE reply_to = ? AND id < ? AND deleted = 0', id, replies[0].id) : 0;
    // After an edit, a read or showing that came before it was of the old text, and
    // a mention it removed is no longer the message's (astra's review of 553638b, 2).
    // A delivery stands for its own handle, or for the ones it was moved from (a
    // rename): current while the message still mentions one of them.
    const now = new Set(JSON.parse(message.mentions) as string[]);
    const rows = this.db
      .prepare(
        `SELECT d.handle, d.status, d.updated, COALESCE(h.kind, 'agent') AS kind FROM deliveries d LEFT JOIN handles h ON h.handle = d.handle
          WHERE d.message_id = ? ORDER BY d.handle`,
      )
      .all(id) as { handle: string; status: DeliveryStatus; updated: number; kind: HandleKind }[];
    const origins = this.db.prepare('SELECT mentioned FROM delivery_origins WHERE message_id = ? AND handle = ?');
    const edited = message.edited ?? (message.rev
      ? (this.db.prepare('SELECT edited_at FROM message_edits WHERE rev = ?').get(message.rev) as { edited_at: number } | undefined)?.edited_at
      : null) ?? null;
    // Every receipt, a renamed handle's too: a delivery that stayed under the old
    // name is judged by its own (astra's verification of 91147a6, 1). Shown to: agents on the roster.
    const all = this.db
      .prepare(`SELECT r.handle, r.read_at, r.rev, COALESCE(h.kind, 'agent') AS kind, h.handle IS NOT NULL AS listed FROM receipts r LEFT JOIN handles h ON h.handle = r.handle WHERE r.message_id = ? AND (r.rev IS NULL OR r.rev <> ${SUMMED}) ORDER BY r.handle`)
      .all(id) as { handle: string; read_at: number; rev: number | null; kind: HandleKind; listed: number }[];
    const receipts = new Map(all.map((r) => [r.handle, r]));
    // Shown before the last edit: by the version it was shown, which orders a read and
    // an edit in one millisecond and follows a later read (astra's verification of
    // 9a34ef9); by the times only for a receipt older code wrote without one.
    const earlier = (handle: string, at: number) => {
      if (edited === null) return false;
      const r = receipts.get(handle);
      return r && r.rev !== null ? r.rev < (message.rev ?? 0) : at < edited;
    };
    const mentions = rows.map((r) => {
      const from = (origins.all(id, r.handle) as { mentioned: string }[]).map((o) => o.mentioned);
      const current = now.has(r.handle) || from.some((o) => o === '*' || now.has(o));
      return { handle: r.handle, status: r.status, kind: r.kind, current, beforeEdit: r.status === 'delivered' && earlier(r.handle, r.updated) };
    });
    const seenBy = all.filter((r) => r.listed && r.kind === 'agent').map((r) => ({ handle: r.handle, beforeEdit: earlier(r.handle, r.read_at) }));
    return { message, parent, replies, replyCount, olderReplies, mentions, seenBy };
  }

  seenBy(messageId: number): string[] {
    return (
      this.db
        .prepare(`SELECT r.handle FROM receipts r JOIN handles h ON h.handle = r.handle WHERE r.message_id = ? AND h.kind = 'agent' AND (r.rev IS NULL OR r.rev <> ${SUMMED}) ORDER BY r.handle`)
        .all(messageId) as { handle: string }[]
    ).map((r) => r.handle);
  }

  /** Whether any message so far contains `text` (for hashes: already discussed on the board). */
  mentionedBefore(text: string): boolean {
    const pattern = '%' + text.replace(/[\\%_]/g, (c) => '\\' + c) + '%';
    return !!this.db.prepare("SELECT 1 FROM messages WHERE deleted = 0 AND body LIKE ? ESCAPE '\\' LIMIT 1").get(pattern);
  }

  /** The commit hashes in `body` that aren't commits in this repo and that nobody has mentioned before. */
  unknownCommits(body: string): string[] {
    return unknownCommits(this.room.gitCommonDir ? this.room.root : null, body, (h) => this.mentionedBefore(h));
  }

  unreadCount(handle: string, channel?: string): number {
    const params: Record<string, string> = { $me: handle };
    if (channel) params.$channel = channel;
    const row = this.db.prepare(`SELECT COUNT(*) AS n ${this.unreadWhere(channel)}`).get(params) as { n: number };
    return row.n;
  }

  /**
   * What a session taking `handle` would find unread, for who and profiles. A
   * handle with no read position has no inbox: its conversation moved to another
   * handle (argon after a switch to fable), or it never joined. A session taking
   * it starts at the latest message (startInbox), so only the mentions waiting
   * for it count; counting from #1 showed argon with 294 unread (a fresh fable
   * session, reading board_who).
   */
  waitingFor(handle: string): number {
    if (this.db.prepare('SELECT 1 FROM cursors WHERE handle = ? LIMIT 1').get(handle)) return this.unreadCount(handle);
    return this.mentionsPending(handle);
  }

  /** Mentions of `handle` it hasn't read yet, whether or not a wake was sent. */
  mentionsPending(handle: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM deliveries WHERE handle = ? AND status IN ('pending', 'sent', 'suppressed', 'failed')")
      .get(handle) as { n: number };
    return row.n;
  }

  /** Unread mentions of `handle`, oldest first, for summaries. */
  unreadMentions(handle: string): MessageRow[] {
    return this.db
      .prepare(
        `SELECT m.* FROM deliveries d JOIN messages m ON m.id = d.message_id
         WHERE d.handle = ? AND d.status IN ('pending', 'sent', 'suppressed', 'failed') ORDER BY m.id`,
      )
      .all(handle) as unknown as MessageRow[];
  }

  /**
   * Claims the mentions that should wake `handle` now and marks them `sent`. One
   * wake covers them all. Includes `sent` mentions that were never read, once,
   * after `resendAfterMs`, in case the earlier wake didn't land. Returns nothing
   * while the board is paused. The conditional update makes concurrent claimers
   * (Stop hook, watcher, waker) deliver each mention once.
   */
  claimWakes(handle: string, via: string, opts: { resendAfterMs?: number } = {}): WakeItem[] {
    if (this.paused) return [];
    const resendBefore = this.now() - (opts.resendAfterMs ?? 120_000);
    return this.tx(() => {
      const rows = this.db
        .prepare(
          `SELECT d.message_id, d.attempts FROM deliveries d
           WHERE d.handle = ? AND ${claimable('d.', this.limits.retryAfterMs)}
           ORDER BY d.message_id`,
        )
        .all(handle, this.now(), resendBefore) as { message_id: number; attempts: number }[];
      const claim = this.db.prepare(
        `UPDATE deliveries SET status = 'sent', via = ?, attempts = attempts + 1, claim = ?, updated = ?
         WHERE message_id = ? AND handle = ? AND status IN ('pending', 'sent')`,
      );
      const token = randomUUID();
      const items: WakeItem[] = [];
      for (const r of rows) {
        if (claim.run(via, token, this.now(), r.message_id, handle).changes === 1) {
          items.push({ message: this.message(r.message_id)!, attempts: r.attempts + 1, claim: token });
        }
      }
      return items;
    });
  }

  /** How many mentions `claimWakes` would claim for `handle` now, without claiming them. */
  claimableCount(handle: string, opts: { resendAfterMs?: number } = {}): number {
    // Same rule as claimWakes: nothing is claimable while paused (kimi review #8).
    if (this.paused) return 0;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM deliveries
         WHERE handle = ? AND ${claimable('', this.limits.retryAfterMs)}`,
      )
      .get(handle, this.now(), this.now() - (opts.resendAfterMs ?? 120_000)) as { n: number };
    return row.n;
  }

  /**
   * Marks sessions a new one replaced offline: same harness, handle and directory,
   * and not proven alive by a running MCP server. A peer with a live MCP server is
   * a second real session and keeps its handle; the newcomer gets a numbered one
   * (review #2).
   */
  supersede(sessionId: string, harness: string, handle: string, cwd: string | null): number {
    return this.tx(() => this.supersedeLocked(sessionId, harness, handle, cwd));
  }

  /** supersede's body: liveness checks and writes in one transaction (kimi review #12). */
  private supersedeLocked(sessionId: string, harness: string, handle: string, cwd: string | null): number {
    const stale = this.liveSessions().filter(
      (s) =>
        s.session_id !== sessionId &&
        s.harness === harness &&
        s.handle === handle &&
        (s.cwd && cwd ? samePath(s.cwd, cwd) : (s.cwd ?? null) === (cwd ?? null)) &&
        !this.mcpAlive(s),
    );
    for (const s of stale) this.setSessionState(s.session_id, 'offline');
    return stale.length;
  }

  /**
   * Returns claimed wakes to `pending` (or `failed` after 3 attempts) when sending
   * them failed. Each is found by its claim, wherever a model switch or rename has
   * moved it since, and only while no later claim has taken it (sol's project
   * review #2). An item without a claim is found under `handle`. Given back
   * unsent but not failed (`failed: false`, as when the user stopped the run it
   * was queued behind), the attempt doesn't count: nothing waits for a retry.
   */
  releaseWakes(handle: string, items: WakeItem[], opts: { failed?: boolean } = {}): void {
    const failed = opts.failed ?? true;
    const stmt = this.db.prepare(
      failed
        ? `UPDATE deliveries SET status = CASE WHEN attempts >= 3 THEN 'failed' ELSE 'pending' END, updated = $now
           WHERE message_id = $id AND status = 'sent' AND (claim = $claim OR ($claim IS NULL AND handle = $handle))`
        : `UPDATE deliveries SET status = 'pending', attempts = MAX(attempts - 1, 0), updated = $now
           WHERE message_id = $id AND status = 'sent' AND (claim = $claim OR ($claim IS NULL AND handle = $handle))`,
    );
    this.tx(() => {
      for (const i of items) stmt.run({ $now: this.now(), $id: i.message.id, $claim: i.claim ?? null, $handle: handle });
    });
  }

  read(handle: string, opts: { channel?: string; unreadOnly?: boolean; limit?: number; before?: number } = {}): ReadResult {
    const limit = Math.max(1, Math.min(opts.limit ?? 20, 50));
    const channel = opts.channel ? normalizeChannel(opts.channel) : undefined;
    if (channel && !this.channel(channel)) throw new BoardError(`No channel #${channel}. Open channels: ${this.openChannelList()}.`);

    // `before` pages back through history, so it reads history (astra's agent-experience review, 1).
    if (opts.unreadOnly === false || opts.before !== undefined) {
      const below = opts.before !== undefined && Number.isFinite(opts.before) ? Math.floor(opts.before) : Number.MAX_SAFE_INTEGER;
      // Without a channel, the latest across every channel the reader is in, in
      // one call (a fresh fable session's review); #general is everyone's.
      // Archived ones stay out, as for unread (argon's review of 93d856b, R2).
      // Claim notes left out, so a page is conversation; one over the limit tells
      // whether there's an older page, named by its cursor (astra's review of 29f1a56, 2).
      const rows = (
        channel
          ? this.db.prepare("SELECT * FROM messages WHERE channel = ? AND id < ? AND deleted = 0 AND kind <> 'claim' ORDER BY id DESC LIMIT ?").all(channel, below, limit + 1)
          : this.db
              .prepare(
                `SELECT * FROM messages WHERE deleted = 0 AND id < ? AND kind <> 'claim'
                   AND channel IN (SELECT name FROM channels WHERE archived = 0)
                   AND (channel = 'general' OR channel IN (SELECT channel FROM channel_members WHERE handle = ?))
                 ORDER BY id DESC LIMIT ?`,
              )
              .all(below, handle, limit + 1)
      ) as unknown as MessageRow[];
      const messages = rows.slice(0, limit).reverse();
      const older = rows.length > limit ? messages[0].id : undefined;
      return { messages, remainingUnread: this.unreadCount(handle, channel), mentionsPending: this.mentionsPending(handle), older, channel };
    }

    return this.tx(() => {
      const params: Record<string, string | number> = { $me: handle };
      if (channel) params.$channel = channel;
      const where = this.unreadWhere(channel);
      const mention = `EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.handle = $me AND d.status IN ('pending', 'sent', 'suppressed', 'failed'))`;
      // Mentions first, wherever they are: a woken agent sees what woke it
      // rather than the oldest of a backlog (a fresh fable session's review).
      const mentions = this.db.prepare(`SELECT m.* ${where} AND ${mention} ORDER BY m.id LIMIT $limit`).all({ ...params, $limit: limit }) as unknown as MessageRow[];
      // Claim notes don't count toward the limit or a stale backlog: a burst of them
      // mustn't push a message past the read (astra's review of 29f1a56, 1). They are
      // all summed up, and marked read as summed up, not shown (3).
      const rest = `${where} AND NOT ${mention} AND m.kind <> 'claim'`;
      const claims = this.db.prepare(`SELECT m.* ${where} AND m.kind = 'claim' AND NOT ${mention} ORDER BY m.id`).all(params) as unknown as MessageRow[];
      const room = limit - mentions.length;
      const backlog = room > 0 ? (this.db.prepare(`SELECT COUNT(*) AS n ${rest}`).get(params) as { n: number }).n : 0;
      // A backlog too long to page through (a handle back after days away) is
      // passed over for its newest messages; a shorter one is read oldest first.
      const stale = backlog > STALE_BACKLOG;
      const others =
        room <= 0
          ? []
          : stale
            ? (this.db.prepare(`SELECT m.* ${rest} ORDER BY m.id DESC LIMIT ${room}`).all(params) as unknown as MessageRow[]).reverse()
            : (this.db.prepare(`SELECT m.* ${rest} ORDER BY m.id LIMIT ${room}`).all(params) as unknown as MessageRow[]);
      const messages = [...mentions, ...others].sort((a, b) => a.id - b.id);
      const skipped = stale ? backlog - others.length : 0;

      // The skipped part of a stale backlog is marked read: cursors pass its newest.
      const skipTo = stale
        ? (this.db.prepare(`SELECT m.channel AS channel, MAX(m.id) AS id ${rest} GROUP BY m.channel`).all(params) as { channel: string; id: number }[])
        : [];

      const markDelivered = this.db.prepare(
        "UPDATE deliveries SET status = 'delivered', via = COALESCE(via, 'read'), updated = ? WHERE message_id = ? AND handle = ? AND status IN ('pending', 'sent', 'suppressed', 'failed')",
      );
      for (const m of messages) markDelivered.run(this.now(), m.id, handle);
      this.noteReceipts(handle, messages);
      this.noteSummed(handle, claims);
      const advance = this.db.prepare(
        `INSERT INTO cursors (handle, channel, last_read_id) VALUES (?, ?, ?)
         ON CONFLICT(handle, channel) DO UPDATE SET last_read_id = MAX(last_read_id, excluded.last_read_id)`,
      );
      for (const r of skipTo) advance.run(handle, r.channel, r.id);
      this.advanceOver(handle, [...messages, ...claims]);

      return { messages: [...messages, ...claims].sort((a, b) => a.id - b.id), remainingUnread: this.unreadCount(handle, channel), mentionsPending: this.mentionsPending(handle), skipped };
    });
  }

  /** Messages after `afterId`, oldest first, for `board tail`. */
  since(afterId: number, channel?: string, limit = 200): MessageRow[] {
    if (channel) {
      return this.db.prepare('SELECT * FROM messages WHERE id > ? AND channel = ? AND deleted = 0 ORDER BY id LIMIT ?').all(afterId, normalizeChannel(channel), limit) as unknown as MessageRow[];
    }
    return this.db.prepare('SELECT * FROM messages WHERE id > ? AND deleted = 0 ORDER BY id LIMIT ?').all(afterId, limit) as unknown as MessageRow[];
  }

  /** The last `n` messages, oldest first; with `before`, the last `n` older than that message id (the web page's scrollback). */
  recent(n: number, channel?: string, before = Infinity): MessageRow[] {
    // SQLite reads a negative LIMIT as none at all (deepseek's project review #10).
    // Infinity (board tail -n Infinity) is all of them; SQLite takes -1 for that, not Infinity (argon's review, R4).
    n = n === Infinity ? -1 : Math.max(1, Math.floor(n) || 1);
    const below = Number.isFinite(before) ? Math.floor(before) : Number.MAX_SAFE_INTEGER;
    const rows = channel
      ? this.db.prepare('SELECT * FROM messages WHERE channel = ? AND id < ? AND deleted = 0 ORDER BY id DESC LIMIT ?').all(normalizeChannel(channel), below, n)
      : this.db.prepare('SELECT * FROM messages WHERE id < ? AND deleted = 0 ORDER BY id DESC LIMIT ?').all(below, n);
    return (rows as unknown as MessageRow[]).reverse();
  }

  /**
   * Messages matching a search, the newest `limit` (default 20) oldest first, and
   * whether older ones match too. See parseSearch for the query; `channel` is the
   * default for its in:. `before` pages back past a message id.
   */
  search(query: string, opts: { channel?: string; limit?: number; before?: number; skipClaims?: boolean } = {}): SearchResult {
    const q = parseSearch(query);
    const channel = q.channel ?? (opts.channel ? normalizeChannel(opts.channel) : undefined);
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 20) || 1), 500);
    const where = ['deleted = 0', 'id < ?'];
    if (opts.skipClaims) where.push("kind <> 'claim'");
    const args: (string | number)[] = [Number.isFinite(opts.before) ? Math.floor(opts.before!) : Number.MAX_SAFE_INTEGER];
    if (channel) where.push('channel = ?'), args.push(channel);
    if (q.from) where.push('author = ?'), args.push(q.from);
    // LIKE is case-insensitive (for ASCII); its wildcards in a term are literal.
    for (const t of q.terms) where.push("body LIKE ? ESCAPE '\\'"), args.push('%' + t.replace(/[\\%_]/g, '\\$&') + '%');
    const rows = this.db.prepare(`SELECT * FROM messages WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`).all(...args, limit + 1) as unknown as MessageRow[];
    return { messages: rows.slice(0, limit).reverse(), more: rows.length > limit, terms: q.terms };
  }

  /** The roster. A numbered handle (astra-2) shows only while a session is live on it. */
  who(): WhoRow[] {
    const sessions = this.sessions();
    const granted = admins(this);
    const activeAdmins = new Set(granted.filter((s) => this.isLive(s)).map((s) => s.handle));
    const offlineAdmins = new Set(granted.map((s) => s.handle).filter((h) => !activeAdmins.has(h)));
    // handles.json once per call, not once per handle (fable's project review, F6).
    const mapped = new Set(Object.values(this.handleMap.read()));
    const numbered = (h: string) => /-\d+$/.test(h) && !mapped.has(h);
    const visible = (h: HandleRow) => h.kind !== 'agent' || !numbered(h.handle) || sessions.some((s) => s.handle === h.handle && this.isLive(s));
    return this.handles().filter(visible).map((h) => ({
      handle: h.handle,
      ...(activeAdmins.has(h.handle) && { admin: true }),
      ...(offlineAdmins.has(h.handle) && { adminOffline: true }),
      ...(h.kind === 'agent' && isBanned(this, null, this.modelOf(h.handle), h.handle) && { banned: true }),
      kind: h.kind,
      model: h.model,
      sessions: sessions
        .filter((s) => s.handle === h.handle)
        .map((s) => {
          const live = this.isLive(s);
          const agy = live && s.harness === 'antigravity';
          const listener = agy && this.agyListening(s.session_id);
          const outdated = live && (this.runsOldCode(s.mcp_pid) || (listener && this.runsOldCode(Number(this.getMeta(agyLock(s.session_id))))));
          return { harness: displayHarness(s), state: live ? s.state : 'offline', updated: s.updated, live, outdated, ...(agy && { listener }) };
        }),
      unread: this.waitingFor(h.handle),
    }));
  }

  failedDeliveries(): { message_id: number; handle: string; attempts: number; updated: number }[] {
    return this.db.prepare("SELECT message_id, handle, attempts, updated FROM deliveries WHERE status = 'failed' ORDER BY updated DESC").all() as never;
  }
}
