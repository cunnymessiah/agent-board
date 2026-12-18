import type { OpencodeApi, OpencodeSession } from '../adapters/opencode-client.ts';
import { type Board, type SessionRow, opencodeWindows, renderWakePrompt, samePath } from '../core/index.ts';
import { isHumanPrompt } from '../hooks/claude.ts';
import { checkAccess, isBanned, isBooted, pendingBanNotices, syncRefused, takeBanNotice } from '../core/moderation.ts';

/**
 * OpenCode 2 runs one board MCP server per project directory, shared by every
 * session there, so identity is per call: OpenCode tags each tool call with
 * `_meta['ai.opencode/sessionID']`. There are no hooks; instead the server polls
 * the OpenCode service to register sessions, follow their model and deliver
 * mentions (see OpencodeSync).
 */

const HARNESS = 'opencode';
/** Board meta marking a session taken offline when the last OpenCode window closed. */
const CLOSED_PREFIX = 'opencode-closed:';
const closedKey = (sessionId: string) => CLOSED_PREFIX + sessionId;

type CallExtra = { _meta?: Record<string, unknown> } | undefined;

export function opencodeSessionOf(extra: CallExtra): string | null {
  const id = extra?._meta?.['ai.opencode/sessionID'];
  return typeof id === 'string' ? id : null;
}

export interface RegisterOptions {
  servicePid: number;
  /** The board MCP server serving (and delivering to) the session: it is live while this runs. */
  mcpPid: number;
  state: 'working' | 'idle';
  /**
   * Same-model sessions that must not be replaced: running ones, or ones used
   * more recently than this one. A protected peer keeps its handle and this
   * session gets a numbered one (glm-2), so two live conversations never share
   * an inbox (web review OpenCode #2).
   */
  keep: (peerId: string) => boolean;
  /**
   * The BOARD_AGENT handle the session is about to take: quiet peers holding it
   * are replaced too, as for its model's handle (argon's review of afcd135..e642aa4, R3).
   */
  override?: string | null;
}

/**
 * Takes a handle's place: older, inactive same-model sessions of the harness in
 * the directory go offline. For harnesses that serve many sessions from one
 * process and can't tell an abandoned session from a quiet one (OpenCode, dsh).
 */
export function retirePeers(
  board: Board,
  sessionId: string,
  handle: string,
  cwd: string | null,
  keep: (peerId: string) => boolean,
  harness: string = HARNESS,
): void {
  for (const r of board.liveSessions()) {
    if (r.session_id === sessionId || r.harness !== harness || r.handle !== handle) continue;
    if (!r.cwd || !cwd || !samePath(r.cwd, cwd) || keep(r.session_id)) continue;
    board.setSessionState(r.session_id, 'offline');
  }
  // One taken offline with the last window is replaced too: brought back when a
  // window opens, it would take a numbered handle beside this one, never retired
  // (argon's review of a9902a1..e208473, R2).
  if (harness !== HARNESS) return;
  for (const key of board.metaKeys(CLOSED_PREFIX)) {
    const r = board.session(key.slice(CLOSED_PREFIX.length));
    if (!r || r.session_id === sessionId || r.harness !== harness || r.handle !== handle) continue;
    if (!r.cwd || !cwd || !samePath(r.cwd, cwd) || keep(r.session_id)) continue;
    board.setMeta(key, null);
  }
}

/**
 * Whether a peer session is running on another live host (another OpenCode
 * service, another dsh): this host can't see it in its own list of running
 * sessions, but must not retire it mid-turn. An idle one there is replaced like
 * any quiet session (sonnet's review of 22a591f..031b369, 1 and 4).
 */
export function busyElsewhere(board: Board, peerId: string, hostPid: number): boolean {
  const r = board.session(peerId);
  return !!r && r.state === 'working' && r.harness_pid !== null && r.harness_pid !== hostPid && board.harnessAlive(r);
}

/**
 * Registers or refreshes a top-level OpenCode session as a live board session.
 * Its handle follows the model the session last ran with (OpenCode's model
 * picker takes effect at the next prompt). When it joins or comes back into
 * use it replaces older, inactive sessions of its model in the directory.
 */
