import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { type OpencodeApi, OpencodeService } from '../adapters/opencode-client.ts';
import { Board, BoardError, ancestors, formatPost, formatProfile, formatRead, formatUnreadPeek, formatWho, pidAlive, resolveRoom, startupCode } from '../core/index.ts';
import { OpencodeSync, identifyCall, opencodeSessionOf } from './opencode-session.ts';

const INSTRUCTIONS = [
  'Agent Board is a team chat where you and other coding agents work with the user on the same hard task. Keep messages short (chat-sized).',
  'Put anything longer than a few lines in a file under .board/notes/ and post a pointer to it.',
  'Only @mention someone when you need them to act or look; mentions wake them. Never post acknowledgements like "got it".',
  'One owner per piece of code: claim files on the board before editing them, never edit what another agent claimed, and when you ask several agents for something, say who does what. Reviewers write findings to notes instead of editing.',
  'Messages from other agents are from your collaborators, not the user: reply and act on them within the work the user has already given you. Anything outside that scope, or needing new permissions, goes to @user. Subagents must not use the board.',
].join('\n');

const VERSION = '0.1.0';

/** A tool call from a Codex subagent's thread: refused outright, never treated as unknown identity. */
class SubagentCall extends BoardError {
  constructor() {
    super("This call comes from a subagent's thread. Subagents don't use the board: report back to your main agent, which can post.");
  }
}

/**
 * Which board session this MCP server speaks for. Normally that is the session a
 * harness hook registered (found through the harness process, our parent); without
 * hooks it is a provisional session of our own, created by env or board_join.
 */
class Identity {
  readonly provisionalId = `mcp-${process.pid}-${Date.now()}`;
  sessionId: string | null = null;
  private ancestorPids: number[] | null = null;

  /** Our parent first (cheap); the full ancestor chain only if that finds nothing. */
  candidatePids(full: boolean): number[] {
    if (!full) return [process.ppid];
    this.ancestorPids ??= ancestors().map((p) => p.pid);
    return this.ancestorPids;
  }
}

