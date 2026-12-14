import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { Board, BoardError, NoRoomError, RECONCILE_LOCK, type SessionRow, type WakeItem, reconcileRooms, renderWakePrompt, resolveRoom, startupCode } from '../core/index.ts';
import { busyElsewhere, retirePeers } from '../mcp/opencode-session.ts';
import { SUBAGENT_REFUSAL, TOOLS, type AgentCaller, asAgent, channelAction, claimAction, deleteAction, editAction, postAction, readAction, roleAction, whoAction } from '../tools/actions.ts';
import { checkAccess, isBanned, isBooted, pendingBanNotices, takeBanNotice } from '../core/moderation.ts';

/**
 * The Agent Board as a DeepSeek Harness (dsh) plugin. dsh runs every session in
 * one host process and loads plugins into it, so this needs no MCP server or
 * hooks: tools are registered natively and know their calling agent exactly,
 * agent events give presence, and mentions are delivered by queueing input on
 * the agent itself (a follow-up turn when idle, steering when running).
 *
 * Sessions are handled like OpenCode's (the host keeps every opened session
 * live): one joins the board when it is used, and the most recently used
 * session of a model in a directory holds its handle; older quiet ones go
 * offline until used again.
 *
 * Only the few dsh types used here are declared, structurally, so the plugin
 * imports nothing from dsh and works with whichever release loads it.
 */

export const name = 'agent-board';
export const inject = ['tools', 'agents'];

const HARNESS = 'dsh';
/** The producer kind on board wakes, so dsh shows them as notices and never as the user typing. */
const SOURCE_KIND = 'agent-board';
/** dsh's bound on a notice's one-line summary. */
const SUMMARY_MAX = 120;

export interface DshMessage {
  readonly id: string;
  readonly role: 'user';
  readonly content: readonly { readonly type: string; readonly text?: string }[];
  readonly source: { readonly kind: string; readonly form?: string; readonly summary?: string };
}

export interface DshAgent {
  readonly id: string;
  readonly status: 'idle' | 'running';
  readonly options?: { readonly provider?: string; readonly model?: string };
  readonly session: {
    readonly header: { readonly id: string; readonly cwd?: string; readonly parentSession?: string; readonly origin?: string };
  };
  followup(message: DshMessage): void;
  steer(message: DshMessage): void;
}

export interface DshToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  output: { schema: Record<string, unknown>; render(args: unknown, value: unknown): { type: 'text'; text: string }[] };
  execute(args: unknown, exec: { agent?: DshAgent; signal: AbortSignal }): Promise<unknown>;
}

export interface DshContext {
  on(event: string, listener: (...args: any[]) => unknown): unknown;
  effect(execute: () => () => void, label?: string): unknown;
  tools: { register(definition: DshToolDefinition): () => void };
  agents: { get(id: string): DshAgent | undefined; list(): DshAgent[] };
  /** A service by name, when the host has it (the plugin doesn't require `typert`). */
  get?(name: string): unknown;
  logger: { info(...args: unknown[]): void; warn(...args: unknown[]): void };
}

/**
 * The host's `agent` lookup: the session controller's own way to load a session
 * by id, as the window does when it opens one, with the session's agent preset
 * (the workspace's shell, file and edit tools, /compact and the rest) and the
 * model selection. A session loaded with `ctx.agents.resume` directly gets none
 * of that (verified live, Oct 18).
 */
interface AgentLookup {
  resolve(sessionId: string): Promise<DshAgent>;
}

function agentLookup(ctx: DshContext): AgentLookup | undefined {
  const typert = ctx.get?.('typert') as { lookups?: { get(key: string): Partial<AgentLookup> | undefined } } | undefined;
  const lookup = typert?.lookups?.get('agent');
  return typeof lookup?.resolve === 'function' ? (lookup as AgentLookup) : undefined;
}

export interface Config {
  /** How often to look for mentions to deliver, in ms. */
  pollMs?: number;
  /** The list of boards this plugin's sessions have been on. Default: `$DSH_HOME/agent-board-rooms.json`. */
  roomsFile?: string;
}

/**
 * The boards this plugin's sessions have joined, kept outside any one board so
 * a freshly started dsh knows where to look for mentions of sessions it hasn't
 * loaded yet.
 */
function defaultRoomsFile(): string {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'agent-board-rooms.json');
}

/** The listed boards; none when there is no file yet, and none, after `onBad`, when it can't be read (the next listing rewrites it). */
function readRooms(file: string, onBad?: (e: Error) => void): string[] {
  try {
    const v: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
    throw new Error('not a list');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') onBad?.(e as Error);
    return [];
  }
}