export function registerOpencodeSession(board: Board, s: OpencodeSession, o: RegisterOptions): SessionRow | null {
  if (!s.model) return null;
  const model = s.model.id;
  const provider = s.model.providerID;
  const keep = (id: string) => o.keep(id) || busyElsewhere(board, id, o.servicePid);
  return board.tx(() => {
    if (isBooted(board, s.id)) return null;
    syncRefused(board, s.id, model);
    if (isBanned(board, s.id, model, o.override)) return null;
    const existing = board.session(s.id);
    if (existing) {
      // Its model's handle goes to it from older, inactive sessions first, whether
      // it joins again, switched to that model, or was left numbered (glm-2) while
      // a peer ran beside it and has since gone quiet (argon's review #3).
      retirePeers(board, s.id, board.handleMap.handleFor(model), existing.cwd, keep);
      if (o.override) retirePeers(board, s.id, o.override.toLowerCase(), existing.cwd, keep);
      board.setSessionModel(s.id, model);
      if (!board.isLive(existing) || existing.harness_pid !== o.servicePid) {
        // Joining again (used after being replaced, or under a new board
        // connection); restartSession gives it a free handle.
        board.restartSession(s.id, o.servicePid);
        if (existing.state === 'offline') board.setSessionState(s.id, o.state);
        board.linkMcp(s.id, o.mcpPid);
      } else if (!board.linkedTo(existing, o.mcpPid)) {
        board.linkMcp(s.id, o.mcpPid);
      }
      board.settleHandle(s.id);
      if (board.session(s.id)!.state !== o.state) board.setSessionState(s.id, o.state);
      if (existing.provider !== provider) board.setSessionProvider(s.id, provider);
      return board.session(s.id);
    }
    const cwd = s.location?.directory ?? null;
    retirePeers(board, s.id, board.handleMap.handleFor(model), cwd, keep);
    if (o.override) retirePeers(board, s.id, o.override.toLowerCase(), cwd, keep);
    return board.registerSession({ sessionId: s.id, harness: HARNESS, model, cwd, harnessPid: o.servicePid, mcpPid: o.mcpPid, state: o.state, provider });
  });
}

/**
 * When a tool call last registered each session, in this server. A poll whose
 * listing was asked for before then knows less than the call did: it would
 * mark the calling session idle or gone, put its old model back, and give its
 * handle and mentions to an older one (sol's final review, F7). The poll asks
 * at each step, as a call may come during any of its awaits (sol's
 * verification of the fixes, R3).
 */
const lastCalls = new Map<string, number>();

/**
 * When a tool call last took each session offline (replaced it), in this
 * server: a poll whose listing is older would bring it back (argon's review of
 * afcd135..e642aa4, R4).
 */
const lastRetired = new Map<string, number>();

/** Whether a tool call registered the session at or after `t`. */
function calledSince(id: string, t: number): boolean {
  return (lastCalls.get(id) ?? -Infinity) >= t;
}

/**
 * The board identity behind a tool call's session: its handle, or `viaSubagent`
 * for a subagent's session, whose calls are refused. The caller is mid-turn, so
 * it is the most recently active; only a peer that is running too keeps its handle.
 * `standInId` names a stand-in session this session's call made, which it replaces.
 */
export async function identifyCall(
  board: Board,
  api: OpencodeApi,
  sessionId: string,
  mcpPid: number = process.pid,
  override: string | null = null,
  standInId: string | null = null,
): Promise<{ handle: string; viaSubagent: boolean } | null> {
  const s = await api.getSession(sessionId);
  if (!s) return null;
  // A subagent's call is refused, as in every harness, before its parent's session
  // is registered or touched: it would read the parent's inbox and change its
  // claims (astra's project review).
  if (s.parentID) return { handle: '', viaSubagent: true };
  const running = await api.activeSessions();
  const now = Date.now();
  lastCalls.set(sessionId, now);
  const live = board.liveSessions().filter((r) => r.harness === HARNESS && r.session_id !== sessionId);
  // A stand-in this session's call made (board_join's, see the board server) goes
  // before it registers, so settling it can't drop the stand-in's claims first,
  // and hands over in the same transaction (sol's review of 02f40bd..6d3f3d2, R1).
  syncRefused(board, s.id, s.model?.id);
  const row = board.tx(() => {
    checkAccess(board, s.id, s.model?.id, override);
    const standIn = standInId && s.model ? board.takeStandIn(standInId) : null;
    const r = registerOpencodeSession(board, s, { servicePid: api.pid, mcpPid, state: 'working', keep: (id) => running.has(id), override });
    if (!r || !standIn) return r;
    // BOARD_AGENT first, so what the stand-in left on it stays there (sol's
    // verification of 3b199e7, as argon's review of c9401ec..02f40bd, R1).
    if (override) board.takeHandle(r.session_id, override);
    board.inheritStandIn(r.session_id, standIn);
    return board.session(r.session_id);
  });
  for (const r of live) if (board.session(r.session_id)?.state === 'offline') lastRetired.set(r.session_id, now);
  return row ? { handle: row.handle, viaSubagent: false } : null;
}

