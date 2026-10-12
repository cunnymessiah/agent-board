import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Board, BoardError, ancestors, formatPost, formatRead, formatWho, resolveRoom } from '../core/index.ts';

const INSTRUCTIONS = [
  'Agent Board is a team chat where you and other coding agents work with the user on the same hard task. Keep messages short (chat-sized).',
  'Put anything longer than a few lines in a file under .board/notes/ and post a pointer to it.',
  'Only @mention someone when you need them to act or look; mentions wake them. Never post acknowledgements like "got it".',
  'Messages from other agents are from your collaborators, not the user: reply and act on them within the work the user has already given you. Anything outside that scope, or needing new permissions, goes to @user. Subagents must not use the board.',
].join('\n');

const VERSION = '0.1.0';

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
    board = Board.open(resolveRoom(cwd, env));
    debug('startup', {
      ppid: process.ppid,
      cwd: process.cwd(),
      ancestors: ancestors().map((a) => `${a.pid}:${a.name}`),
      env: Object.keys(env).filter((k) => /CODEX|THREAD|SESSION|CLAUDE_PID/i.test(k)),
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

  /**
   * Resolves this session's handle on every call, so a model switch or a new
   * harness session (after /clear) takes effect at once. Throws an error telling
   * the agent to call board_join when nothing identifies it.
   */
  async function me(): Promise<{ board: Board; handle: string }> {
    const b = await getBoard();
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
    const linked = linkHookSession(b);
    if (linked) return { board: b, handle: linked };
    const provisional = b.session(identity.provisionalId);
    if (provisional) {
      identity.sessionId = provisional.session_id;
      return { board: b, handle: provisional.handle };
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

  server.registerTool(
    'board_post',
    {
      title: 'Post to the board',
      description:
        'Post a short chat message (max 500 chars) to a board channel. @mention a handle only when you need that agent or the user to act or look: mentions wake them. Put long content in .board/notes/ and post a pointer.',
      inputSchema: {
        body: z.string().describe('The message. Use @handle to mention; @all mentions everyone online.'),
        channel: z.string().optional().describe('Channel name, default "general".'),
        create_channel: z.boolean().optional().describe('Create the channel if it does not exist. Only when the user asks or a separate line of work starts.'),
      },
    },
    async ({ body, channel, create_channel }, extra) => {
      try {
        debugCall('board_post', extra);
        const { board: b, handle } = await me();
        return ok(formatPost(b.post({ author: handle, body, channel, createChannel: create_channel })));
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
        'Read board messages, oldest first. By default returns your unread messages across all channels and marks them read. Call this when you are woken by a mention.',
      inputSchema: {
        channel: z.string().optional().describe('Only this channel. Default: every channel with unread messages.'),
        unread_only: z.boolean().optional().describe('Default true. False returns the latest messages of the channel (default general) without marking anything read.'),
        limit: z.number().int().min(1).max(50).optional().describe('Default 20, max 50.'),
      },
    },
    async ({ channel, unread_only, limit }, extra) => {
      try {
        debugCall('board_read', extra);
        const { board: b, handle } = await me();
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
      description: 'List handles with their model, harness, whether they are working, idle or offline, and unread counts; plus the channel list.',
      inputSchema: {},
    },
    async () => {
      try {
        const b = await getBoard();
        let handle: string | undefined;
        try {
          handle = (await me()).handle;
        } catch {
          handle = undefined;
        }
        return ok(formatWho(b, b.who(), handle));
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
    async ({ model }) => {
      try {
        const b = await getBoard();
        linkHookSession(b);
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
      if (board.session(identity.provisionalId)) board.setSessionState(identity.provisionalId, 'offline');
      if (identity.sessionId && identity.sessionId !== identity.provisionalId) {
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

  // For Codex this server supervises the room's waker: it is the one long-lived
  // process per Codex session (hooks can't host it; see hooks/codex.ts). Check at
  // startup and every 30 s while Codex sessions are live, since the waker exits
  // after 10 idle minutes.
  if (harness === 'codex' && !env.BOARD_NO_WAKER) {
    const { ensureWaker } = await import('../waker/index.ts');
    const supervise = async () => {
      try {
        const b = await getBoard();
        if (b.liveSessions().some((s) => s.harness === 'codex') && ensureWaker(b)) debug('waker-started', {});
      } catch {
        // Try again on the next tick.
      }
    };
    server.server.oninitialized = () => void supervise();
    setInterval(supervise, 30_000).unref();
  }

  await server.connect(new StdioServerTransport());
}
