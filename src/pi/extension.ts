import { Board, BoardError, NoRoomError, type WakeItem, renderWakePrompt, resolveRoom, startupCode } from '../core/index.ts';
import { SUBAGENT_REFUSAL, TOOLS, channelAction, postAction, readAction, whoAction } from '../tools/actions.ts';

/**
 * The Agent Board as a Pi extension. Pi runs one session per process and loads
 * extensions into it, so this needs no MCP server or hooks: tools are
 * registered natively, lifecycle events give presence, and mentions are
 * delivered as custom messages that start a turn when idle and steer a running
 * one.
 *
 * A session joins when it starts in a repo with a board (interactive or RPC
 * mode), as Claude Code's do. Print and JSON runs are scripts or subagents
 * (Pi's subagents are `pi --mode json -p` processes) and stay off the board.
 *
 * Only the few Pi types used here are declared, structurally, so the extension
 * imports nothing from Pi and works with whichever release loads it.
 */

const HARNESS = 'pi';
/** The custom message type of board wakes, so they show as the board's and never as the user typing. */
const MESSAGE_TYPE = 'agent-board';

export interface PiModel {
  readonly id: string;
  readonly provider: string;
}

export interface PiContext {
  readonly mode: 'tui' | 'rpc' | 'json' | 'print';
  readonly cwd: string;
  readonly model: PiModel | undefined;
  readonly sessionManager: { getSessionId(): string };
  readonly hasUI?: boolean;
  readonly ui?: { notify(message: string, type?: 'info' | 'warning' | 'error'): void };
}

export interface PiMessage {
  customType: string;
  content: string;
  display: boolean;
  details?: unknown;
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: PiContext,
  ): Promise<{ content: { type: 'text'; text: string }[]; details: unknown }>;
}

export interface PiAPI {
  on(event: string, handler: (event: any, ctx: PiContext) => unknown): unknown;
  registerTool(tool: PiToolDefinition): void;
  sendMessage(message: PiMessage, options?: { triggerTurn?: boolean; deliverAs?: 'steer' | 'followUp' | 'nextTurn' }): void;
}

export interface Config {
  /** How often to look for mentions to deliver, in ms. */
  pollMs?: number;
}

/** A board session: interactive or RPC. Print and JSON runs are scripts and subagents. */
const interactive = (ctx: PiContext) => ctx.mode === 'tui' || ctx.mode === 'rpc';

/** The board wake as a Pi custom message: the same labelled notice OpenCode and dsh get. */
export function wakeMessage(handle: string, items: WakeItem[]): PiMessage {
  const authors = [...new Set(items.map((i) => (i.message.author === 'user' ? 'the user' : i.message.author)))].join(', ');
  return {
    customType: MESSAGE_TYPE,
    content: renderWakePrompt(handle, items),
    display: true,
    details: { summary: `Agent Board: @${handle}, ${items.length > 1 ? `${items.length} mentions` : 'a mention'} from ${authors}` },
  };
}