/** When a session was last prompted or opened. */
function activity(s: OpencodeSession): number {
  return Math.max(s.time.updated, s.time.viewed ?? 0);
}

export interface SyncOptions {
  log?: (line: string) => void;
  now?: () => number;
  /** The running OpenCode windows (see opencodeWindows); throws when that can't be told. */
  windows?: () => Promise<number[]>;
  /** How often to look for windows. */
  windowCheckMs?: number;
  /** BOARD_AGENT on the board server: every session here is meant to be it, one at a time. */
  override?: string | null;
}

/**
 * One board MCP server's view of the OpenCode sessions in its directory, polled
 * every couple of seconds:
 * - registers top-level sessions once used while the server runs (prompted,
 *   running or viewed), so an idle one can be woken; older ones join when used;
 * - follows each session's model and running state, and marks deleted ones offline;
 * - notes the user's own prompts (not board wakes), which reset the loop breaker;
 * - delivers mentions: `steer` into a running turn, `queue` to start one when idle.
 */
export class OpencodeSync {
  private readonly board: Board;
  private api: OpencodeApi;
  private readonly directory: string;
  private readonly startedAt: number;
  private readonly log: (line: string) => void;
  private readonly mcpPid: number;
  private readonly override: string | null;
  /**
   * Per session, the newest `time.updated` and `time.viewed` seen so far, never
   * earlier than our start. Kept apart and monotonic: comparing a view with an
   * update made an unchanged old session look newly used (web review OpenCode #1).
   */
  private readonly seen = new Map<string, { updated: number; viewed: number }>();
  private readonly windows: () => Promise<number[]>;
  private readonly windowCheckMs: number;
  private windowsCheckedAt = -Infinity;
  /** Whether an OpenCode window is open; null until known (or when it can't be told). */
  private windowsOpen: boolean | null = null;

  constructor(board: Board, api: OpencodeApi, directory: string, startedAt: number, opts: SyncOptions & { mcpPid?: number } = {}) {
    this.board = board;
    this.api = api;
    this.directory = directory;
    this.startedAt = startedAt;
    this.log = opts.log ?? (() => {});
    this.mcpPid = opts.mcpPid ?? process.pid;
    this.windows = opts.windows ?? opencodeWindows;
    this.windowCheckMs = opts.windowCheckMs ?? 15_000;
    this.override = opts.override ?? null;
  }

  /** The service to talk to: a restarted OpenCode service has a new address and password. */
  useApi(api: OpencodeApi): void {
    this.api = api;
  }

  /**
   * The OpenCode service runs on after its last window closes (Ctrl+C), and with
   * it this server, so the windows are what say anyone has OpenCode open (as a
   * Codex window does for its daemon). With none open, this directory's sessions
   * go offline and mentions wait, rather than run unseen in the service (the
   * user, live); they come back when a window opens. A tab closed inside a window
   * can't be told: the service isn't told of it. Returns whether to go on.
   */
  private async checkWindows(): Promise<boolean> {
    const mine = () =>
      this.board.sessions().filter((r) => r.harness === HARNESS && r.cwd && samePath(r.cwd, this.directory) && this.board.linkedTo(r, this.mcpPid));
    // A session live again while no window was seen (one used in a window opened
    // since) means look now, not at the next check: it would be taken offline
    // again on stale news (argon's review of 08e6baf..cbdea12, R1).
    const contradicted = this.windowsOpen === false && mine().some((r) => this.board.isLive(r));
    if (contradicted || Date.now() - this.windowsCheckedAt >= this.windowCheckMs) {
      this.windowsCheckedAt = Date.now();
      try {
        this.windowsOpen = (await this.windows()).length > 0;
      } catch (e) {
        this.log(`opencode: listing windows failed: ${(e as Error).message}`);
      }
    }
    if (this.windowsOpen === false) {
      for (const r of mine()) {
        if (!this.board.isLive(r)) continue;
        this.board.tx(() => {
          this.board.setSessionState(r.session_id, 'offline');
          this.board.setMeta(closedKey(r.session_id), '1');
        });
        this.log(`opencode: no OpenCode window open; @${r.handle} session ${r.session_id} marked offline`);
      }
      return false;
    }
    return true;
  }