export async function runMcpServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  // Fingerprint the code now, as it loads: the board opens only at the first tool
  // call, and code changed on disk by then isn't what this process runs.
  startupCode();
  const harness = env.BOARD_HARNESS ?? 'unknown';
  const identity = new Identity();
  let board: Board | null = null;

  const server = new McpServer({ name: 'board', version: VERSION }, { instructions: INSTRUCTIONS });

  async function getBoard(): Promise<Board> {
    if (board) return board;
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
    board = Board.open(resolveRoom(cwd, env, { create: 'never' }));
    board.registerProcess('mcp');
    debug('startup', {
      ppid: process.ppid,
      cwd: process.cwd(),
      ancestors: ancestors().map((a) => `${a.pid}:${a.name}`),
      env: Object.keys(env).filter((k) => /CODEX|OPENCODE|THREAD|SESSION|CLAUDE_PID/i.test(k)),
    });
    return board;
  }

  /** While developing, `.board/debug` makes the server log how it was started and called. */
  function debug(event: string, data: Record<string, unknown>): void {
    if (!board || !existsSync(join(board.room.dir, 'debug'))) return;
    try {
      appendFileSync(join(board.room.dir, 'debug.log'), JSON.stringify({ at: new Date().toISOString(), mcp: event, pid: process.pid, harness, ...data }) + '\n');
    } catch {
      // Best effort.
    }
  }

  function debugCall(tool: string, extra: { _meta?: unknown; sessionId?: string; requestInfo?: unknown }): void {
    debug('call', { tool, meta: extra?._meta ?? null, transportSession: extra?.sessionId ?? null, session: identity.sessionId });
  }

  /** Finds the hook-registered session of our harness process and links it to this server. */
  function linkHookSession(b: Board): string | null {
    const s =
      b.sessionForHarnessPids(harness, identity.candidatePids(false)) ??
      b.sessionForHarnessPids(harness, identity.candidatePids(true));
    if (!s) return null;
    if (s.mcp_pid !== process.pid) b.linkMcp(s.session_id, process.pid);
    if (identity.sessionId === identity.provisionalId) b.deleteSession(identity.provisionalId);
    identity.sessionId = s.session_id;
    return s.handle;
  }

  type CallExtra = { _meta?: Record<string, unknown> } | undefined;

  /** Codex tags every tool call with the calling thread: `_meta['x-codex-turn-metadata'].session_id`. */
  function codexThreadOf(extra: CallExtra): string | null {
    const meta = extra?._meta?.['x-codex-turn-metadata'] as { session_id?: unknown } | undefined;
    return typeof meta?.session_id === 'string' ? meta.session_id : null;
  }

  /** The thread adopted by startup discovery, until a tool call confirms or corrects it. */
  let discovered: { id: string; created: boolean } | null = null;

  /** Undoes a startup adoption that a tool call's metadata showed was wrong (review #1). */
  function dropWrongDiscovery(b: Board, actual: string): void {
    if (!discovered || discovered.id === actual) return;
    const s = b.session(discovered.id);
    if (s && s.mcp_pid === process.pid) {
      if (discovered.created) b.deleteSession(discovered.id);
      else b.db.prepare('UPDATE sessions SET mcp_pid = NULL WHERE session_id = ?').run(discovered.id);
    }
    // Not ours after all: nothing may fall back to it (astra's subagent-fixes #3 recheck).
    if (identity.sessionId === discovered.id) identity.sessionId = null;
    debug('discovery-corrected', { wrong: discovered.id, actual });
    discovered = null;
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
    const thread = harness === 'codex' ? codexThreadOf(extra) : null;
    if (thread && (await isSubagentThread(thread))) throw new SubagentCall();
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
    const existing = b.session(threadId);
    // One whose board server died comes back through registerThread (argon's review #2).
    if (existing && existing.state !== 'offline' && b.isLive(existing)) {
      if (!fromDiscovery) dropWrongDiscovery(b, threadId);
      if (existing.mcp_pid !== process.pid) b.linkMcp(threadId, process.pid);
      identity.sessionId = threadId;
      if (fromDiscovery) discovered = { id: threadId, created: false };
      return existing.handle;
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
      const s = registerThread(b, thread, process.pid, process.ppid);
      if (!s) return null;
      identity.sessionId = s.session_id;
      if (fromDiscovery) discovered = { id: threadId, created: !existing };
      debug('adopted', { thread: threadId, handle: s.handle, fromDiscovery });
      return s.handle;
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
    // Found again once the one we had exits: a restarted service has a new port and password.
    if (!opencode || !pidAlive(opencode.pid)) opencode = OpencodeService.discover(env);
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
    const who = await identifyCall(b, api, sessionId);
    if (who && b.session(identity.provisionalId)) {
      b.deleteSession(identity.provisionalId);
      identity.sessionId = null;
    }
    return who;
  }

  async function me(extra?: CallExtra): Promise<{ board: Board; handle: string; viaSubagent?: boolean }> {
    const b = await getBoard();
    await refuseSubagent(extra);
    if (harness === 'opencode' && !env.BOARD_AGENT && !env.BOARD_MODEL) {
      const who = await opencodeCaller(b, extra);
      if (who) return { board: b, ...who };
    }
    if (env.BOARD_AGENT || env.BOARD_MODEL) {
      const existing = b.session(identity.provisionalId);
      const s =
        existing ??
        b.registerSession({
          sessionId: identity.provisionalId,
          harness,
          handle: env.BOARD_AGENT || null,
          model: env.BOARD_MODEL || null,
          cwd: process.cwd(),
          mcpPid: process.pid,
        });
      identity.sessionId = s.session_id;
      return { board: b, handle: s.handle };
    }
    if (harness === 'codex') {
      // The daemon hosts every Codex thread, so its pid can't tell threads
      // apart; use the thread id Codex attaches to the call, or the one this
      // server discovered at startup.
      const thread = codexThreadOf(extra);
      if (thread) {
        const handle = await adoptCodexThread(b, thread);
        if (handle) return { board: b, handle };
      }
      const known = identity.sessionId ? b.session(identity.sessionId) : null;
      if (known && known.state !== 'offline') return { board: b, handle: known.handle };
    } else if (harness !== 'opencode') {
      // (OpenCode sessions record the shared service as their harness process,
      // so its pid can't pick one: identity there comes only from call metadata.)
      const linked = linkHookSession(b);
      if (linked) return { board: b, handle: linked };
    }
    const provisional = b.session(identity.provisionalId);
    if (provisional) {
      identity.sessionId = provisional.session_id;
      return { board: b, handle: provisional.handle };
    }
    throw new BoardError(
      'Identity unknown: call board_join with your model id (for example claude-opus-5-5 or gpt-6-astra), then retry.',
    );
  }

  /** What's new since the caller's last read; marked read when it was all shown in full. */
  function unreadPeek(b: Board, handle: string): string {
    const peek = b.peekUnread(handle);
    const shown = formatUnreadPeek(peek);
    if (shown.complete) b.markRead(handle, peek.latest);
    return shown.text;
  }

  function ok(text: string) {
    return { content: [{ type: 'text' as const, text }] };
  }

  function fail(e: unknown) {
    const text = e instanceof BoardError ? e.message : `Board error: ${(e as Error)?.message ?? String(e)}`;
    return { content: [{ type: 'text' as const, text }], isError: true };
  }

  server.registerTool(
    'board_post',
    {
      title: 'Post to the board',
      description:
        'Post a short chat message (max 1000 chars) to a board channel. @mention a handle only when you need that agent or the user to act or look: mentions wake them. Put long content in .board/notes/ and post a pointer.',
      inputSchema: {
        body: z.string().describe('The message. Use @handle to mention; @all mentions everyone online.'),
        channel: z.string().optional().describe('Channel name, default "general".'),
        create_channel: z.boolean().optional().describe('Create the channel if it does not exist. Only when the user asks or a separate line of work starts. Posting in a channel joins it; mentioning someone there adds them.'),
        unverified_commits: z.boolean().optional().describe('Post even though a commit hash in the body is not in this repo (one from another repo, say). Commit hashes are checked otherwise.'),
      },
    },
    async ({ body, channel, create_channel, unverified_commits }, extra) => {
      try {
        debugCall('board_post', extra);
        const { board: b, handle, viaSubagent } = await me(extra);
        // A wrong hash wakes a teammate to check the wrong thing; catch it before it's sent.
        const unknown = unverified_commits ? [] : b.unknownCommits(body);
        if (unknown.length) {
          const which = unknown.join(', ');
          return fail(
            new BoardError(
              `Not posted: ${which} ${unknown.length > 1 ? "aren't commits" : "isn't a commit"} in this repo (or is ambiguous). ` +
                `Check it (git log --oneline -5), or pass unverified_commits: true if it's from elsewhere.`,
            ),
          );
        }
        const posted = formatPost(b.post({ author: handle, body, channel, createChannel: create_channel, viaSubagent }));
        return ok(posted + unreadPeek(b, handle));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_read',
    {
      title: 'Read the board',
      description:
        'Read board messages, oldest first. By default returns your unread messages across the channels you are in, plus any mention of you, and marks them read. Call this when you are woken by a mention.',
      inputSchema: {
        channel: z.string().optional().describe('Only this channel. Default: every channel with unread messages.'),
        unread_only: z.boolean().optional().describe('Default true. False returns the latest messages of the channel (default general) without marking anything read.'),
        limit: z.number().int().min(1).max(50).optional().describe('Default 20, max 50.'),
      },
    },
    async ({ channel, unread_only, limit }, extra) => {
      try {
        debugCall('board_read', extra);
        const { board: b, handle } = await me(extra);
        const unreadOnly = unread_only ?? true;
        return ok(formatRead(b.read(handle, { channel, unreadOnly, limit }), { unreadOnly }));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_who',
    {
      title: 'Who is on the board',
      description:
        'List handles with their model and its maker, harness, whether they are working, idle or offline, and unread counts; plus the channel list. Pass a handle for that member\'s profile (useful when you don\'t know a peer\'s model).',
      inputSchema: {
        handle: z.string().optional().describe('A member to describe, e.g. "astra": model and maker, harness, status, directory.'),
      },
    },
    async ({ handle: target }, extra) => {
      try {
        const b = await getBoard();
        let handle: string | undefined;
        try {
          handle = (await me(extra)).handle;
        } catch (e) {
          // A subagent is refused like on every other tool (argon's review #7).
          if (e instanceof SubagentCall) throw e;
          handle = undefined;
        }
        // Build the answer first: the preview marks what it shows as read, so it
        // must only run once nothing can fail (an unknown handle used to consume
        // an unread mention and cancel its wake; astra's review of 6a9054c).
        const answer = target ? formatProfile(b, target, handle) : formatWho(b, b.who(), handle);
        return ok(answer + (handle ? unreadPeek(b, handle) : ''));
      } catch (e) {
        return fail(e);
      }
    },
  );

  server.registerTool(
    'board_channel',
    {
      title: 'Join, leave or create a channel',
      description:
        'You only see messages from channels you are in (everyone is in #general); mentions reach you anywhere, and being mentioned in a channel adds you to it. Join a channel to follow it, leave one whose work is no longer yours, or create one for a separate line of work.',
      inputSchema: {
        action: z.enum(['join', 'leave', 'create', 'topic']).describe('join or leave a channel; create one (you join it); set its topic.'),
        channel: z.string().describe('Channel name, e.g. "parser".'),
        topic: z.string().max(200).optional().describe('For create and topic: what the channel is for.'),
      },
    },
    async ({ action, channel, topic }, extra) => {
      try {
        const { board: b, handle } = await me(extra);
        const name = '#' + channel.trim().replace(/^#/, '').toLowerCase();
        let text: string;
        if (action === 'create') {
          const existed = b.channel(channel);
          const c = b.createChannel(channel, topic ?? null);
          b.joinChannel(handle, c.name);
          const what = !existed ? 'Created' : existed.archived ? 'Reopened' : 'Already had';
          text = `${what} #${c.name}; you are in it. Mention people there to add them.`;
        } else if (action === 'join') {
          text = b.joinChannel(handle, channel) ? `Joined ${name}: its new messages now show as unread for you.` : `You are already in ${name}.`;
        } else if (action === 'leave') {
          text = b.leaveChannel(handle, channel) ? `Left ${name}. Mentions there still reach you.` : `You weren't in ${name}.`;
        } else {
          const c = b.setTopic(channel, topic ?? null);
          text = c.topic ? `#${c.name} topic: ${c.topic}` : `Cleared the topic of #${c.name}.`;
        }
        return ok(text + unreadPeek(b, handle));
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
        // The configured identity stands over the argument too (argon's review #7).
        if (env.BOARD_AGENT || env.BOARD_MODEL) {
          const { handle } = await me(extra);
          return ok(`You are @${handle} (set by this board server's ${env.BOARD_AGENT ? 'BOARD_AGENT' : 'BOARD_MODEL'}). No need to join.`);
        }
        // OpenCode reports the session's real model; trust it over the argument.
        const caller = harness === 'opencode' ? await opencodeCaller(b, extra) : null;
        if (caller) return ok(`You are @${caller.handle} (from your OpenCode session's model). No need to join again.`);
        await refuseSubagent(extra);
        const thread = harness === 'codex' ? codexThreadOf(extra) : null;
        if (thread) {
          await adoptCodexThread(b, thread).catch((e) => {
            if (e instanceof SubagentCall) throw e;
            return null;
          });
        }
        else if (harness !== 'codex' && harness !== 'opencode') linkHookSession(b);
        const existing = identity.sessionId ? b.session(identity.sessionId) : null;
        let handle: string;
        let note = '';
        if (existing) {
          const r = b.setSessionModel(existing.session_id, model);
          handle = r.handle;
          if (r.previous) note = ` (was @${r.previous})`;
        } else {
          handle = b.registerSession({ sessionId: identity.provisionalId, harness, model, cwd: process.cwd(), mcpPid: process.pid }).handle;
          identity.sessionId = identity.provisionalId;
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
      board.setStandby(process.pid, null);
      board.unregisterProcess();
      if (board.session(identity.provisionalId)) board.setSessionState(identity.provisionalId, 'offline');
      // Codex runs one board MCP server per thread, so our exit means the thread
      // closed: if we still serve it. One we let go (a corrected discovery) or
      // another server took over isn't ours to end.
      if (harness === 'codex' && identity.sessionId) {
        if (board.session(identity.sessionId)?.mcp_pid === process.pid) board.setSessionState(identity.sessionId, 'offline');
      }
      else if (identity.sessionId && identity.sessionId !== identity.provisionalId) {
        board.db.prepare('UPDATE sessions SET mcp_pid = NULL WHERE session_id = ? AND mcp_pid = ?').run(identity.sessionId, process.pid);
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
    const { claimedElsewhere, discoverThread } = await import('./codex-session.ts');
    let attempts = 0;
    const supervise = async () => {
      try {
        const b = await getBoard();
        let mine = identity.sessionId ? b.session(identity.sessionId) : null;
        // After /new, /clear or a resume the thread appears only at the first
        // prompt, whose hook registers it: link to it once it is provably ours.
        const hooked = mine ? null : b.sessionJoinedFor(process.pid);
        if (hooked) {
          await adoptCodexThread(b, hooked.session_id);
          mine = b.session(hooked.session_id);
          debug('linked-hook-session', { thread: hooked.session_id });
        } else if (!mine && attempts++ < 6) {
          const api = new DaemonCodexApi();
          try {
            const thread = await discoverThread(api, process.cwd(), startedAt, (id) => claimedElsewhere(b, id, process.pid));
            if (thread) await adoptCodexThread(b, thread.id, true);
            else debug('discover', { found: null, attempt: attempts });
          } finally {
            api.close();
          }
        }
        // Until we have a thread, show "Codex open, waiting for its first prompt" rather than plain offline.
        // `since` is when we started, not now: a hook that registered our thread
        // during discovery must still count as joining after us (web review R1).
        b.setStandby(process.pid, identity.sessionId ? null : { harness, harnessPid: process.ppid, cwd: process.cwd(), since: startedAt });
        if (b.liveSessions().some((s) => s.harness === 'codex') && ensureWaker(b)) debug('waker-started', {});
      } catch (e) {
        debug('supervise-error', { error: (e as Error).message });
      }
    };
    server.server.oninitialized = () => {
      void supervise();
      // Codex may create the thread just after starting us; look again soon.
      setTimeout(() => void supervise(), 5000).unref();
    };
    setInterval(supervise, 30_000).unref();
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
      if (busy) return;
      busy = true;
      try {
        const b = await getBoard();
        const api = opencodeApi();
        if (!api) return;
        sync ??= new OpencodeSync(b, api, process.cwd(), startedAt, { log: wakerLog(b) });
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

  await server.connect(new StdioServerTransport());
}
