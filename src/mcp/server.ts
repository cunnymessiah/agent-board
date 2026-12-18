import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import type { CodexThread } from '../adapters/codex-client.ts';
import { type OpencodeApi, OpencodeService, readServiceInfo } from '../adapters/opencode-client.ts';
import { Board, BoardError, NoRoomError, type ProcInfo, RECONCILE_LOCK, type SessionRow, type StartedProc, ancestors, checkModelId, codexEndKey, codexWindows, pidAlive, procOf, reconcileRooms, resolveRoom, samePath, startupCode } from '../core/index.ts';
import { AGY_WRONG_ROOM, agyCaller, agyIdentity, agyRoom } from '../antigravity/session.ts';
import { gravityBridge } from '../antigravity/gravity.ts';
import { AccessDenied, checkAccess } from '../core/moderation.ts';
import { claudeCurrentKey } from '../core/board.ts';
import { INSTRUCTIONS, SUBAGENT_REFUSAL, TOOLS, type AgentCaller, asAgent, channelAction, claimAction, deleteAction, editAction, postAction, readAction, roleAction, whoAction } from '../tools/actions.ts';
import { OpencodeSync, identifyCall, opencodeSessionOf } from './opencode-session.ts';

const VERSION = '0.1.0';

/** A tool call from a Codex subagent's thread: refused outright, never treated as unknown identity. */
class SubagentCall extends BoardError {
  constructor() {
    super(SUBAGENT_REFUSAL);
  }
}

/** A Codex thread that couldn't be registered (no model yet): rolls back the adoption it was part of. */
class NotRegistered extends Error {}

/**
 * Which board session this MCP server speaks for. Normally that is the session a
 * harness hook registered (found through the harness process, our parent); without
 * hooks it is a provisional session of our own, created by env or board_join.
 */
class Identity {
  readonly provisionalId = `mcp-${process.pid}-${Date.now()}`;
  sessionId: string | null = null;
  private chain: ProcInfo[] | null = null;

  /** Our parent first (cheap); the full ancestor chain only if that finds nothing. */
  candidatePids(full: boolean): number[] {
    if (!full) return [process.ppid];
    return this.ancestors().map((p) => p.pid);
  }

  /** Our ancestors, listed once (a process-table query on Windows). */
  ancestors(): ProcInfo[] {
    this.chain ??= ancestors();
    return this.chain;
  }
}

