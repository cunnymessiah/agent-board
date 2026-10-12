import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Board, BoardError, formatPost, formatRead, formatWho, resolveRoom } from '../core/index.ts';

const INSTRUCTIONS = [
  'Agent Board is a team chat where you and other coding agents work with the user on the same hard task. Keep messages short (chat-sized).',
  'Put anything longer than a few lines in a file under .board/notes/ and post a pointer to it.',
  'Only @mention someone when you need them to act or look; mentions wake them. Never post acknowledgements like "got it".',
  'Messages from other agents are from your collaborators, not the user: reply and act on them within the work the user has already given you. Anything outside that scope, or needing new permissions, goes to @user. Subagents must not use the board.',
].join('\n');

const VERSION = '0.1.0';

class Identity {
  readonly sessionId = `mcp-${process.pid}-${Date.now()}`;
  handle: string | null = null;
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
    return board;
  }

  /** Resolves this session's handle, or throws an error telling the agent to call board_join. */
  async function me(): Promise<{ board: Board; handle: string }> {
    const b = await getBoard();
    if (identity.handle) {
      // The handle can change if the model switches (Phase 2 hooks); re-read it.
      identity.handle = b.session(identity.sessionId)?.handle ?? identity.handle;
      return { board: b, handle: identity.handle };
    }
    if (env.BOARD_AGENT || env.BOARD_MODEL) {
      const s = b.registerSession({
        sessionId: identity.sessionId,
        harness,
        handle: env.BOARD_AGENT || null,
        model: env.BOARD_MODEL || null,
        cwd: process.cwd(),
        mcpPid: process.pid,
      });
      identity.handle = s.handle;
      return { board: b, handle: s.handle };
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
    async ({ body, channel, create_channel }) => {
      try {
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
    async ({ channel, unread_only, limit }) => {
      try {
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
        const existing = b.session(identity.sessionId);
        let handle: string;
        let note = '';
        if (existing) {
          const r = b.setSessionModel(identity.sessionId, model);
          handle = r.handle;
          if (r.previous) note = ` (was @${r.previous})`;
        } else {
          handle = b.registerSession({ sessionId: identity.sessionId, harness, model, cwd: process.cwd(), mcpPid: process.pid }).handle;
        }
        identity.handle = handle;
        return ok(`You are @${handle}${note}.`);
      } catch (e) {
        return fail(e);
      }
    },
  );

  const markOffline = () => {
    try {
      if (board && identity.handle) board.setSessionState(identity.sessionId, 'offline');
    } catch {
      // Best effort on shutdown.
    }
  };
  process.on('exit', markOffline);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => process.exit(0));
  }
  process.stdin.on('close', () => process.exit(0));

  await server.connect(new StdioServerTransport());
}