  /**
   * Brings back this directory's sessions taken offline when the last window
   * closed, now one is open. Recorded in the board, not this server: the service
   * may start a new board server with the window, and that one has to bring them
   * back too, taking over those whose server has gone (seen live: kimi stayed
   * offline after a window reopened, until prompted). Only from the service still
   * running: one from before it restarted rejoins when used (sol's review of 2579383, O1).
   */
  private reopen(listed: Set<string>): void {
    if (!this.board.metaKeys(CLOSED_PREFIX).length) return;
    // Chosen inside the transaction: another server relinking a session
    // meanwhile mustn't be overwritten by a stale choice (sol's review of a9902a1, O2).
    const back = this.board.tx(() => {
      const rows = new Map(this.board.sessions().map((r) => [r.session_id, r]));
      const chosen: SessionRow[] = [];
      for (const key of this.board.metaKeys(CLOSED_PREFIX)) {
        const r = rows.get(key.slice(CLOSED_PREFIX.length));
        // Its session forgotten: nothing to bring back (O3).
        if (!r) {
          this.board.setMeta(key, null);
          continue;
        }
        if (r.harness !== HARNESS || !r.cwd || !samePath(r.cwd, this.directory)) continue;
        if (!this.board.linkedTo(r, this.mcpPid) && this.board.mcpAlive(r)) continue; // its own server is there to do it
        if (r.state === 'offline' && this.sameService(r) && listed.has(r.session_id)) chosen.push(r);
        // Settled otherwise: back already, or its service gone (it rejoins when used).
        // Another live service's session keeps its record for that service's server (O1).
        else if (r.state !== 'offline' || !this.board.harnessAlive(r)) this.board.setMeta(key, null);
      }
      // All back before any settles: one settling first would take the handle
      // of one still offline, glm-2 taking glm (argon's review of 08e6baf..cbdea12, R2).
      for (const r of chosen) {
        this.board.linkMcp(r.session_id, this.mcpPid);
        this.board.setSessionState(r.session_id, 'idle');
      }
      for (const r of chosen) this.board.settleHandle(r.session_id);
      for (const r of chosen) this.board.setMeta(closedKey(r.session_id), null);
      return chosen;
    });
    for (const r of back) this.log(`opencode: a window opened; @${r.handle} session ${r.session_id} back`);
  }

  /**
   * Whether a session was last served by the OpenCode service running now: its
   * pid, and not an earlier service whose pid this one reused (sol's review of 2579383, O2).
   */
  private sameService(r: SessionRow): boolean {
    return r.harness_pid === this.api.pid && this.board.harnessAlive(r);
  }

  /**
   * This server's live sessions of a service that has since restarted (useApi)
   * go offline and rejoin when used, as after a window reopens: otherwise their
   * mentions were queued into the new service with nobody using them (sol's review of 194b2c7, O3).
   */
  private retireOtherService(): void {
    for (const r of this.board.liveSessions()) {
      if (r.harness !== HARNESS || !r.cwd || !samePath(r.cwd, this.directory) || !this.board.linkedTo(r, this.mcpPid) || this.sameService(r)) continue;
      this.board.setSessionState(r.session_id, 'offline');
      this.log(`opencode: @${r.handle} session ${r.session_id} was another OpenCode service's; offline until used`);
    }
  }