export async function runMcpServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // Fingerprint the code now, as it loads: the board opens only at the first tool
  // call, and code changed on disk by then isn't what this process runs.
  startupCode();
  const harness = env.BOARD_HARNESS ?? 'unknown';
  // Antigravity, Codex and OpenCode identify conversations separately from PID linking.
  const agy = harness === 'antigravity';
  const hooked = harness !== 'codex' && harness !== 'opencode' && !agy;
  let workspace = process.cwd();
  const identity = new Identity();
  let board: Board | null = null;

  const server = new McpServer({ name: 'board', version: VERSION }, { instructions: INSTRUCTIONS });
  const gravity = agy && env.BOARD_GRAVITY_CONVERSATION ? gravityBridge(server.server, getBoard, env, () => workspace) : null;

  function conversationOf(meta?: Record<string, unknown>) {
    const caller = agyCaller(meta);
    if (!gravity) return caller;
    if (caller && (caller.subagent || caller.id !== gravity.id)) throw new SubagentCall();
    return { id: gravity.id, subagent: false } as const;
  }

  /**
   * The board, opened at the first call. One opening, however many calls ask
   * at once (parallel tool calls, a timer): each opened one before, and all but
   * the last were never closed (opus's final review, F13).
   */
  let opening: Promise<Board> | null = null;
  function getBoard(): Promise<Board> {
    if (board) return Promise.resolve(board);
    opening ??= openBoard().finally(() => (opening = null));
    return opening;
  }

  async function openBoard(): Promise<Board> {
    let cwd = process.cwd();
    if (server.server.getClientCapabilities()?.roots) {
      try {
        const { roots } = await server.server.listRoots();
        const fileRoot = roots.find((r) => r.uri.startsWith('file:'));
        if (fileRoot) cwd = fileURLToPath(fileRoot.uri);
      } catch {
        // Fall back to the process cwd.
      }
    }
    try {
      const room = agy ? agyRoom(cwd, env.BOARD_AGY_ROOM_ID, env) : resolveRoom(cwd, env, { create: 'never' });
      board = Board.open(room);
    } catch (e) {
      if (agy && e instanceof NoRoomError) throw new BoardError(`Antigravity reported ${cwd}. ${AGY_WRONG_ROOM}`);
      throw e;
    }
    workspace = cwd;
    board.registerProcess('mcp');
    // Lazily: the process table is listed only when debugging (fable's project review, F5).
    debug('startup', () => ({
      ppid: process.ppid,
      cwd: process.cwd(),
      ancestors: ancestors().map((a) => `${a.pid}:${a.name}`),
      env: Object.keys(env).filter((k) => /CODEX|OPENCODE|THREAD|SESSION|CLAUDE_PID/i.test(k)),
    }));
    return board;
  }

  /** While developing, `.board/debug` makes the server log how it was started and called. */
  function debug(event: string, data: Record<string, unknown> | (() => Record<string, unknown>)): void {
    if (!board || !existsSync(join(board.room.dir, 'debug'))) return;
    try {
      const fields = typeof data === 'function' ? data() : data;
      appendFileSync(join(board.room.dir, 'debug.log'), JSON.stringify({ at: new Date().toISOString(), mcp: event, pid: process.pid, harness, ...fields }) + '\n');
    } catch {
      // Best effort.
    }
  }

  function debugCall(tool: string, extra: { _meta?: unknown; sessionId?: string; requestInfo?: unknown }): void {
    firstCallAt ??= Date.now();
    debug('call', { tool, meta: extra?._meta ?? null, transportSession: extra?.sessionId ?? null, session: identity.sessionId });
  }
  /** When this server started, and when its first tool call came. */
  const serverStartedAt = Date.now();
  let firstCallAt: number | null = null;
  /**
   * Started by its first tool call: Codex 0.172 starts MCP servers lazily
   * (`mcp_lazy_stdio_startup`), so the thread had been open a while, and what this
   * server saw loaded "at its start" says nothing about a resume (the user, live, Nov 26).
   */
  // Within a second: a lazily started server's first call comes in milliseconds (13 ms
  // live), a server started with its thread waits for a prompt and the model's reply.
  const startedByCall = () => firstCallAt !== null && firstCallAt - serverStartedAt <= 1000;

  /**
   * The fallback when the harness pid can't be matched (no CLAUDE_PID, a
   * process table that can't be read): the one live session of this harness in
   * this directory with no board server of its own. Only when it is the only
   * one, so two sessions in one directory are never crossed (fable's project
   * review, F2).
   */
  function unlinkedHere(b: Board): SessionRow | null {
    // When our parent started, so the session doesn't come back to life with a
    // process that later gets its pid (deepseek's catch-up review of ac472e5, C3).
    // Listed before the write lock; already, when pid matching came first.
    const parent = identity.ancestors().find((p) => p.pid === process.ppid);
    // Chosen and linked under the write lock: two servers in one directory can't
    // both take the same session (sol's catch-up review, R3).
    return b.tx(() => {
      // Not a conversation its Claude process has left, linked earlier or not
      // (argon's review of ac472e5..a8c2708, R1a).
      const live = b.liveSessions().filter((s) => s.harness === harness && !b.leftBehind(s));
      // The one it linked on an earlier call is ours now, whatever else turned up
      // since (fable's verification of d7d141b); never the server's own session,
      // which stands in until a real one turns up (argon's review of b8c7daf, R1).
      // The newest, should two ever be linked to this server (deepseek's review, nit).
      const mine = live
        .filter((s) => s.session_id !== identity.provisionalId && b.linkedTo(s, process.pid))
        .sort((x, y) => y.started - x.started)[0];
      if (mine) return mine;
      const cwd = process.cwd();
      // Only one whose harness process is unknown: one with a live harness pid would
      // have matched by pid if it were ours, so it is another window's (deepseek's
      // review of e5147a4..68b63a2, D2: a fresh session's first turn took it).
      const found = live.filter((s) => !!s.cwd && samePath(s.cwd, cwd) && !b.mcpAlive(s) && s.harness_pid === null);
      if (found.length !== 1) return null;
      b.linkMcp(found[0].session_id, process.pid);
      // Its harness is the process that started this server: recorded, the
      // session ends with it, not stays live with nothing behind it once this
      // server exits and unlinks (opus's final review, F10).
      b.db
        .prepare('UPDATE sessions SET harness_pid = ?, harness_proc = ? WHERE session_id = ? AND harness_pid IS NULL')
        .run(process.ppid, procOf(process.ppid, parent?.started ?? null), found[0].session_id);
      return b.session(found[0].session_id);
    });
  }

  /** Finds the hook-registered session of our harness process and links it to this server. */
  function linkHookSession(b: Board): string | null {
    const s =
      b.sessionForHarnessPids(harness, identity.candidatePids(false)) ??
      b.sessionForHarnessPids(harness, identity.candidatePids(true)) ??
      unlinkedHere(b);
    if (!s) {
      // The session it spoke for isn't its harness's any more (its Claude process
      // moved to a conversation not registered yet): no identity until that one
      // is, so board_join can stand in (argon's review of ac472e5..a8c2708, R1a).
      if (identity.sessionId && identity.sessionId !== identity.provisionalId) identity.sessionId = null;
      return null;
    }
    if (!b.linkedTo(s, process.pid)) b.linkMcp(s.session_id, process.pid);
    identity.sessionId = s.session_id;
    // The provisional session (from board_join) held the model's handle, so the
    // hook's session got a numbered one: it takes the handle and its mentions back (opus review, P2-3).
    return dropProvisional(b, s.session_id) || s.handle;
  }

  type CallExtra = { _meta?: Record<string, unknown> } | undefined;

  /** Codex tags every tool call with the calling thread: `_meta['x-codex-turn-metadata'].session_id`. */
  function codexThreadOf(extra: CallExtra): string | null {
    const meta = extra?._meta?.['x-codex-turn-metadata'] as { session_id?: unknown } | undefined;
    return typeof meta?.session_id === 'string' ? meta.session_id : null;
  }

  /** The thread adopted by startup discovery, until a tool call confirms or corrects it. */
  let discovered: { id: string; created: boolean } | null = null;

  /**
   * Threads loaded here as this server started that discovery saw no sign had
   * just opened. If ours turns out to be one, discovery missed its resume: a
   * Codex update may have changed what a resume leaves (see noteResumeDetection).
   */
  const unrecognisedAtStart = new Set<string>();
  /** The thread adopted after startup by a hook or a tool call, not by discovery; and whether a miss was recorded. */
  let adoptedLate: string | null = null;
  let missNoted = false;

  /**
   * Records a missed resume once both are known, whichever comes second: the
   * thread adopted late, and discovery having seen it at our start. A first
   * tool call can win the race against discovery (sol's review of 9f95612, R2).
   */
  async function checkMissedResume(b: Board): Promise<void> {
    if (missNoted || !adoptedLate || discovered || !unrecognisedAtStart.has(adoptedLate)) return;
    if (startedByCall()) {
      debug('resume-unjudged', { thread: adoptedLate, reason: 'started by its first tool call (lazy MCP startup)' });
      missNoted = true;
      return;
    }
    // Noted once written, and a failed write (a busy board) is tried again at the
    // next check, each supervision tick, rather than failing the call that adopted
    // the thread (deepseek's review of 64dfe65..1ced7c6, N1, and its residual).
    try {
      const { noteResumeDetection, rolloutApprovalsReviewer } = await import('./codex-session.ts');
      const { DaemonCodexApi } = await import('../waker/index.ts');
      // Only a thread whose approvals Codex's guardian reviews leaves a sign of a
      // resume; one the user approves leaves none, so missing it says nothing of
      // a Codex update (seen live Nov 2: an approvals_reviewer "user" session).
      const api = new DaemonCodexApi();
      let reviewer: string | null = null;
      try {
        reviewer = rolloutApprovalsReviewer((await api.readThread(adoptedLate)).path);
      } finally {
        api.close();
      }
      if (reviewer === 'user') debug('resume-undetectable', { thread: adoptedLate, reviewer });
      else {
        noteResumeDetection(b, false);
        debug('resume-missed', { thread: adoptedLate, reviewer });
      }
      missNoted = true;
    } catch (e) {
      debug('resume-missed-unrecorded', { thread: adoptedLate, error: (e as Error).message });
    }
  }

  /** The OpenCode session whose call made this server's stand-in session, as the call said (see opencodeCaller). */
  let standInFor: string | null = null;

  /** Undoes a startup adoption that a tool call's metadata showed was wrong (review #1). */
  function dropWrongDiscovery(b: Board, actual: string): void {
    if (!discovered || discovered.id === actual) return;
    const s = b.session(discovered.id);
    if (s && s.mcp_pid === process.pid) {
      if (discovered.created) b.deleteSession(discovered.id);
      else b.db.prepare('UPDATE sessions SET mcp_pid = NULL, mcp_proc = NULL WHERE session_id = ?').run(discovered.id);
    }
    // Not ours after all: nothing may fall back to it (astra's subagent-fixes #3 recheck).
    if (identity.sessionId === discovered.id) identity.sessionId = null;
    debug('discovery-corrected', { wrong: discovered.id, actual });
    discovered = null;
  }

  /**
   * The session board_join made while the Codex daemon couldn't say which thread
   * this is (or before a Claude conversation's hooks registered it): once the
   * real one is known it goes, or it would keep the handle (and its mentions)
   * from the real one (deepseek's project review #3); what it was sent goes to
   * the real one (opus's full review of c9401ec, O1). Returns the real one's
   * handle, or null when there was none.
   */
  function dropProvisional(b: Board, sessionId: string): string | null {
    return b.replaceStandIn(identity.provisionalId, sessionId, env.BOARD_AGENT || null);
  }

  /** Whether each thread a call came from is a subagent's, as the daemon said; asked once per thread. */
  const subagentThreads = new Map<string, boolean>();

  async function isSubagentThread(threadId: string): Promise<boolean> {
    const known = subagentThreads.get(threadId);
    if (known !== undefined) return known;
    const { DaemonCodexApi } = await import('../waker/index.ts');
    const api = new DaemonCodexApi();
    try {
      const child = !!(await api.readThread(threadId)).parentThreadId;
      subagentThreads.set(threadId, child);
      return child;
    } catch {
      // The daemon can't say now (not running): this call is judged by identity
      // alone, as before, and the next one asks again; only answers are kept
      // (sol's final-batch review R1).
      return false;
    } finally {
      api.close();
    }
  }

  /**
   * Refuses a call from a Codex subagent's thread, whatever would identify it
   * otherwise: a session row for it (registered by older code), or a
   * BOARD_MODEL/BOARD_AGENT override (sol's final-batch review).
   */
  async function refuseSubagent(extra: CallExtra): Promise<void> {
    if (agy && conversationOf(extra?._meta)?.subagent) throw new SubagentCall();
    const thread = harness === 'codex' ? codexThreadOf(extra) : null;
    if (thread && (await isSubagentThread(thread))) throw new SubagentCall();
    // An OpenCode subagent too, under an override, which skips the session lookup
    // that refuses it otherwise (sonnet's review of 22a591f..031b369, 3).
    if (harness === 'opencode' && (env.BOARD_AGENT || env.BOARD_MODEL)) {
      const id = opencodeSessionOf(extra);
      const api = id ? opencodeApi() : null;
      if (id && api && (await api.getSession(id))?.parentID) throw new SubagentCall();
    }
  }

  /**
   * BOARD_AGENT on this server names the thread it links, also one its hooks or an
   * earlier server registered under its model's handle, as soon as it links: a
   * mention of that handle must reach the thread before its first tool call
   * (argon's review of dad49b4, F1).
   */
  function overrideHandle(b: Board, threadId: string): void {
    if (env.BOARD_AGENT) b.takeHandle(threadId, env.BOARD_AGENT);
  }

  /**
   * Registers (or relinks) a Codex thread as this server's session, reading it
   * from the daemon. Throws SubagentCall for a subagent's thread: it is never
   * adopted, not as a numbered handle of its own, nor as its parent, whose owner
   * and lifecycle belong to the parent's own board server; and it must not fall
   * back to this server's identity or board_join either (astra's subagent-fixes
   * #3). Discovery skips child threads the same way.
   */
  async function adoptCodexThread(b: Board, threadId: string, fromDiscovery = false): Promise<string | null> {
    const handle = await adoptCodexThreadNow(b, threadId, fromDiscovery);
    // Found only now (a prompt's hook or a tool call), though it was loaded here at our start.
    if (handle && !fromDiscovery && !adoptedLate) {
      adoptedLate = threadId;
      await checkMissedResume(b);
    }
    return handle;
  }

  async function adoptCodexThreadNow(b: Board, threadId: string, fromDiscovery: boolean): Promise<string | null> {
    checkAccess(b, threadId);
    const existing = b.session(threadId);
    // One whose board server died comes back through registerThread (argon's review #2).
    if (existing && existing.state !== 'offline' && b.isLive(existing)) {
      if (!fromDiscovery) dropWrongDiscovery(b, threadId);
      dropProvisional(b, threadId);
      if (!b.linkedTo(existing, process.pid)) b.linkMcp(threadId, process.pid);
      identity.sessionId = threadId;
      if (fromDiscovery) discovered = { id: threadId, created: false };
      overrideHandle(b, threadId);
      return b.session(threadId)?.handle ?? existing.handle;
    }
    const { DaemonCodexApi } = await import('../waker/index.ts');
    const { registerThread } = await import('./codex-session.ts');
    const api = new DaemonCodexApi();
    try {
      const thread = await api.readThread(threadId);
      subagentThreads.set(threadId, !!thread.parentThreadId);
      // Checked before anything changes: a subagent's call says nothing about
      // which thread this server belongs to.
      if (thread.parentThreadId) throw new SubagentCall();
      if (!fromDiscovery) dropWrongDiscovery(b, threadId);
      // The stand-in goes before the thread registers, so it doesn't hold the
      // thread's handle, and hands over to it, all in one transaction: one that
      // doesn't register (no model yet) or fails keeps the stand-in, and no other
      // session takes its handle in between (sol's review of 414023f, R4).
      const s = (() => {
        try {
          return b.tx(() => {
            const standIn = b.takeStandIn(identity.provisionalId);
            const row = registerThread(b, thread, process.pid, process.ppid, env.BOARD_AGENT || null);
            if (!row) throw new NotRegistered();
            // BOARD_AGENT first, so what the stand-in left on it stays there (argon's review of c9401ec..02f40bd, R1).
            overrideHandle(b, row.session_id);
            if (standIn) b.inheritStandIn(row.session_id, standIn);
            return row;
          });
        } catch (e) {
          if (e instanceof NotRegistered) return null;
          throw e;
        }
      })();
      if (!s) return null;
      identity.sessionId = s.session_id;
      if (fromDiscovery) discovered = { id: threadId, created: !existing };
      const handle = b.session(s.session_id)?.handle ?? s.handle;
      debug('adopted', { thread: threadId, handle, fromDiscovery });
      return handle;
    } finally {
      api.close();
    }
  }

  /**
   * Resolves this session's handle on every call, so a model switch or a new
   * harness session (after /clear) takes effect at once. Throws an error telling
   * the agent to call board_join when nothing identifies it.
   */
  /** The OpenCode service, found through the state file it writes; looked up again until it is up. */
  let opencode: OpencodeService | null = null;
  function opencodeApi(): OpencodeApi | null {
    // Found again once the one we had exits, or the state file names another: a
    // restarted service has a new port and password, and the old pid may be
    // another process's by now (sol's final review, F5). A state file that
    // can't be read just now (half written) leaves a live one in use.
    const info = readServiceInfo(env);
    if (!opencode || !pidAlive(opencode.pid) || (info && !opencode.describes(info))) opencode = info ? new OpencodeService(info) : null;
    return opencode;
  }

  /**
   * OpenCode shares this server across every session in the directory, so each
   * call names its session; a placeholder from an earlier board_join is dropped.
   */
  async function opencodeCaller(b: Board, extra: CallExtra): Promise<{ handle: string; viaSubagent: boolean } | null> {
    const sessionId = opencodeSessionOf(extra);
    const api = sessionId ? opencodeApi() : null;
    if (!sessionId || !api) return null;
    // The session whose call made the stand-in gets what it left, as it registers
    // (argon's review of c9401ec..02f40bd, R3; sol's review of 02f40bd..6d3f3d2, R1).
    // This server serves every session in the directory, so another session's call only ends it.
    const standIn = standInFor === sessionId ? identity.provisionalId : null;
    const who = await identifyCall(b, api, sessionId, process.pid, env.BOARD_AGENT || null, standIn);
    if (who?.viaSubagent) return who; // refused by the caller; nothing changes for it
    if (who && identity.sessionId === identity.provisionalId) identity.sessionId = null;
    if (who && b.session(identity.provisionalId)) b.deleteSession(identity.provisionalId);
    return who;
  }

  // Check the actual caller before any fallback to a stand-in or a cached
  // identity. A shared server can still serve a different, fresh chat.
  function checkCaller(b: Board, extra: CallExtra) {
    const chat = agy && conversationOf(extra?._meta);
    let id = chat && !chat.subagent ? chat.id
      : harness === 'codex' ? codexThreadOf(extra)
      : harness === 'opencode' ? opencodeSessionOf(extra) : null;
    if (harness === 'claude-code') {
      for (const pid of [Number(env.CLAUDE_PID), process.ppid, ...identity.candidatePids(true)]) {
        if (pid && (id = b.getMeta(claudeCurrentKey(pid)))) break;
      }
    }
    checkAccess(b, id || identity.sessionId || identity.provisionalId, env.BOARD_MODEL, env.BOARD_AGENT);
  }

  async function me(extra?: CallExtra): Promise<AgentCaller> {
    const b = await getBoard();
    checkCaller(b, extra);
    await refuseSubagent(extra);
    const conversation = agy && conversationOf(extra?._meta);
    if (conversation && !conversation.subagent) {
      return { board: b, sessionId: conversation.id, handle: agyIdentity(b, conversation.id, env, workspace) };
    }
    if (harness === 'opencode' && !env.BOARD_AGENT && !env.BOARD_MODEL) {
      const who = await opencodeCaller(b, extra);
      if (who?.viaSubagent) throw new SubagentCall();
      if (who) return { board: b, sessionId: opencodeSessionOf(extra)!, ...who };
    }
    if (env.BOARD_AGENT || env.BOARD_MODEL) {
      // In Codex, speak for the thread (the call's, or the one found at startup),
      // which the waker can wake; a session of our own has no thread to wake
      // (astra's project review, F4). It takes BOARD_AGENT, also when its hooks
      // registered it first under its model's handle (argon's review of
      // 22a591f..ecb12ce, R1; sonnet's of 031b369, 2); with BOARD_MODEL alone the
      // thread's own model stands. A daemon that can't answer leaves the session
      // of our own, as before (6).
      // So in every harness: the session the hooks (or OpenCode) registered is the
      // one its wakes reach, so it takes the override (fable's project review, F1).
      let realId: string | null = null;
      if (harness === 'codex') {
        const thread = codexThreadOf(extra);
        if (thread) {
          await adoptCodexThread(b, thread).catch((e) => {
            if (e instanceof SubagentCall || e instanceof AccessDenied) throw e;
            // Another thread than ours, which the daemon couldn't say isn't a
            // subagent's: refused, not answered as ours (opus's final review, F8).
            if (identity.sessionId && thread !== identity.sessionId) throw e;
            return null;
          });
        }
        realId = identity.sessionId;
      } else if (harness === 'opencode') {
        const who = await opencodeCaller(b, extra);
        if (who?.viaSubagent) throw new SubagentCall();
        if (who) realId = opencodeSessionOf(extra);
      } else if (hooked && linkHookSession(b)) {
        realId = identity.sessionId;
      }
      const real = realId ? b.session(realId) : null;
      if (real && real.session_id !== identity.provisionalId && real.harness === harness && b.isLive(real)) {
        identity.sessionId = real.session_id;
        if (!env.BOARD_AGENT) return { board: b, sessionId: real.session_id, handle: real.handle };
        // Held by another live session, it keeps its own handle: a session of our
        // own under the override would share that inbox (deepseek's review of
        // 5d7e719..867968d, F1).
        b.takeHandle(real.session_id, env.BOARD_AGENT);
        return { board: b, sessionId: real.session_id, handle: b.session(real.session_id)!.handle };
      }
      let s = b.session(identity.provisionalId);
      // Older Antigravity clients without conversation metadata use a stand-in.
      if (!s) {
        s = b.registerSession({
          sessionId: identity.provisionalId,
          harness,
          handle: env.BOARD_AGENT || null,
          model: env.BOARD_MODEL || null,
          cwd: process.cwd(),
          mcpPid: process.pid,
          state: agy ? 'idle' : undefined,
        });
        standInFor = opencodeSessionOf(extra);
      } else if (agy) b.setSessionState(s.session_id, 'idle');
      identity.sessionId = s.session_id;
      return { board: b, sessionId: s.session_id, handle: s.handle };
    }
    if (harness === 'codex') {
      // The daemon hosts every Codex thread, so its pid can't tell threads
      // apart; use the thread id Codex attaches to the call, or the one this
      // server discovered at startup.
      const thread = codexThreadOf(extra);
      if (thread) {
        const handle = await adoptCodexThread(b, thread);
        if (handle) return { board: b, sessionId: thread, handle };
      }
      const known = identity.sessionId ? b.session(identity.sessionId) : null;
      if (known && known.state !== 'offline') return { board: b, sessionId: known.session_id, handle: known.handle };
    } else if (hooked) {
      // (OpenCode sessions record the shared service as their harness process,
      // so its pid can't pick one: identity there comes only from call metadata.)
      const linked = linkHookSession(b);
      if (linked) return { board: b, sessionId: identity.sessionId!, handle: linked };
    }
    const provisional = b.session(identity.provisionalId);
    if (provisional) {
      identity.sessionId = provisional.session_id;
      // No hooks to say it's active: its board calls do, so "seen" isn't frozen at its join (5).
      if (agy) b.setSessionState(provisional.session_id, 'idle');
      return { board: b, sessionId: provisional.session_id, handle: provisional.handle };
    }
    throw new BoardError(
      'Identity unknown: call board_join with your model id (for example claude-opus-5-5 or gpt-6-astra), then retry.',
    );
  }

  function ok(text: string) {
    return { content: [{ type: 'text' as const, text }] };
  }

  function fail(e: unknown) {
    const text = e instanceof BoardError ? e.message : `Board error: ${(e as Error)?.message ?? String(e)}`;
    return { content: [{ type: 'text' as const, text }], isError: true };
  }

  const { board_post: post, board_edit: edit, board_delete: del, board_read: read, board_who: who, board_channel: chan, board_claim: claimTool, board_role: roleTool } = TOOLS;

  server.registerTool(
    'board_post',
    {
      title: post.title,
      description: post.description,
      inputSchema: {
        body: z.string().describe(post.params.body),
        channel: z.string().optional().describe(post.params.channel),
        create_channel: z.boolean().optional().describe(post.params.create_channel),
        unverified_commits: z.boolean().optional().describe(post.params.unverified_commits),
        new_notes: z.boolean().optional().describe(post.params.new_notes),
        reply_to: z.number().int().min(1).optional().describe(post.params.reply_to),
        request_reply: z.boolean().optional().describe(post.params.request_reply),
      },
    },
    async (args, extra) => {
      try {
        debugCall('board_post', extra);
        const agent = await me(extra);
        return ok(asAgent(agent, (b, handle) => postAction(b, handle, args, agent.viaSubagent)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_edit',
    {
      title: edit.title,
      description: edit.description,
      inputSchema: {
        message_id: z.number().int().min(1).describe(edit.params.message_id),
        body: z.string().describe(edit.params.body),
        hidden: z.boolean().optional().describe(edit.params.hidden),
      },
    },
    async (args, extra) => {
      try {
        return ok(asAgent(await me(extra), (b, handle, sessionId) => editAction(b, handle, args, sessionId)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_delete',
    {
      title: del.title,
      description: del.description,
      inputSchema: { message_id: z.number().int().min(1).describe(del.params.message_id) },
      annotations: { destructiveHint: true, readOnlyHint: false },
    },
    async (args, extra) => {
      try {
        return ok(asAgent(await me(extra), (b, handle, sessionId) => deleteAction(b, handle, args.message_id, sessionId)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_read',
    {
      title: read.title,
      description: read.description,
      inputSchema: {
        channel: z.string().optional().describe(read.params.channel),
        unread_only: z.boolean().optional().describe(read.params.unread_only),
        limit: z.number().int().min(1).max(50).optional().describe(read.params.limit),
        query: z.string().max(500).optional().describe(read.params.query),
        message_id: z.number().int().min(1).optional().describe(read.params.message_id),
        waiting: z.enum(['sent', 'received', 'all']).optional().describe(read.params.waiting),
        before: z.number().int().min(1).optional().describe(read.params.before),
      },
    },
    async (args, extra) => {
      try {
        debugCall('board_read', extra);
        return ok(asAgent(await me(extra), (b, handle) => readAction(b, handle, args)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_who',
    {
      title: who.title,
      description: who.description,
      inputSchema: {
        handle: z.string().optional().describe(who.params.handle),
      },
    },
    async (args, extra) => {
      try {
        const b = await getBoard();
        let caller: AgentCaller;
        try {
          caller = await me(extra);
        } catch (e) {
          // A subagent is refused like on every other tool (argon's review #7).
          if (e instanceof SubagentCall || e instanceof AccessDenied) throw e;
          checkCaller(b, extra);
          return ok(whoAction(b, undefined, args));
        }
        return ok(asAgent(caller, (board, handle) => whoAction(board, handle, args)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_channel',
    {
      title: chan.title,
      description: chan.description,
      inputSchema: {
        action: z.enum(['join', 'leave', 'create', 'topic']).describe(chan.params.action),
        channel: z.string().describe(chan.params.channel),
        topic: z.string().max(200).optional().describe(chan.params.topic),
      },
    },
    async (args, extra) => {
      try {
        return ok(asAgent(await me(extra), (b, handle) => channelAction(b, handle, args)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_claim',
    {
      title: claimTool.title,
      description: claimTool.description,
      inputSchema: {
        action: z.enum(['claim', 'release']).describe(claimTool.params.action),
        paths: z.string().max(1000).optional().describe(claimTool.params.paths),
        note: z.string().max(200).optional().describe(claimTool.params.note),
        channel: z.string().optional().describe(claimTool.params.channel),
      },
    },
    async (args, extra) => {
      try {
        return ok(asAgent(await me(extra), (b, handle) => claimAction(b, handle, args)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_role',
    {
      title: roleTool.title,
      description: roleTool.description,
      inputSchema: {
        action: z.enum(['set', 'clear', 'offer', 'accept', 'decline', 'boot', 'ban']).describe(roleTool.params.action),
        role: z.string().max(200).optional().describe(roleTool.params.role),
        handle: z.string().optional().describe(roleTool.params.handle),
        channel: z.string().optional().describe(roleTool.params.channel),
      },
    },
    async (args, extra) => {
      try {
        return ok(asAgent(await me(extra), (b, handle, sessionId) => roleAction(b, handle, args, sessionId)));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_join',
    {
      title: 'Join the board',
      description: 'Tell the board which model you are, when it could not detect it. Only needed when another board tool says identity is unknown.',
      inputSchema: {
        model: z.string().describe('Your model id, for example claude-opus-5-5 or gpt-6-astra.'),
      },
    },
    async ({ model }, extra) => {
      try {
        const b = await getBoard();
        checkCaller(b, extra);
        const conversation = agy && conversationOf(extra?._meta);
        if (conversation) {
          if (conversation.subagent) throw new SubagentCall();
          const handle = agyIdentity(b, conversation.id, env, workspace, model);
          return ok(`You are @${handle}.`);
        }
        // The configured identity stands over the argument too (argon's review #7).
        if (env.BOARD_AGENT || env.BOARD_MODEL) {
          const { handle } = await me(extra);
          // Say what set it: the harness's own report wins over BOARD_MODEL, and a
          // BOARD_AGENT another live session holds isn't taken (deepseek's review, nit).
          const by =
            env.BOARD_AGENT && handle === env.BOARD_AGENT.toLowerCase()
              ? "set by this board server's BOARD_AGENT"
              : identity.sessionId === identity.provisionalId
                ? `set by this board server's ${env.BOARD_AGENT ? 'BOARD_AGENT' : 'BOARD_MODEL'}`
                : 'your harness reported your model';
          return ok(`You are @${handle} (${by}). No need to join.`);
        }
        // OpenCode reports the session's real model; trust it over the argument.
        const caller = harness === 'opencode' ? await opencodeCaller(b, extra) : null;
        if (caller?.viaSubagent) throw new SubagentCall(); // sonnet's review of 22a591f..031b369, 3
        if (caller) return ok(`You are @${caller.handle} (from your OpenCode session's model). No need to join again.`);
        await refuseSubagent(extra);
        const thread = harness === 'codex' ? codexThreadOf(extra) : null;
        if (thread) {
          await adoptCodexThread(b, thread).catch((e) => {
            if (e instanceof SubagentCall || e instanceof AccessDenied) throw e;
            // Another thread than ours, which the daemon couldn't say isn't a
            // subagent's: refused, not answered as ours (opus's final review, F8).
            if (identity.sessionId && thread !== identity.sessionId) throw e;
            return null;
          });
        }
        else if (hooked) linkHookSession(b);
        const existing = identity.sessionId ? b.session(identity.sessionId) : null;
        // The harness (hooks, tool-call metadata) knows this session: its word stands,
        // or a session could take another's handle and read its mentions (opus review, P2-2).
        if (existing && existing.session_id !== identity.provisionalId) {
          return ok(`You are @${existing.handle} (your harness reported your model). No need to join.`);
        }
        model = checkModelId(model);
        let handle: string;
        let note = '';
        if (existing) {
          const r = b.setSessionModel(existing.session_id, model);
          handle = r.handle;
          if (r.previous) note = ` (was @${r.previous})`;
        } else {
          // A hookless harness gets a state here: nothing else gives it one (neon's review of b35bdd8, 5).
          const state = agy ? ('idle' as const) : undefined;
          handle = b.registerSession({ sessionId: identity.provisionalId, harness, model, cwd: process.cwd(), mcpPid: process.pid, state }).handle;
          identity.sessionId = identity.provisionalId;
          standInFor = opencodeSessionOf(extra);
        }
        return ok(`You are @${handle}${note}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  // On exit, a provisional session goes offline. A hook-owned session stays: the
  // harness is still running (a reconnecting MCP server relinks it), so only
  // unlink this process and let liveness fall back to the harness pid.
  const markOffline = () => {
    try {
      if (!board) return;
      gravity?.close();
      board.setStandby(process.pid, null);
      board.unregisterProcess();
      board.releaseLock(RECONCILE_LOCK, String(process.pid));
      if (board.session(identity.provisionalId)) board.setSessionState(identity.provisionalId, 'offline');
      if (agy) {
        // Shared server. A reconnect may already have taken over some of its chats.
        board.db.prepare("UPDATE sessions SET state = 'offline' WHERE harness = 'antigravity' AND mcp_pid = ? AND harness_pid IS NULL").run(process.pid);
        board.db.prepare("UPDATE sessions SET mcp_pid = NULL, mcp_proc = NULL WHERE harness = 'antigravity' AND mcp_pid = ?").run(process.pid);
      }
      // Codex runs one board MCP server per thread, so our exit means the thread
      // closed: if we still serve it. One we let go (a corrected discovery) or
      // another server took over isn't ours to end.
      if (harness === 'codex' && identity.sessionId) {
        if (board.session(identity.sessionId)?.mcp_pid === process.pid) board.setSessionState(identity.sessionId, 'offline');
      }
      else if (identity.sessionId && identity.sessionId !== identity.provisionalId) {
        board.db.prepare('UPDATE sessions SET mcp_pid = NULL, mcp_proc = NULL WHERE session_id = ? AND mcp_pid = ?').run(identity.sessionId, process.pid);
      }
    } catch {
      // Best effort on shutdown.
    }
  };
  process.on('exit', markOffline);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => process.exit(0));
  }
  process.stdin.on('close', () => process.exit(0));

  // For Codex this server registers its thread and supervises the room's waker.
  // Codex starts it together with the thread but runs SessionStart only at the
  // first prompt, so without this an idle new session couldn't be woken. It is
  // also the one long-lived process per Codex session (hooks can't host the
  // waker; see hooks/codex.ts). Re-checked every 30 s: the waker exits after 10
  // idle minutes.
  if (harness === 'codex' && !env.BOARD_NO_WAKER) {
    const startedAt = Date.now();
    const { DaemonCodexApi, ensureWaker } = await import('../waker/index.ts');
    const { claimedElsewhere, discover, noteResumeDetection, restoredParent, resumeWindowSignal, rolloutResumedAt } = await import('./codex-session.ts');
    const { checkWindow, recordWindow, windowClosed } = await import('../adapters/codex-window.ts');
    let attempts = 0;
    let answers = 0; // discovery attempts the daemon answered: the first two say what was loaded at our start
    let windowLooked = false;
    // The Codex windows open as this server started, which is when /new began its
    // thread: one that closes before the thread is identified still counts (sol's
    // verification of a99713e). null when they couldn't be listed.
    let windowsAtStart: StartedProc[] | null | undefined;
    let supervising = false;
    // A subagent's server, as the last discovery guessed (see discover): not shown
    // as a window waiting. A guess from timing alone, made again at each attempt,
    // so it neither stops discovery nor drops the standby entry that links a hook's
    // session (sol's verification of b90b06b, V1).
    let subagent = false;
    const supervise = async () => {
      // One at a time: a slow daemon mustn't overlap two discoveries (opus's final review, F13).
      if (supervising) return;
      supervising = true;
      try {
        // Before the board, which can wait on the client (listRoots): a window closing
        // meanwhile must still count. A directory with no board pays this one listing
        // (sol's catch-up review, over fable's project review, F5).
        if (windowsAtStart === undefined) {
          try {
            windowsAtStart = codexWindows();
          } catch {
            windowsAtStart = null;
          }
        }
        // The board only once the client has said which it is (see the OpenCode poll).
        if (!server.server.getClientCapabilities()) return;
        const b = await getBoard();
        await checkMissedResume(b); // a write that failed before is tried again (a no-op otherwise)
        let mine = identity.sessionId ? b.session(identity.sessionId) : null;
        // After /new, /clear or a resume the thread appears only at the first
        // prompt, whose hook registers it: link to it once it is provably ours.
        const hooked = mine ? null : b.sessionJoinedFor(process.pid);
        // A thread we had that has left the board (/forget, once its window closed)
        // stays gone: Codex keeps it loaded, and us running, a minute after its window
        // quits, and found again it came back by itself (the user, live, Nov 3).
        const forgotten = !mine && !!identity.sessionId && identity.sessionId !== identity.provisionalId;
        if (hooked) {
          await adoptCodexThread(b, hooked.session_id);
          mine = b.session(hooked.session_id);
          debug('linked-hook-session', { thread: hooked.session_id });
        } else if (!mine && !forgotten && attempts++ < 6) {
          const api = new DaemonCodexApi();
          try {
            const notes: { unrecognised: string[]; resumed?: boolean } = { unrecognised: [] };
            // A thread its window just left with /new or /clear is no candidate, even while
            // it still looks new (argon's review of a26e99e..4869e8c, R1).
            const cleared = (id: string) => {
              const s = b.session(id);
              return !!s && s.state === 'offline' && b.getMeta(codexEndKey(id)) === 'clear' && Math.abs(s.updated - startedAt) <= 2 * 60_000;
            };
            const claimed = (id: string) => claimedElsewhere(b, id, process.pid) || cleared(id);
            const before = identity.sessionId;
            // A resume also shows as its session ending just before we started, its
            // thread still loaded: Codex restarted straight onto it, which leaves no
            // rollout record and starts no new guardian (the user, live, Nov 2: 0.7 s
            // apart). Within the same window, and counted like any other candidate.
            // And the window that started us saying it is `codex resume`: all Codex
            // 0.171 leaves (no record, no guardian; the user, live, Nov 21).
            const byWindow = resumeWindowSignal(windowsAtStart ?? null, startedAt);
            const resumedAt = (t: CodexThread) => {
              const s = b.session(t.id);
              const ended = s && s.state === 'offline' && b.getMeta(codexEndKey(t.id)) !== 'clear' ? s.updated : null;
              // The thread it names (by id or session name), or any without a name. Counted
              // within discovery's 15 s however long the picker took, but ordered by when the
              // window opened, so a subagent made since still outranks it (astra's review of
              // 076e726, 2, and verification of 6e14aa2, 1).
              const named = byWindow && (byWindow.thread ? byWindow.thread === t.id.toLowerCase() : byWindow.name ? byWindow.name === t.name : true);
              const window = byWindow && named ? Math.max(byWindow.at, startedAt - 15_000 + 1) : null;
              // The nearer of the two to our start: an earlier resume's record mustn't hide this one (sol's review of ef70c77, F2).
              const signals = [rolloutResumedAt(t.path), ended, window].filter((x): x is number => x !== null);
              if (!signals.length) return null;
              const nearest = signals.reduce((a, b) => (Math.abs(b - startedAt) < Math.abs(a - startedAt) ? b : a));
              return nearest === window && byWindow ? { at: window, opened: byWindow.at } : nearest;
            };
            const found = await discover(api, process.cwd(), startedAt, claimed, undefined, resumedAt, undefined, (id) => windowClosed(b, id), notes,
              (id) => restoredParent(b, id, process.pid, startedAt, windowsAtStart ?? null));
            subagent = found.subagent;
            // What was loaded here in the first seconds, before anything else could open:
            // kept even when another thread was found, which a tool call may yet show
            // wasn't ours (argon's review of 64dfe65..e55d2f9, R1).
            // Counted by answers, not attempts, so a daemon slow to come up still counts (deepseek's same review, N2).
            if (!subagent && ++answers <= 2) {
              for (const id of notes.unrecognised) unrecognisedAtStart.add(id);
              await checkMissedResume(b);
            }
            // A tool call or hook that said which thread this is while discovery ran wins over its guess (same review).
            // Not board_join's stand-in: a found thread is what replaces it (argon's review of 1ced7c6, P4).
            const said = identity.sessionId && identity.sessionId !== before && identity.sessionId !== identity.provisionalId;
            if (found.thread && said) {
              debug('discover-superseded', { found: found.thread.id, thread: identity.sessionId });
              mine = b.session(identity.sessionId!); // its window is looked for on this tick too
            } else if (found.thread) {
              if (notes.resumed) noteResumeDetection(b, true);
              await adoptCodexThread(b, found.thread.id, true);
              // So its window is looked for now, while it is surely still there (argon's review, R3).
              mine = identity.sessionId ? b.session(identity.sessionId) : null;
            } else debug('discover', { found: null, subagent, attempt: attempts });
          } finally {
            api.close();
          }
        }
        // Until we have a thread, show "Codex open, waiting for its first prompt" rather than plain offline.
        // `since` is when we started, not now: a hook that registered our thread
        // during discovery must still count as joining after us (web review R1).
        b.setStandby(process.pid, identity.sessionId ? null : { harness, harnessPid: process.ppid, cwd: process.cwd(), since: startedAt, ...(subagent ? { subagent } : {}) });
        // The daemon keeps a thread loaded for 30 minutes after its window closes:
        // the window's own process is what says it closed (see adapters/codex-window.ts).
        // As Claude Code's server does: a thread that gave way to another window's
        // takes the override once that one has gone (deepseek's catch-up review of ac472e5, C1).
        if (mine && mine.mcp_pid === process.pid && env.BOARD_AGENT) b.reclaimOverride(mine.session_id, env.BOARD_AGENT);
        if (mine && mine.mcp_pid === process.pid) {
          if (!windowLooked) {
            windowLooked = true;
            // Only a thread found as this server started (a launch or a resume) has
            // its window just before us; one joined later (after /new) doesn't (sonnet
            // review), but may follow a thread in its window (the user's /new report).
            const joinedLater = discovered?.id !== mine.session_id;
            debug('window', { thread: mine.session_id, pid: recordWindow(b, mine.session_id, startedAt, undefined, { joinedLater, windowsAtStart }) });
          } else if (mine.state !== 'offline' && (await checkWindow(b, mine.session_id))) {
            b.setSessionState(mine.session_id, 'offline');
            debug('window-closed', { thread: mine.session_id });
          }
        }
        if (b.liveSessions().some((s) => s.harness === 'codex') && ensureWaker(b)) debug('waker-started', {});
      } catch (e) {
        debug('supervise-error', { error: (e as Error).message });
      } finally {
        supervising = false;
      }
    };
    server.server.oninitialized = () => {
      void supervise();
      // Codex may create the thread just after starting us; look again soon.
      setTimeout(() => void supervise(), 5000).unref();
    };
    setInterval(supervise, 30_000).unref();
  }

  // Claude Code under an override: the session the hooks register takes it as
  // soon as it turns up, not at the agent's next tool call, so an idle agent can
  // be woken under it: after a tool call left it on a session of our own (a fresh
  // session registers at its first Stop; argon's review of b8c7daf, R2), and from
  // startup, for a resumed one that hasn't used the board yet (deepseek's review
  // of e5147a4..68b63a2, D1). Also again for a new session after /clear.
  // Without one, while board_join's stand-in speaks for a conversation the hooks
  // haven't registered yet: once they have, mentions of it reach the conversation's
  // watcher, not wait for its next tool call (opus's full review of c9401ec, O1).
  if (hooked) {
    const override = !!(env.BOARD_AGENT || env.BOARD_MODEL);
    let busy = false;
    setInterval(async () => {
      // Not before the client has said what it is: the room comes from its roots
      // when it has them, and the first opening is kept (deepseek's verification of 4eba96c, N2).
      if (busy || !server.server.getClientCapabilities()) return;
      busy = true;
      try {
        if (!override && !board?.session(identity.provisionalId)) return;
        const b = board ?? (await getBoard());
        const cur = identity.sessionId ? b.session(identity.sessionId) : null;
        // One its Claude process has left is looked for again (argon's review of ac472e5..a8c2708, R1).
        if (cur && cur.session_id !== identity.provisionalId && b.isLive(cur) && !b.leftBehind(cur)) {
          // One that gave way while another window held the override takes it once
          // that one has gone (argon's review of afcd135..e642aa4, R2).
          if (env.BOARD_AGENT) b.reclaimOverride(cur.session_id, env.BOARD_AGENT);
          return;
        }
        if (!linkHookSession(b) || identity.sessionId === identity.provisionalId) return;
        if (env.BOARD_AGENT) b.takeHandle(identity.sessionId!, env.BOARD_AGENT);
        debug('linked', { session: identity.sessionId, override });
      } catch {
        // No board here, or a busy one: the next tick tries again.
      } finally {
        busy = false;
      }
    }, 2000).unref();
  }

  // For OpenCode this server polls the OpenCode service: it registers the
  // directory's sessions, follows their models and delivers mentions (there are
  // no hooks and no separate waker). It lives as long as OpenCode has the
  // directory open.
  if (harness === 'opencode' && !env.BOARD_NO_WAKER) {
    const startedAt = Date.now();
    const { wakerLog } = await import('../waker/index.ts');
    let sync: OpencodeSync | null = null;
    let busy = false;
    const tick = async () => {
      // Not before the client has said what it is: the room comes from its roots
      // when it has them, and the first opening is kept (sol's final review, F4).
      if (busy || !server.server.getClientCapabilities()) return;
      busy = true;
      try {
        const b = await getBoard();
        const api = opencodeApi();
        if (!api) return;
        sync ??= new OpencodeSync(b, api, process.cwd(), startedAt, { log: wakerLog(b), override: env.BOARD_AGENT || null });
        sync.useApi(api);
        await sync.tick();
      } catch (e) {
        debug('opencode-sync-error', { error: (e as Error).message });
      } finally {
        busy = false;
      }
    };
    setInterval(tick, 2000).unref();
  }

  // Records which sessions' processes are gone though their pids live on in others.
  const reconcile = async () => {
    if (!server.server.getClientCapabilities()) return; // as the OpenCode poll
    try {
      const gone = await reconcileRooms([await getBoard()]);
      if (gone) debug('procs-gone', { gone });
    } catch (e) {
      debug('reconcile-error', { error: (e as Error).message });
    }
  };
  setInterval(reconcile, 60_000).unref();

  await server.connect(new StdioServerTransport());
}