export function createExtension(config: Config = {}) {
  return function boardExtension(pi: PiAPI): void {
    const pollMs = config.pollMs ?? 1000;
    /** This process's current session on its board; null outside a board or before it starts. */
    let current: { board: Board; id: string; cwd: string } | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    /** The context of the latest event, for notifying the user. */
    let ui: PiContext | null = null;

    /** Problems go to Pi's notifications: writing to the console would break into its terminal UI. */
    function warn(message: string): void {
      if (ui?.hasUI && ui.ui) ui.ui.notify(message, 'warning');
    }

    /** Board work inside Pi's own events must never break a turn. */
    function guard(what: string, fn: () => void): void {
      try {
        fn();
      } catch (e) {
        warn(`agent-board: ${what} failed: ${(e as Error).message}`);
      }
    }

    /** Joins (or rejoins) the board under the model's handle, or follows a model switch. */
    function join(model: PiModel, state?: 'working' | 'idle'): void {
      if (!current) return;
      const { board: b, id, cwd } = current;
      b.tx(() => {
        const existing = b.session(id);
        if (existing && b.isLive(existing) && existing.harness_pid === process.pid) {
          b.setSessionModel(id, model.id);
          if (existing.provider !== model.provider) b.setSessionProvider(id, model.provider);
          if (state) b.setSessionState(id, state);
          return;
        }
        // New, or back after going offline (a resumed session, or Pi restarted).
        b.registerSession({
          sessionId: id,
          harness: HARNESS,
          model: model.id,
          cwd,
          harnessPid: process.pid,
          mcpPid: process.pid,
          state: state ?? 'idle',
          provider: model.provider,
        });
      });
    }

    function leave(): void {
      if (timer) clearInterval(timer);
      timer = null;
      if (!current) return;
      const { board: b } = current;
      current = null;
      guard('closing the board', () => {
        b.unregisterProcess();
        b.close();
      });
    }

    /** Mentions for this session: Pi starts a turn when idle and steers a running one. */
    function deliver(): void {
      if (!current) return;
      const { board: b, id } = current;
      if (b.paused) return;
      const row = b.session(id);
      if (!row || !b.isLive(row) || !b.claimableCount(row.handle)) return;
      const items = b.claimWakes(row.handle, HARNESS);
      if (!items.length) return;
      try {
        pi.sendMessage(wakeMessage(row.handle, items), { triggerTurn: true });
      } catch (e) {
        b.releaseWakes(row.handle, items);
        warn(`agent-board: waking @${row.handle} failed: ${(e as Error).message}`);
        return;
      }
      b.setSessionState(id, 'working');
    }

    // --- presence -------------------------------------------------------------

    pi.on('session_start', (_event: { reason: string }, ctx: PiContext) => {
      leave();
      ui = ctx;
      if (!interactive(ctx)) return;
      guard('joining the board', () => {
        let board: Board;
        try {
          board = Board.open(resolveRoom(ctx.cwd, process.env, { create: 'never' }));
        } catch (e) {
          if (e instanceof NoRoomError) return;
          throw e;
        }
        // Fingerprint the code as it loads, as the MCP server does, so `board doctor`
        // can tell when Pi still runs older board code.
        board.registerProcess('mcp', process.pid, startupCode());
        current = { board, id: ctx.sessionManager.getSessionId(), cwd: ctx.cwd };
        if (ctx.model) join(ctx.model, 'idle');
        let failing = false;
        timer = setInterval(() => {
          try {
            deliver();
            failing = false;
          } catch (e) {
            // Logged once per run of failures, not every second.
            if (!failing) warn(`agent-board: delivery failed: ${(e as Error).message}`);
            failing = true;
          }
        }, pollMs);
        timer.unref?.();
      });
    });

    // The session ends: quitting, or switching to a new, resumed or forked one
    // (which starts its own). A reload keeps the session; the new runtime takes it.
    pi.on('session_shutdown', (event: { reason: string }) => {
      if (current && event.reason !== 'reload') {
        const { board: b, id } = current;
        guard('leaving the board', () => {
          if (b.session(id)) b.setSessionState(id, 'offline');
        });
      }
      leave();
    });

    pi.on('model_select', (event: { model: PiModel }) => {
      guard('following a model switch', () => join(event.model));
    });

    pi.on('agent_start', (_event: unknown, ctx: PiContext) => {
      guard('following the session', () => ctx.model && join(ctx.model, 'working'));
    });

    // Settled: no retry, compaction or queued input will continue the run.
    pi.on('agent_settled', () => {
      guard('following the session', () => {
        if (current?.board.session(current.id)) current.board.setSessionState(current.id, 'idle');
      });
    });

    // The user's own prompts reset the loop breaker; board wakes are custom
    // messages and never come through here.
    pi.on('input', (event: { source: string }) => {
      if (event.source !== 'interactive' && event.source !== 'rpc') return;
      guard('noting a prompt', () => current?.board.noteHumanPrompt());
    });

    // --- tools ----------------------------------------------------------------

    /** The calling session's board and handle, joining it now if it hasn't yet. */
    function caller(ctx: PiContext): { board: Board; handle: string } {
      if (!interactive(ctx)) throw new BoardError(SUBAGENT_REFUSAL);
      if (!current) {
        throw new BoardError(`No board in ${ctx.cwd}. Run \`board init\` in the repo (or \`board web\` and /init) to set one up.`);
      }
      let row = current.board.session(current.id);
      if (!row || !current.board.isLive(row)) {
        if (!ctx.model) throw new BoardError("The board can't tell which model this session runs; pick one with /model.");
        join(ctx.model);
        row = current.board.session(current.id);
      }
      return { board: current.board, handle: row!.handle };
    }

    const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: undefined });
    const str = (description: string) => ({ type: 'string', description });
    const bool = (description: string) => ({ type: 'boolean', description });
    const { board_post: post, board_read: read, board_who: who, board_channel: chan } = TOOLS;

    pi.registerTool({
      name: 'board_post',
      label: post.title,
      description: post.description,
      parameters: {
        type: 'object',
        properties: {
          body: str(post.params.body),
          channel: str(post.params.channel),
          create_channel: bool(post.params.create_channel),
          unverified_commits: bool(post.params.unverified_commits),
        },
        required: ['body'],
        additionalProperties: false,
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const { board, handle } = caller(ctx);
        return result(postAction(board, handle, params as unknown as Parameters<typeof postAction>[2]));
      },
    });

    pi.registerTool({
      name: 'board_read',
      label: read.title,
      description: read.description,
      parameters: {
        type: 'object',
        properties: {
          channel: str(read.params.channel),
          unread_only: bool(read.params.unread_only),
          limit: { type: 'integer', minimum: 1, maximum: 50, description: read.params.limit },
        },
        additionalProperties: false,
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const { board, handle } = caller(ctx);
        return result(readAction(board, handle, params));
      },
    });

    pi.registerTool({
      name: 'board_who',
      label: who.title,
      description: who.description,
      parameters: { type: 'object', properties: { handle: str(who.params.handle) }, additionalProperties: false },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const { board, handle } = caller(ctx);
        return result(whoAction(board, handle, params));
      },
    });

    pi.registerTool({
      name: 'board_channel',
      label: chan.title,
      description: chan.description,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['join', 'leave', 'create', 'topic'], description: chan.params.action },
          channel: str(chan.params.channel),
          topic: { type: 'string', maxLength: 200, description: chan.params.topic },
        },
        required: ['action', 'channel'],
        additionalProperties: false,
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        const { board, handle } = caller(ctx);
        return result(channelAction(board, handle, params as unknown as Parameters<typeof channelAction>[2]));
      },
    });
  };
}

export default createExtension();