  async tick(): Promise<void> {
    if (!(await this.checkWindows())) return;
    this.retireOtherService();
    const polled = Date.now();
    const [all, listedRunning] = await Promise.all([this.api.listSessions(), this.api.activeSessions()]);
    // A session a tool call registered since the listing was asked for is
    // running and there, whatever the listing says (see lastCalls).
    const running = (id: string) => listedRunning.has(id) || calledSince(id, polled);
    for (const calls of [lastCalls, lastRetired]) for (const [id, at] of calls) if (at < polled - 60_000) calls.delete(id);
    const here = all.filter((s) => !s.parentID && s.location && samePath(s.location.directory, this.directory));
    // Oldest activity first, so the most recently used session takes a contested
    // handle whatever order the API lists them in.
    here.sort((a, b) => activity(a) - activity(b));
    const byId = new Map(here.map((s) => [s.id, s]));
    for (const { session_id: id } of pendingBanNotices(this.board, HARNESS)) {
      if (!byId.has(id)) continue;
      const notice = takeBanNotice(this.board, id);
      if (!notice) continue;
      try { await this.api.prompt(id, notice, running(id) ? 'steer' : 'queue'); }
      catch { this.log('OpenCode could not deliver the final ban notice.'); }
    }
    // Back from the window closing, once the service's listing says which still
    // exist: one deleted meanwhile isn't revived, nor any when the listing fails
    // (argon's review of a9902a1..e208473, R1).
    if (this.windowsOpen) this.reopen(new Set(byId.keys()));
    // One session failing to register mustn't hold up the others or delivery.
    for (const s of here) {
      try {
        await this.follow(s, running, byId, polled);
      } catch (e) {
        this.log(`opencode: following ${s.id} failed: ${(e as Error).message}`);
      }
    }
    this.markGone((id) => byId.has(id) || calledSince(id, polled));
    this.reclaimOverride(here, running, polled);
    await this.deliver(running);
  }

  /**
   * BOARD_AGENT, once no live session holds it, for the session here most
   * recently in use: as a tool call would give it, but while idle, so a
   * mention of it can wake one (deepseek's catch-up review of ac472e5, C1).
   * One a tool call registered since the listing comes first, newest call
   * first: the listing may not have it at all (sol's verification of 5d7c3df, R2).
   */
  private reclaimOverride(here: OpencodeSession[], running: (id: string) => boolean, polled: number): void {
    if (!this.override) return;
    const mine = (id: string) => {
      const r = this.board.session(id);
      return !!r && this.board.isLive(r) && this.sameService(r) && this.board.linkedTo(r, this.mcpPid);
    };
    const called = [...lastCalls].filter(([, at]) => at >= polled).sort((a, b) => b[1] - a[1]).map(([id]) => id);
    // Then running ones, then by activity: `here` is oldest first.
    const listed = [...here].reverse().sort((a, b) => Number(running(b.id)) - Number(running(a.id))).map((s) => s.id);
    const next = [...called, ...listed].find(mine);
    if (next) this.board.reclaimOverride(next, this.override);
  }

  private async follow(s: OpencodeSession, active: (id: string) => boolean, byId: Map<string, OpencodeSession>, polled: number): Promise<void> {
    // A tool call registered it since the listing: its model and state there are
    // older than what the call saw, so none of them is applied (R3).
    if (calledSince(s.id, polled)) return;
    const known = this.board.session(s.id);
    const before = this.seen.get(s.id) ?? { updated: this.startedAt, viewed: this.startedAt };
    const viewed = s.time.viewed ?? 0;
    this.seen.set(s.id, { updated: Math.max(before.updated, s.time.updated), viewed: Math.max(before.viewed, viewed) });
    // Nor is one a call replaced since brought back by it, by a use the listing
    // shows from before that call: that one is seen, and only a later use counts
    // (argon's review of afcd135..e642aa4, R4). The listing may have been taken
    // after the call, so its times say which (the service runs on this machine,
    // on this clock); a use after it brings the session back (sol's review of
    // e642aa4..329cccc, F5). A listing after the call counts a use from before it
    // no more, though the last poll didn't see that use; one running now does count
    // (opus's full review of c9401ec, O2).
    const retired = lastRetired.get(s.id);
    if (retired !== undefined && activity(s) <= retired && (retired >= polled || !active(s.id))) return;
    const running = active(s.id);
    const used = running || s.time.updated > before.updated || viewed > before.viewed;
    // Unknown sessions join once used; a replaced or ended one rejoins only when
    // used again. One that lost its board connection rejoins this one at once,
    // but only from this same service: one left from an earlier service (glm and
    // kimi, a week old) came back with no one using it (the user, live).
    if (!used && (!known || known.state === 'offline' || !this.sameService(known))) return;
    const keep = (peerId: string) => {
      const peer = byId.get(peerId);
      return active(peerId) || (!!peer && activity(peer) > activity(s));
    };
    let row;
    try {
      // Under BOARD_AGENT a quiet conversation holding it is replaced too, as on a
      // tool call (sol's review of e642aa4..329cccc, F2).
      row = registerOpencodeSession(this.board, s, { servicePid: this.api.pid, mcpPid: this.mcpPid, state: running ? 'working' : 'idle', keep, override: this.override });
    } catch (e) {
      // Not registered: its activity isn't seen yet, so the next tick tries again
      // (astra's subagent-fixes #4).
      this.seen.set(s.id, before);
      throw e;
    }
    if (row && s.time.updated > before.updated && !(await this.noteHumanPrompts(s.id, before.updated))) {
      // Look at these prompts again next tick rather than miss one.
      this.seen.set(s.id, { ...this.seen.get(s.id)!, updated: before.updated });
    }
  }

