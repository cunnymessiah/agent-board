import { randomUUID } from 'node:crypto';
import { Board, BoardError, NoRoomError, RECONCILE_LOCK, type WakeItem, procOf, reconcileRooms, renderWakePrompt, resolveRoom, startupCode } from '../core/index.ts';
import { SUBAGENT_REFUSAL, TOOLS, type AgentCaller, asAgent, channelAction, claimAction, deleteAction, editAction, postAction, readAction, roleAction, whoAction } from '../tools/actions.ts';
import { checkAccess, isBanned, isBooted, takeBanNotice } from '../core/moderation.ts';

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
  /** No run, compaction, retry or queued continuation. */
  isIdle?(): boolean;
  /** Steering or follow-up messages queued for the run. */
  hasPendingMessages?(): boolean;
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
  /** How long wakes wait after the user stops a run (Escape), unless a new run starts first, in ms. */
  holdAfterStopMs?: number;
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
    details: { wake: randomUUID(), summary: `Agent Board: @${handle}, ${items.length > 1 ? `${items.length} mentions` : 'a mention'} from ${authors}` },
  };
}

export function createExtension(config: Config = {}) {
  return function boardExtension(pi: PiAPI): void {
    // Fingerprint the code as it loads, not at the first join, so code changed on
    // disk in between shows as old (deepseek's project review).
    startupCode();
    const pollMs = config.pollMs ?? 1000;
    const holdAfterStopMs = config.holdAfterStopMs ?? 60_000;
    /** This process's current session on its board; null outside a board or before it starts. */
    let current: { board: Board; id: string; cwd: string } | null = null;
    let timer: ReturnType<typeof setInterval> | null = null;
    /** The context of the latest event, for notifying the user and seeing whether Pi is idle. */
    let ui: PiContext | null = null;
    /**
     * Wakes sent but not yet seen entering the transcript. Pi's sendMessage
     * returns nothing and reports a failure to start the run only to itself, so
     * a wake still missing once Pi is idle with nothing queued was lost, and its
     * mentions are given back (sol's review, R2).
     */
    let unadmitted: { wake: string; handle: string; items: WakeItem[]; at: number }[] = [];
    /**
     * When the user stopped the last run (Escape), which also clears Pi's
     * queue, board wakes included. Wakes wait a while, or for the session's next
     * run, rather than start one straight after; later mentions still wake an
     * idle session (argon's review, 2).
     */
    let stoppedAt: number | null = null;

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
        if (isBooted(b, id) || isBanned(b, id, model.id)) return;
        const existing = b.session(id);
        // Ours only if recorded as this very process: a Pi that came back on its
        // predecessor's pid re-registers, or the old instance would later be found
        // gone and end the open session (sol's review of e37dd99, R3).
        const ours = existing && b.linkedTo(existing, process.pid) && existing.harness_pid === process.pid && (existing.harness_proc ?? null) === procOf(process.pid);
        if (existing && ours && b.isLive(existing)) {
          b.setSessionModel(id, model.id);
          if (existing.provider !== model.provider) b.setSessionProvider(id, model.provider);
          if (state) b.setSessionState(id, state);
          b.settleHandle(id);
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
      const lost = unadmitted;
      unadmitted = [];
      guard('closing the board', () => {
        for (const u of lost) b.releaseWakes(u.handle, u.items, { failed: false });
        b.unregisterProcess();
        b.releaseLock(RECONCILE_LOCK, String(process.pid));
        b.close();
      });
    }

    /** Mentions for this session: Pi starts a turn when idle and steers a running one. */
    function deliver(): void {
      if (!current) return;
      const { board: b, id } = current;
      recover(b, id);
      if (stoppedAt !== null && Date.now() - stoppedAt >= holdAfterStopMs) stoppedAt = null;
      if (b.paused || stoppedAt !== null) return;
      if (isBanned(b, id)) {
        const notice = takeBanNotice(b, id);
        if (notice) pi.sendMessage({ customType: 'agent-board', content: notice, display: true }, { triggerTurn: true });
        return;
      }
      let row = b.session(id);
      if (!row || !b.isLive(row)) return;
      // A numbered session (deepseek-2) takes its base handle once the session
      // holding it has gone (argon's review of e517965..bc1b329, R2).
      if (b.settleHandle(id) !== row.handle) row = b.session(id)!;
      if (!b.claimableCount(row.handle)) return;
      const items = b.claimWakes(row.handle, HARNESS);
      if (!items.length) return;
      const message = wakeMessage(row.handle, items);
      const wake = (message.details as { wake: string }).wake;
      // Noted before sending, so it is there if Pi takes it in at once.
      unadmitted.push({ wake, handle: row.handle, items, at: Date.now() });
      try {
        pi.sendMessage(message, { triggerTurn: true });
      } catch (e) {
        unadmitted = unadmitted.filter((u) => u.wake !== wake);
        b.releaseWakes(row.handle, items);
        warn(`agent-board: waking @${row.handle} failed: ${(e as Error).message}`);
        return;
      }
      b.setSessionState(id, 'working');
    }

    /** Gives back the mentions of wakes Pi dropped: it went idle, nothing queued, without taking them in. */
    function recover(b: Board, id: string): void {
      if (!unadmitted.length || !ui?.isIdle || !ui.hasPendingMessages) return;
      if (!ui.isIdle() || ui.hasPendingMessages()) return;
      const now = Date.now();
      const lost = unadmitted.filter((u) => now - u.at >= pollMs);
      if (!lost.length) return;
      unadmitted = unadmitted.filter((u) => !lost.includes(u));
      for (const u of lost) b.releaseWakes(u.handle, u.items);
      const row = b.session(id);
      if (row && row.state !== 'offline') b.setSessionState(id, 'idle');
      warn(`agent-board: Pi didn't take in a board wake for @${lost[0].handle}; it will be sent again.`);
    }

    // --- presence -------------------------------------------------------------

    pi.on('session_start', (_event: { reason: string }, ctx: PiContext) => {
      leave();
      ui = ctx;
      stoppedAt = null;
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
        let checked = Date.now();
        timer = setInterval(() => {
          try {
            deliver();
            failing = false;
          } catch (e) {
            // Logged once per run of failures, not every second.
            if (!failing) warn(`agent-board: delivery failed: ${(e as Error).message}`);
            failing = true;
          }
          // A room with only Pi sessions has no board MCP server to notice reused pids.
          if (current && Date.now() - checked >= 60_000) {
            checked = Date.now();
            reconcileRooms([current.board]).catch((e: Error) => warn(`agent-board: process check failed: ${e.message}`));
          }
        }, pollMs);
        timer.unref?.();
      });
    });

    // The session ends: quitting, or switching to a new, resumed or forked one
    // (which starts its own). On a reload too: the extension may be gone or fail
    // to load afterwards, so the new runtime rejoins rather than inherit (sol's R1).
    pi.on('session_shutdown', () => {
      if (current) {
        const { board: b, id } = current;
        guard('leaving the board', () => {
          if (b.session(id)) b.setSessionState(id, 'offline');
        });
      }
      leave();
    });

    // A wake entering the transcript: Pi took it in.
    pi.on('message_start', (event: { message: { role?: string; customType?: string; details?: { wake?: string } } }) => {
      const m = event.message;
      if (m.role !== 'custom' || m.customType !== MESSAGE_TYPE || !m.details?.wake) return;
      unadmitted = unadmitted.filter((u) => u.wake !== m.details!.wake);
    });

    pi.on('model_select', (event: { model: PiModel }, ctx: PiContext) => {
      ui = ctx;
      // A first join (the session started with no model) may come mid-run (argon's review, 3).
      guard('following a model switch', () => join(event.model, ctx.isIdle?.() === false ? 'working' : undefined));
    });

    pi.on('agent_start', (_event: unknown, ctx: PiContext) => {
      ui = ctx;
      stoppedAt = null;
      guard('following the session', () => ctx.model && join(ctx.model, 'working'));
    });

    // Settled: no retry, compaction or queued input will continue the run.
    pi.on('agent_settled', (event: { aborted?: boolean }, ctx: PiContext) => {
      ui = ctx;
      guard('following the session', () => {
        if (!current) return;
        const { board: b, id } = current;
        if (event.aborted) {
          // Stopping cleared any wake still queued: give it back quietly, for the next run.
          stoppedAt = Date.now();
          for (const u of unadmitted) b.releaseWakes(u.handle, u.items, { failed: false });
          unadmitted = [];
        }
        if (b.session(id)) b.setSessionState(id, 'idle');
      });
    });

    // The user's own prompts reset the loop breaker; board wakes are custom
    // messages and never come through here.
    pi.on('input', (event: { source: string }) => {
      if (event.source !== 'interactive' && event.source !== 'rpc') return;
      guard('noting a prompt', () => {
        if (current && !isBooted(current.board, current.id)) current.board.noteHumanPrompt();
      });
    });

    // --- tools ----------------------------------------------------------------

    /** The calling session's board and handle, joining it now if it hasn't yet. */
    function caller(ctx: PiContext): AgentCaller {
      if (!interactive(ctx)) throw new BoardError(SUBAGENT_REFUSAL);
      if (!current) {
        throw new BoardError(`No board in ${ctx.cwd}. Run \`board init\` in the repo (or \`board web\` and /init) to set one up.`);
      }
      checkAccess(current.board, current.id, ctx.model?.id);
      let row = current.board.session(current.id);
      if (!row || !current.board.isLive(row)) {
        if (!ctx.model) throw new BoardError("The board can't tell which model this session runs; pick one with /model.");
        join(ctx.model);
        row = current.board.session(current.id);
      }
      return { board: current.board, handle: row!.handle, sessionId: current.id };
    }

    const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: undefined });
    const str = (description: string) => ({ type: 'string', description });
    const bool = (description: string) => ({ type: 'boolean', description });
    const { board_post: post, board_edit: edit, board_delete: del, board_read: read, board_who: who, board_channel: chan, board_claim: claimTool, board_role: roleTool } = TOOLS;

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
          new_notes: bool(post.params.new_notes),
          reply_to: { type: 'integer', minimum: 1, description: post.params.reply_to },
          request_reply: bool(post.params.request_reply),
        },
        required: ['body'],
        additionalProperties: false,
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        return result(asAgent(caller(ctx), (board, handle) => postAction(board, handle, params as unknown as Parameters<typeof postAction>[2])));
      },
    });

    pi.registerTool({
      name: 'board_edit',
      label: edit.title,
      description: edit.description,
      parameters: {
        type: 'object',
        properties: {
          message_id: { type: 'integer', minimum: 1, description: edit.params.message_id },
          body: str(edit.params.body),
          hidden: bool(edit.params.hidden),
        },
        required: ['message_id', 'body'],
        additionalProperties: false,
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        return result(asAgent(caller(ctx), (board, handle, sessionId) => editAction(board, handle, params as unknown as Parameters<typeof editAction>[2], sessionId)));
      },
    });

    pi.registerTool({
      name: 'board_delete',
      label: del.title,
      description: del.description,
      parameters: {
        type: 'object',
        properties: { message_id: { type: 'integer', minimum: 1, description: del.params.message_id } },
        required: ['message_id'],
        additionalProperties: false,
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        return result(asAgent(caller(ctx), (board, handle, sessionId) => deleteAction(board, handle, params.message_id as number, sessionId)));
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
          query: str(read.params.query),
          message_id: { type: 'integer', minimum: 1, description: read.params.message_id },
          waiting: { type: 'string', enum: ['sent', 'received', 'all'], description: read.params.waiting },
          before: { type: 'integer', minimum: 1, description: read.params.before },
        },
        additionalProperties: false,
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        return result(asAgent(caller(ctx), (board, handle) => readAction(board, handle, params)));
      },
    });

    pi.registerTool({
      name: 'board_who',
      label: who.title,
      description: who.description,
      parameters: { type: 'object', properties: { handle: str(who.params.handle) }, additionalProperties: false },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        return result(asAgent(caller(ctx), (board, handle) => whoAction(board, handle, params)));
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
        return result(asAgent(caller(ctx), (board, handle) => channelAction(board, handle, params as unknown as Parameters<typeof channelAction>[2])));
      },
    });

    pi.registerTool({
      name: 'board_claim',
      label: claimTool.title,
      description: claimTool.description,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['claim', 'release'], description: claimTool.params.action },
          paths: { type: 'string', maxLength: 1000, description: claimTool.params.paths },
          note: { type: 'string', maxLength: 200, description: claimTool.params.note },
          channel: str(claimTool.params.channel),
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        return result(asAgent(caller(ctx), (board, handle) => claimAction(board, handle, params as unknown as Parameters<typeof claimAction>[2])));
      },
    });

    pi.registerTool({
      name: 'board_role',
      label: roleTool.title,
      description: roleTool.description,
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['set', 'clear', 'offer', 'accept', 'decline', 'boot', 'ban'], description: roleTool.params.action },
          role: { type: 'string', maxLength: 200, description: roleTool.params.role },
          handle: str(roleTool.params.handle),
          channel: str(roleTool.params.channel),
        },
        required: ['action'],
        additionalProperties: false,
      },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        return result(asAgent(caller(ctx), (board, handle, sessionId) => roleAction(board, handle, params as unknown as Parameters<typeof roleAction>[2], sessionId)));
      },
    });
  };
}

export default createExtension();