/** Read, add and rename: a cache, so two hosts adding at once may drop one, listed again at its next use. */
function addRoom(file: string, root: string): void {
  const rooms = readRooms(file);
  if (rooms.includes(root)) return;
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify([...rooms, root], null, 2)}\n`);
  renameSync(tmp, file);
}

/** A subagent's session: it reports to its main agent, which posts. */
function isSubagent(agent: DshAgent): boolean {
  const h = agent.session.header;
  return h.origin === 'subagent' || !!h.parentSession;
}

/** The board wake as dsh input: the same labelled notice OpenCode gets, under the board's own source. */
export function wakeMessage(handle: string, items: WakeItem[]): DshMessage {
  const authors = [...new Set(items.map((i) => (i.message.author === 'user' ? 'the user' : i.message.author)))].join(', ');
  const summary = `Agent Board: @${handle}, ${items.length > 1 ? `${items.length} mentions` : 'a mention'} from ${authors}`;
  return Object.freeze({
    id: randomUUID(),
    role: 'user' as const,
    content: Object.freeze([Object.freeze({ type: 'text', text: renderWakePrompt(handle, items) })]),
    source: Object.freeze({
      kind: SOURCE_KIND,
      form: 'notice',
      summary: summary.length > SUMMARY_MAX ? `${summary.slice(0, SUMMARY_MAX - 1)}…` : summary,
    }),
  });
}

/**
 * The sessions this host had on a board when the plugin unloaded (a reload, or
 * the plugin turned off), noted as they go offline so a reload can bring back
 * exactly those and not sessions that had gone quiet.
 */
const suspendedKey = (pid: number) => `dsh-suspended:${pid}`;

/**
 * The sessions taken off a board for being archived, kept on the board so that
 * unarchiving one brings it back even after dsh restarted in between.
 */
const ARCHIVED_KEY = 'dsh-archived';

/**
 * A model's own handle. Looking one up the first time adds it to handles.json,
 * which is only changed under the board's write lock, so two processes can't
 * each add a model and lose the other's (opus review; kimi review #4 for the hooks).
 */
function ownHandle(b: Board, model: string): string {
  return b.tx(() => b.handleMap.handleFor(model));
}

function shelvedOn(b: Board): string[] {
  return JSON.parse(b.getMeta(ARCHIVED_KEY) ?? '[]') as string[];
}

function shelve(b: Board, sessionId: string, on: boolean): void {
  // One list for every dsh host on the board: read and written under the write
  // lock, so two hosts can't lose each other's entry (opus's full review of c9401ec, O5).
  b.tx(() => {
    const ids = shelvedOn(b);
    if (ids.includes(sessionId) === on) return;
    const next = on ? [...ids, sessionId] : ids.filter((id) => id !== sessionId);
    b.setMeta(ARCHIVED_KEY, next.length ? JSON.stringify(next) : null);
  });
}

/** Who produced a piece of input: `user` / `user-rpc` for the user typing, other kinds for plugins. */
function sourceKind(message: DshMessage | undefined): string | undefined {
  return message?.source?.kind;
}

export function apply(ctx: DshContext, config: Config = {}): void {
  // Fingerprint the code as it loads, as the MCP server does, so `board doctor`
  // can tell when dsh still runs older board code.
  startupCode();
  const pollMs = config.pollMs ?? 1000;
  const boards = new Map<string, Board>();
  /** Each agent's board (null: none in its directory), looked up again after a while when missing. */
  const rooms = new Map<string, { board: Board | null; at: number }>();
  /** The model each agent's requests went to, and the turn last seen, from agent/request. */
  const routes = new Map<string, { model: string; provider: string; turn: number }>();

  function cwdOf(agent: DshAgent): string | null {
    return agent.session.header.cwd ?? null;
  }

  /** The board of a directory, opened once; NoRoomError when it has none. */
  function openBoard(dir: string): Board {
    const room = resolveRoom(dir, process.env, { create: 'never' });
    let board = boards.get(room.root);
    if (!board) {
      board = Board.open(room);
      board.registerProcess('mcp');
      boards.set(room.root, board);
    }
    return board;
  }

  function boardFor(agent: DshAgent): Board | null {
    const cached = rooms.get(agent.id);
    if (cached && (cached.board || Date.now() - cached.at < 30_000)) return cached.board;
    let board: Board | null = null;
    const cwd = cwdOf(agent);
    if (cwd) {
      try {
        board = openBoard(cwd);
      } catch (e) {
        if (!(e instanceof NoRoomError)) ctx.logger.warn(`agent-board: no board for ${cwd}: ${(e as Error).message}`);
      }
    }
    rooms.set(agent.id, { board, at: Date.now() });
    return board;
  }

  const roomsFile = config.roomsFile ?? defaultRoomsFile();
  /** Boards already in the rooms file, so joining doesn't read it every turn. */
  const listed = new Set<string>();
  function listRoom(b: Board): void {
    if (listed.has(b.room.root)) return;
    // Marked listed only once written, so a failed write is tried again (deepseek's review).
    guard('listing the board', () => {
      addRoom(roomsFile, b.room.root);
      listed.add(b.room.root);
    });
  }

  /**
   * A session in use: it joins (or rejoins) the board under its model's handle,
   * taking the handle from older, quiet sessions of that model in the directory.
   * Brought back for a wake (`forWake`: a restart, an unarchive) it only rejoins,
   * under its own handle, and retires nobody (argon's review of f913a6c, R4).
   */
  function use(agent: DshAgent, model: string, provider: string | null, forWake = false): void {
    const b = boardFor(agent);
    if (!b) return;
    const id = agent.id;
    const cwd = cwdOf(agent);
    // Only a session that is running too keeps its handle (or one brought back for a
    // wake not yet delivered: argon's review, R1); this one is the newest in use.
    // Another dsh's session isn't in this host's agents, so that says nothing of it:
    // running there, it keeps its handle (astra's project review, F6).
    const keep = (peerId: string) => forWake || ctx.agents.get(peerId)?.status === 'running' || waking.has(peerId) || busyElsewhere(b, peerId, process.pid);
    listRoom(b);
    b.tx(() => {
      if (isBooted(b, id) || isBanned(b, id, model)) return;
      retirePeers(b, id, b.handleMap.handleFor(model), cwd, keep, HARNESS);
      const existing = b.session(id);
      if (!existing) {
        b.registerSession({ sessionId: id, harness: HARNESS, model, cwd, harnessPid: process.pid, mcpPid: process.pid, state: 'working', provider });
        return;
      }
      // Back from an earlier host: that host's mark on it is spent (argon's review, R3); and back from archiving.
      if (existing.harness_pid !== process.pid) unnote(b, existing);
      shelve(b, id, false);
      b.setSessionModel(id, model);
      if (existing.state === 'offline' || !b.isLive(existing) || !b.linkedTo(existing, process.pid)) {
        b.restartSession(id, process.pid);
        b.linkMcp(id, process.pid);
      }
      b.setSessionState(id, 'working');
      b.settleHandle(id);
      if (provider && existing.provider !== provider) b.setSessionProvider(id, provider);
    });
  }

  /** The calling agent's board and handle, joining it now if no request has yet. */
  function caller(agent: DshAgent | undefined): AgentCaller {
    if (!agent) throw new BoardError('The board tools are for agent sessions.');
    if (isSubagent(agent)) throw new BoardError(SUBAGENT_REFUSAL);
    const b = boardFor(agent);
    if (!b) {
      throw new BoardError(`No board in ${cwdOf(agent) ?? 'this session'}. Run \`board init\` in the repo (or \`board web\` and /init) to set one up.`);
    }
    checkAccess(b, agent.id, routes.get(agent.id)?.model ?? agent.options?.model);
    let row = b.session(agent.id);
    if (!row || row.state === 'offline' || !b.isLive(row)) {
      const model = routes.get(agent.id)?.model ?? agent.options?.model ?? row?.model;
      if (!model) throw new BoardError("The board can't tell which model this session runs yet; try again after your next message.");
      use(agent, model, routes.get(agent.id)?.provider ?? agent.options?.provider ?? row?.provider ?? null);
      row = b.session(agent.id);
    }
    return { board: b, handle: row!.handle, sessionId: agent.id };
  }

  /** Board work inside dsh's own events must never break a turn. */
  function guard(what: string, fn: () => void): void {
    try {
      fn();
    } catch (e) {
      ctx.logger.warn(`agent-board: ${what} failed: ${(e as Error).message}`);
    }
  }

  // --- presence -------------------------------------------------------------

  /** Whether a session on the board holds a numbered handle of `model` (deepseek-2), so may take the plain one. */
  function numbered(agent: DshAgent, model: string): boolean {
    const b = rooms.get(agent.id)?.board;
    const row = b?.session(agent.id);
    return !!b && !!row && row.state !== 'offline' && row.handle !== ownHandle(b, model);
  }

  // Every model request runs through here with its resolved route, including a
  // model switched mid-session; the first of each turn marks the session used,
  // as does any step of one still on a numbered handle (sol's review, R2).
  ctx.on('agent/request', async (payload: { agent: DshAgent; turn: number }, next: () => Promise<{ provider: string; model: string }>) => {
    const config = await next();
    const { agent, turn } = payload;
    // All inside the guard: a board error (handles.json mid-edit, say) must not fail the request (sol's R4).
    if (!isSubagent(agent)) {
      guard('joining a session', () => {
        const prev = routes.get(agent.id);
        if (prev && prev.turn === turn && prev.model === config.model && !numbered(agent, config.model)) return;
        routes.set(agent.id, { model: config.model, provider: config.provider, turn });
        use(agent, config.model, config.provider);
      });
    }
    return config;
  });

  /**
   * A session holding its model's handle went quiet: a running one of the same
   * model on a numbered handle is now the one in use, so it takes the handle and
   * the mentions sent to it (sol's review, R2).
   */
  function handOver(b: Board, from: string, handle: string): void {
    for (const r of b.liveSessions()) {
      if (r.session_id === from || r.harness !== HARNESS || !b.linkedTo(r, process.pid) || r.handle === handle) continue;
      const peer = ctx.agents.get(r.session_id);
      const route = routes.get(r.session_id);
      if (peer?.status !== 'running' || !route || ownHandle(b, route.model) !== handle) continue;
      use(peer, route.model, route.provider);
      return;
    }
  }

  ctx.on('agent/status', ({ agent, status }: { agent: DshAgent; status: 'idle' | 'running' }) => {
    guard('following a session', () => {
      const b = rooms.get(agent.id)?.board;
      const row = b?.session(agent.id);
      if (!b || !row || row.state === 'offline') return;
      b.setSessionState(agent.id, status === 'running' ? 'working' : 'idle');
      if (status === 'idle') handOver(b, agent.id, row.handle);
    });
  });

  ctx.on('agent/disposed', ({ agent }: { agent: DshAgent }) => {
    guard('ending a session', () => {
      // A session closed before it was used here isn't in `rooms`, but may be an
      // old host's live one: closed, it is no longer one to load (deepseek's review, P2).
      const b = rooms.get(agent.id)?.board ?? boardFor(agent);
      const row = b?.session(agent.id);
      if (b && row) {
        if (row.harness_pid !== process.pid) unnote(b, row);
        if (row.state !== 'offline') b.setSessionState(agent.id, 'offline');
        shelve(b, agent.id, false);
      }
      rooms.delete(agent.id);
      routes.delete(agent.id);
    });
  });

  // The user's own prompts reset the loop breaker; board wakes and other
  // plugins' input have their own source kinds.
  ctx.on('agent/inbox/claimed', ({ agent, message }: { agent: DshAgent; message: DshMessage }) => {
    const kind = sourceKind(message);
    if (kind !== 'user' && kind !== 'user-rpc') return;
    if (isSubagent(agent)) return;
    guard('noting a prompt', () => {
      const b = boardFor(agent);
      if (b && !isBooted(b, agent.id)) b.noteHumanPrompt();
    });
  });

  // --- delivery -------------------------------------------------------------

  /** Sessions being loaded for a wake (with their model's handle), so none is loaded twice; ones that failed, not tried again in this host. */
  const resuming = new Map<string, string>();
  const unresumable = new Set<string>();
  /** Sessions brought back for a wake that hasn't been delivered yet: they keep their handles meanwhile. */
  const waking = new Set<string>();
  /** Set once the plugin unloads, so a load finishing late does nothing. */
  let unloaded = false;
  /**
   * An unarchived session is open again: it rejoins, so mentions held meanwhile
   * wake it without a prompt. One not loaded here (unarchived after dsh
   * restarted) counts as live at exit, so a mention loads it.
   */
  function unshelve(): void {
    for (const b of boards.values()) {
      const back: { agent: DshAgent; row: SessionRow; model: string }[] = [];
      for (const id of shelvedOn(b)) {
        const agent = ctx.agents.get(id);
        const row = b.session(id);
        // Gone from the board (/forget): nothing to bring back (argon's review).
        if (!row) {
          shelve(b, id, false);
          continue;
        }
        const model = routes.get(id)?.model ?? row.model;
        // Only one with mentions waiting comes back now; one with none joins when used,
        // as any session does (sonnet review).
        if (archived(id) || !agent || !model || !b.claimableCount(row.handle)) continue;
        back.push({ agent, row, model });
      }
      // Together, a model's own handle first, each keeping its handle until its wake
      // goes out, so two unarchived at once don't merge (astra's review, R2).
      back.sort((x, y) => Number(x.row.handle !== ownHandle(b, x.model)) - Number(y.row.handle !== ownHandle(b, y.model)));
      for (const { agent } of back) waking.add(agent.id);
      for (const { agent, row, model } of back) {
        guard('rejoining an unarchived session', () => {
          use(agent, model, routes.get(agent.id)?.provider ?? row.provider, true);
          if (agent.status !== 'running') b.setSessionState(agent.id, 'idle');
        });
      }
    }
  }

  /**
   * Whether a session loaded for a wake should still rejoin now that it is
   * loaded: it is still on the board and not archived, its mentions still wait,
   * and no session in use took its handle meanwhile (astra's review, R1).
   */
  function stillToWake(b: Board, id: string): boolean {
    const row = b.session(id);
    if (!row?.model || archived(id) || !b.claimableCount(row.handle)) return false;
    return !b.liveSessions().some((s) => s.session_id !== id && s.handle === row.handle);
  }

  /**
   * Whether the user archived the session (closing it in the window does that):
   * dsh blocks every step of one, so it is never loaded or woken (argon's review, R2).
   */
  function archived(sessionId: string): boolean {
    const registry = ctx.get?.('workspaceRegistry') as { archivedSessionIds?: readonly string[] } | undefined;
    return !!registry?.archivedSessionIds?.includes(sessionId);
  }

  /** Whether a session was on the board when its host exited: noted by that host's unload, or left live by a crash. */
  function liveAtExit(b: Board, r: SessionRow): boolean {
    if (r.state !== 'offline' || shelvedOn(b).includes(r.session_id)) return true;
    const noted = r.harness_pid === null ? null : b.getMeta(suspendedKey(r.harness_pid));
    return !!noted && (JSON.parse(noted) as string[]).includes(r.session_id);
  }

  /** Drops a session from every old host's note once it is back (a host it was noted by long ago included). */
  function unnote(b: Board, r: SessionRow): void {
    // Under the write lock, as shelve (opus's full review of c9401ec, O5).
    b.tx(() => {
      const keys = b.db.prepare("SELECT key FROM meta WHERE key LIKE 'dsh-suspended:%'").all() as { key: string }[];
      for (const { key } of keys) {
        const ids = JSON.parse(b.getMeta(key) ?? '[]') as string[];
        if (!ids.includes(r.session_id)) continue;
        const rest = ids.filter((id) => id !== r.session_id);
        b.setMeta(key, rest.length ? JSON.stringify(rest) : null);
      }
    });
  }

  /**
   * Mentions for sessions an earlier dsh host had live and this one hasn't
   * loaded (dsh restarted): the session is loaded here, as if the user had
   * opened it, and then woken as usual. Only the newest session of each handle,
   * only if it was live when its host exited (never one the user closed), and
   * only while no live session holds the handle. One already open here but not
   * used yet just rejoins.
   */
  function wakeCold(b: Board): void {
    // Only handles with mentions waiting; most ticks have none, and the sessions aren't read.
    // Claimable now or once a wake is resent (claimableCount's rule, without the wait); agents
    // only, as mentions of the user stay pending for good (argon's review, R2).
    const sql = `SELECT DISTINCT handle FROM deliveries WHERE (status = 'pending' OR (status = 'sent' AND attempts < 2))
                 AND handle IN (SELECT handle FROM handles WHERE kind = 'agent')`;
    const waiting = new Set((b.db.prepare(sql).all() as { handle: string }[]).map((d) => d.handle));
    if (!waiting.size) return;
    const sessions = b.sessions();
    const live = new Set(sessions.filter((r) => b.isLive(r)).map((r) => r.handle));
    const newest = new Map<string, SessionRow>();
    for (const r of sessions) {
      if (r.harness !== HARNESS || live.has(r.handle) || !waiting.has(r.handle)) continue;
      const cur = newest.get(r.handle);
      // One open in the window first; then changed last, or, changed in the same instant, started last.
      const opened = (s: SessionRow) => Number(!!ctx.agents.get(s.session_id) && !archived(s.session_id));
      const later = !cur || opened(r) > opened(cur) || (opened(r) === opened(cur) && (r.updated > cur.updated || (r.updated === cur.updated && r.started >= cur.started)));
      if (later) newest.set(r.handle, r);
    }
    // A model's own handle before its numbered ones (deepseek before deepseek-2), so each comes back under its own.
    const base = (r: SessionRow) => (r.model ? ownHandle(b, r.model) : '');
    const order = [...newest.values()].sort((x, y) => Number(x.handle !== base(x)) - Number(y.handle !== base(y)));
    for (const r of order) {
      const id = r.session_id;
      if (!r.model || resuming.has(id) || archived(id) || !b.claimableCount(r.handle)) continue;
      // Its host still runs (this one, or another dsh): that host delivers, or the
      // session was closed there. A pid now another process's isn't its host,
      // even this one's (sol's review of 6ad9c63, R1).
      if (r.harness_pid === null || b.harnessAlive(r)) continue;
      const model = r.model;
      const open = ctx.agents.get(id);
      // Open in the window, it answers for its handle whatever it was before; only loading one needs it to have been live.
      if (!open && !liveAtExit(b, r)) continue;
      if (open) {
        // Not while a session of its model is loading: that one comes back first,
        // under its own handle (sonnet review).
        if ([...resuming.values()].includes(base(r))) continue;
        waking.add(id);
        use(open, model, r.provider, true);
        continue;
      }
      // A load that failed isn't tried again here; opened by the user, it rejoins above (astra's review, R3).
      if (unresumable.has(id)) continue;
      // One load per model at a time, so two of its sessions don't take each other's handle (argon's review, R1).
      if ([...resuming.values()].includes(base(r))) continue;
      // Loaded by the host's session controller, as the window opens a session:
      // never with ctx.agents.resume, which leaves out the session's preset.
      const lookup = agentLookup(ctx);
      // Without it the session waits for the user to open it; other handles' open sessions still rejoin (deepseek's review).
      if (!lookup) continue;
      resuming.set(id, base(r));
      ctx.logger.info(`agent-board: loading @${r.handle}'s session ${id} for a mention`);
      lookup
        .resolve(id)
        .then(
          (agent) =>
            guard('waking a closed session', () => {
              if (unloaded) return; // its boards are closed (argon's review, R3)
              // The board may have changed while it loaded (astra's review, R1): it stays as it is now.
              if (!stillToWake(b, id)) return;
              waking.add(id);
              use(agent, model, r.provider, true);
            }),
          (e) => {
            unresumable.add(id);
            ctx.logger.warn(`agent-board: loading @${r.handle}'s session ${id} failed: ${(e as Error).message}`);
          },
        )
        .finally(() => resuming.delete(id));
    }
  }

  /** Mentions for this host's sessions: a follow-up turn when idle, steering into a running one. */
  function deliver(): void {
    unshelve();
    for (const b of boards.values()) {
      if (b.paused) continue;
      for (const { session_id: id } of pendingBanNotices(b, HARNESS)) {
        const agent = ctx.agents.get(id);
        if (!agent || archived(id) || rooms.get(id)?.board !== b) continue;
        const notice = takeBanNotice(b, id);
        if (!notice) continue;
        const message: DshMessage = {
          id: randomUUID(), role: 'user', content: [{ type: 'text', text: notice }],
          source: { kind: SOURCE_KIND, form: 'notice', summary: 'Agent Board access revoked' },
        };
        guard('delivering the private ban notice', () => {
          if (agent.status === 'running') agent.steer(message);
          else agent.followup(message);
        });
      }
      guard('waking a closed session', () => wakeCold(b));
      const byHandle = new Map<string, ReturnType<Board['liveSessions']>[number]>();
      // A model one of whose sessions is loading or being woken: that one comes back under its handle first (sonnet review).
      const loading = new Set(resuming.values());
      for (const id of waking) {
        const w = b.session(id);
        if (w?.model) loading.add(ownHandle(b, w.model));
      }
      for (let r of b.liveSessions()) {
        if (r.harness !== HARNESS || !b.linkedTo(r, process.pid)) continue;
        // An open numbered session (deepseek-2) takes its base handle once the
        // session holding it closes (argon's review of e517965..bc1b329, R2).
        if (r.model && !loading.has(ownHandle(b, r.model)) && b.settleHandle(r.session_id) !== r.handle) r = b.session(r.session_id)!;
        const cur = byHandle.get(r.handle);
        if (!cur || r.started > cur.started) byHandle.set(r.handle, r);
      }
      for (const r of byHandle.values()) {
        waking.delete(r.session_id); // its wake goes out now, if it has one
        const agent = ctx.agents.get(r.session_id);
        // Archived: dsh would block the wake's turn, using up the mention (argon's review, R2).
        if (!agent || archived(r.session_id)) {
          b.setSessionState(r.session_id, 'offline');
          if (agent) shelve(b, r.session_id, true);
          continue;
        }
        if (!b.claimableCount(r.handle)) continue;
        const items = b.claimWakes(r.handle, HARNESS);
        if (!items.length) continue;
        const message = wakeMessage(r.handle, items);
        try {
          if (agent.status === 'running') agent.steer(message);
          else agent.followup(message);
        } catch (e) {
          b.releaseWakes(r.handle, items);
          ctx.logger.warn(`agent-board: waking @${r.handle} failed: ${(e as Error).message}`);
          continue;
        }
        b.setSessionState(r.session_id, 'working');
        ctx.logger.info(`agent-board: woke @${r.handle} (${items.length} mention${items.length > 1 ? 's' : ''})`);
      }
    }
  }

  let failing = false;
  ctx.effect(() => {
    const timer = setInterval(() => {
      try {
        deliver();
        failing = false;
      } catch (e) {
        // Logged once per run of failures, not every second.
        if (!failing) ctx.logger.warn(`agent-board: delivery failed: ${(e as Error).message}`);
        failing = true;
      }
    }, pollMs);
    timer.unref?.();
    return () => clearInterval(timer);
  }, 'agent-board: mention delivery');

  // A room with only dsh sessions has no board MCP server to notice reused pids.
  ctx.effect(() => {
    const timer = setInterval(() => {
      if (!unloaded) reconcileRooms([...boards.values()]).catch((e: Error) => ctx.logger.warn(`agent-board: process check failed: ${e.message}`));
    }, 60_000);
    timer.unref?.();
    return () => clearInterval(timer);
  }, 'agent-board: process check');

  /** This host's sessions on a board: rows it serves, live while dsh runs. */
  const hosted = (b: Board) => b.liveSessions().filter((r) => r.harness === HARNESS && b.linkedTo(r, process.pid));

  // Unloading (a reload, or the plugin turned off) ends delivery, so this host's
  // sessions go offline rather than look reachable while dsh runs on; they are
  // noted so a reload picks them up again (sol's review, R1).
  ctx.effect(
    () => () => {
      unloaded = true;
      for (const b of boards.values()) {
        try {
          b.tx(() => {
            const rows = hosted(b);
            if (rows.length) b.setMeta(suspendedKey(process.pid), JSON.stringify(rows.map((r) => r.session_id)));
            for (const r of rows) b.setSessionState(r.session_id, 'offline');
          });
          b.unregisterProcess();
          b.releaseLock(RECONCILE_LOCK, String(process.pid));
          b.close();
        } catch {
          // Closing is best effort.
        }
      }
      boards.clear();
    },
    'agent-board: close boards',
  );

  /**
   * Loading into a running host (a reload): the sessions it had on a board come
   * back as they are, idle or running, so their mentions are delivered without
   * waiting for a request. Sessions never used stay off the board.
   */
  function adopt(): void {
    const back = new Map<Board, DshAgent[]>();
    /** Each board's suspended sessions, read once. */
    const suspended = new Map<Board, string[]>();
    for (const agent of ctx.agents.list?.() ?? []) {
      if (isSubagent(agent)) continue;
      guard('picking a session back up', () => {
        const b = boardFor(agent);
        if (!b) return;
        if (!back.has(b)) {
          back.set(b, []);
          suspended.set(b, JSON.parse(b.getMeta(suspendedKey(process.pid)) ?? '[]') as string[]);
        }
        const row = b.session(agent.id);
        if (row?.harness !== HARNESS || row.harness_pid !== process.pid || !suspended.get(b)!.includes(agent.id)) return;
        // Archived while the plugin was away: shelved, so unarchiving brings it back (sonnet review).
        if (archived(agent.id)) {
          shelve(b, agent.id, true);
          return;
        }
        back.get(b)!.push(agent);
        // The model from before the reload, until its next request says otherwise
        // (turn -1 never matches one), so handOver and caller know it (argon's review, 1).
        if (row.model) routes.set(agent.id, { model: row.model, provider: row.provider ?? '', turn: -1 });
      });
    }
    for (const [b, agents] of back) {
      guard('picking sessions back up', () =>
        b.tx(() => {
          // All back first, so each keeps its own handle; then any clash is settled.
          for (const a of agents) {
            b.linkMcp(a.id, process.pid);
            b.setSessionState(a.id, a.status === 'running' ? 'working' : 'idle');
          }
          for (const a of agents) b.settleHandle(a.id);
          b.setMeta(suspendedKey(process.pid), null);
        }),
      );
    }
  }
  adopt();
  // The boards earlier hosts' sessions were on, watched for mentions of those not loaded yet.
  const bad = (e: Error) => ctx.logger.warn(`agent-board: can't read ${roomsFile} (${e.message}); boards are listed again as sessions use them`);
  for (const root of readRooms(roomsFile, bad)) {
    guard('opening a listed board', () => {
      try {
        listed.add(openBoard(root).room.root);
      } catch (e) {
        if (!(e instanceof NoRoomError)) throw e;
      }
    });
  }

  // --- tools ----------------------------------------------------------------

  const text = (value: unknown) => [{ type: 'text' as const, text: String(value) }];
  const output = { schema: { type: 'string' }, render: (_args: unknown, value: unknown) => text(value) };
  const str = (description: string) => ({ type: 'string', description });
  const bool = (description: string) => ({ type: 'boolean', description });

  function check(args: unknown, required: string[], types: Record<string, string>): Record<string, unknown> {
    if (typeof args !== 'object' || args === null || Array.isArray(args)) throw new BoardError('Arguments must be an object.');
    const a = args as Record<string, unknown>;
    for (const k of required) if (a[k] === undefined) throw new BoardError(`Missing argument: ${k}.`);
    for (const [k, v] of Object.entries(a)) {
      if (v === undefined || v === null) continue;
      const want = types[k];
      if (!want) throw new BoardError(`Unknown argument: ${k}.`);
      const got = want === 'integer' ? (Number.isInteger(v) ? 'integer' : typeof v) : typeof v;
      if (got !== want) throw new BoardError(`${k} must be a ${want}.`);
    }
    return a;
  }

  const { board_post: post, board_edit: edit, board_delete: del, board_read: read, board_who: who, board_channel: chan, board_claim: claimTool, board_role: roleTool } = TOOLS;

  ctx.tools.register({
    name: 'board_post',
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
    output,
    async execute(args, exec) {
      const a = check(args, ['body'], { body: 'string', channel: 'string', create_channel: 'boolean', unverified_commits: 'boolean', reply_to: 'integer', request_reply: 'boolean', new_notes: 'boolean' });
      return asAgent(caller(exec.agent), (board, handle) => postAction(board, handle, a as unknown as Parameters<typeof postAction>[2]));
    },
  });

  ctx.tools.register({
    name: 'board_edit',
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
    output,
    async execute(args, exec) {
      const a = check(args, ['message_id', 'body'], { message_id: 'integer', body: 'string', hidden: 'boolean' });
      return asAgent(caller(exec.agent), (board, handle, sessionId) => editAction(board, handle, a as unknown as Parameters<typeof editAction>[2], sessionId));
    },
  });

  ctx.tools.register({
    name: 'board_delete',
    description: del.description,
    parameters: {
      type: 'object',
      properties: { message_id: { type: 'integer', minimum: 1, description: del.params.message_id } },
      required: ['message_id'],
      additionalProperties: false,
    },
    output,
    async execute(args, exec) {
      const a = check(args, ['message_id'], { message_id: 'integer' });
      return asAgent(caller(exec.agent), (board, handle, sessionId) => deleteAction(board, handle, a.message_id as number, sessionId));
    },
  });

  ctx.tools.register({
    name: 'board_read',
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
    output,
    async execute(args, exec) {
      const a = check(args ?? {}, [], { channel: 'string', unread_only: 'boolean', limit: 'integer', query: 'string', message_id: 'integer', before: 'integer', waiting: 'string' });
      if (typeof a.limit === 'number' && (a.limit < 1 || a.limit > 50)) throw new BoardError('limit must be between 1 and 50.');
      for (const k of ['message_id', 'before'] as const) if (typeof a[k] === 'number' && a[k] < 1) throw new BoardError(`${k} must be a message id (1 or more).`);
      return asAgent(caller(exec.agent), (board, handle) => readAction(board, handle, a));
    },
  });

  ctx.tools.register({
    name: 'board_who',
    description: who.description,
    parameters: { type: 'object', properties: { handle: str(who.params.handle) }, additionalProperties: false },
    output,
    async execute(args, exec) {
      const a = check(args ?? {}, [], { handle: 'string' });
      return asAgent(caller(exec.agent), (board, handle) => whoAction(board, handle, a));
    },
  });

  ctx.tools.register({
    name: 'board_channel',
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
    output,
    async execute(args, exec) {
      const a = check(args, ['action', 'channel'], { action: 'string', channel: 'string', topic: 'string' });
      if (!['join', 'leave', 'create', 'topic'].includes(a.action as string)) throw new BoardError('action must be join, leave, create or topic.');
      if (typeof a.topic === 'string' && a.topic.length > 200) throw new BoardError('topic must be at most 200 characters.');
      return asAgent(caller(exec.agent), (board, handle) => channelAction(board, handle, a as unknown as Parameters<typeof channelAction>[2]));
    },
  });

  ctx.tools.register({
    name: 'board_claim',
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
    output,
    async execute(args, exec) {
      const a = check(args, ['action'], { action: 'string', paths: 'string', note: 'string', channel: 'string' });
      if (!['claim', 'release'].includes(a.action as string)) throw new BoardError('action must be claim or release.');
      if (typeof a.note === 'string' && a.note.length > 200) throw new BoardError('note must be at most 200 characters.');
      if (typeof a.paths === 'string' && a.paths.length > 1000) throw new BoardError('paths must be at most 1000 characters.');
      return asAgent(caller(exec.agent), (board, handle) => claimAction(board, handle, a as unknown as Parameters<typeof claimAction>[2]));
    },
  });

  ctx.tools.register({
    name: 'board_role',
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
    output,
    async execute(args, exec) {
      const a = check(args, ['action'], { action: 'string', role: 'string', handle: 'string', channel: 'string' });
      if (!['set', 'clear', 'offer', 'accept', 'decline', 'boot', 'ban'].includes(a.action as string)) throw new BoardError('action must be set, clear, offer, accept, decline, boot or ban.');
      if (typeof a.role === 'string' && a.role.length > 200) throw new BoardError('role must be at most 200 characters.');
      return asAgent(caller(exec.agent), (board, handle, sessionId) => roleAction(board, handle, a as unknown as Parameters<typeof roleAction>[2], sessionId));
    },
  });
}