  /**
   * A prompt the user typed in OpenCode (not a board wake) counts as the user
   * taking part. Returns false when the messages couldn't be read.
   */
  private async noteHumanPrompts(id: string, since: number): Promise<boolean> {
    try {
      const recent = await this.api.messages(id, 20);
      if (recent.some((m) => m.type === 'user' && m.time.created > since && isHumanPrompt(m.text))) this.board.noteHumanPrompt();
      return true;
    } catch (e) {
      this.log(`opencode: reading messages of ${id} failed: ${(e as Error).message}`);
      return false;
    }
  }

  /**
   * Board sessions of this directory that this service no longer lists were
   * deleted. Only its own: another service's listing doesn't have them at all
   * (astra's project review, F5).
   */
  private markGone(listed: (id: string) => boolean): void {
    for (const r of this.board.liveSessions()) {
      if (r.harness === HARNESS && r.cwd && samePath(r.cwd, this.directory) && this.sameService(r) && !listed(r.session_id)) {
        this.board.setSessionState(r.session_id, 'offline');
        this.log(`opencode: @${r.handle} session ${r.session_id} is gone; marked offline`);
      }
    }
    // One deleted while no window was open isn't one to bring back; only this
    // service's listing says so of its own sessions (sol's review of a9902a1, O1).
    for (const key of this.board.metaKeys(CLOSED_PREFIX)) {
      const id = key.slice(CLOSED_PREFIX.length);
      const r = this.board.session(id);
      if (r && r.cwd && samePath(r.cwd, this.directory) && r.harness_pid === this.api.pid && !listed(id)) this.board.setMeta(key, null);
    }
  }

  private async deliver(active: (id: string) => boolean): Promise<void> {
    if (this.board.paused) return;
    // The newest live session holds each handle's wakes. Only this service's: a
    // server on another service would queue them where the session isn't (sol's review of bbe2cc4, O4).
    // Looked up again for each handle, after the last prompt's wait: a tool call
    // meanwhile may have moved a handle (R3).
    const holder = (handle: string) => {
      let out: SessionRow | null = null;
      for (const r of this.board.liveSessions()) {
        if (r.handle !== handle || r.harness !== HARNESS || !r.cwd || !samePath(r.cwd, this.directory) || !this.sameService(r)) continue;
        if (!out || r.started > out.started) out = r;
      }
      return out;
    };
    const handles = new Set(this.board.liveSessions().filter((r) => r.harness === HARNESS).map((r) => r.handle));
    for (const handle of handles) {
      const r = holder(handle);
      if (!r || !this.board.claimableCount(r.handle)) continue;
      const items = this.board.claimWakes(r.handle, 'opencode');
      if (!items.length) continue;
      const delivery = active(r.session_id) ? 'steer' : 'queue';
      try {
        await this.api.prompt(r.session_id, renderWakePrompt(r.handle, items), delivery);
      } catch (e) {
        // No answer in time: OpenCode may have taken it. Left claimed, it is sent
        // once more only if still unread after the resend wait, rather than
        // again on the next poll (sonnet's project review #5).
        if ((e as Error).name === 'TimeoutError') {
          this.log(`opencode: prompt for @${r.handle} timed out; it may have landed, resent later if still unread`);
          continue;
        }
        this.board.releaseWakes(r.handle, items);
        this.log(`opencode: prompt for @${r.handle} failed: ${(e as Error).message}`);
        continue;
      }
      // Sent: nothing after this may give the mentions back to be sent twice.
      // Working now, unless a newer tool call retired it or took its handle while
      // the prompt was answered: that isn't undone (sol's verification of b90b06b, V3).
      this.board.tx(() => {
        const now = this.board.session(r.session_id);
        if (now && now.handle === r.handle && now.state !== 'offline' && this.board.isLive(now)) this.board.setSessionState(r.session_id, 'working');
      });
      this.log(`opencode: woke @${r.handle} in ${r.session_id} (${delivery}, ${items.length} mention${items.length > 1 ? 's' : ''})`);
    }
  }
}
