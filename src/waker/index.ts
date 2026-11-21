import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { CodexClient, type CodexThread, type CodexTurn } from '../adapters/codex-client.ts';
import { type Board, LOCK_BEAT_MS, type SessionRow, type WakeItem, renderWake, wakeMarker } from '../core/index.ts';

/** What the waker needs from Codex; the real one talks to the app-server daemon. */
export interface CodexApi {
  readThread(threadId: string): Promise<CodexThread>;
  startTurn(threadId: string, text: string): Promise<string>;
  /** A turn's current state, or null if the thread doesn't list it. */
  readTurn(threadId: string, turnId: string): Promise<CodexTurn | null>;
  /** The id of the thread's turn in progress, or null when none is (an older daemon may not say). */
  activeTurn?(threadId: string): Promise<string | null>;
  /**
   * Adds `text` to the turn in progress (`turn/steer`, Codex 0.171), as the user
   * typing into a running turn does; fails when `turnId` is no longer the active one.
   */
  steerTurn?(threadId: string, turnId: string, text: string): Promise<void>;
  /** Called with every finished turn the connection hears about. */
  onTurnCompleted(cb: (threadId: string, turn: CodexTurn) => void): void;
  close(): void;
}

export class DaemonCodexApi implements CodexApi {
  private client: CodexClient | null = null;
  private listeners: ((threadId: string, turn: CodexTurn) => void)[] = [];

  private async conn(): Promise<CodexClient> {
    if (this.client && !this.client.closed) return this.client;
    const c = new CodexClient();
    c.on('notification', (method: string, params: any) => {
      if (method === 'turn/completed') for (const l of this.listeners) l(params.threadId, params.turn);
    });
    try {
      await c.connect('agent-board-waker');
    } catch (e) {
      // Kill the proxy now: nothing else holds this client, so every failed
      // retry would otherwise leave a process behind (review #8).
      c.close();
      throw e;
    }
    this.client = c;
    return c;
  }

  async listLoaded(): Promise<string[]> {
    const r = await (await this.conn()).request('thread/loaded/list', {});
    return r.data;
  }

  async readThread(threadId: string): Promise<CodexThread> {
    const r = await (await this.conn()).request('thread/read', { threadId });
    return r.thread;
  }

  /** Codex's newest helper subagent threads (guardians among them), loaded or not: see discover. */
  async listHelpers(): Promise<CodexThread[]> {
    const r = await (await this.conn()).request('thread/list', { limit: 20, sourceKinds: ['subAgentOther'] });
    return r.data;
  }

  async startTurn(threadId: string, text: string): Promise<string> {
    const r = await (await this.conn()).request('turn/start', { threadId, input: [{ type: 'text', text }] });
    return r.turn.id;
  }

  async readTurn(threadId: string, turnId: string): Promise<CodexTurn | null> {
    const r = await (await this.conn()).request('thread/turns/list', { threadId, limit: 5 });
    return (r.data as CodexTurn[]).find((t) => t.id === turnId) ?? null;
  }

  async activeTurn(threadId: string): Promise<string | null> {
    const r = await (await this.conn()).request('thread/turns/list', { threadId, limit: 5 });
    return (r.data as CodexTurn[]).find((t) => t.status === 'inProgress')?.id ?? null;
  }

  async steerTurn(threadId: string, turnId: string, text: string): Promise<void> {
    await (await this.conn()).request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text }] });
  }

  onTurnCompleted(cb: (threadId: string, turn: CodexTurn) => void): void {
    this.listeners.push(cb);
  }

  close(): void {
    this.client?.close();
  }
}

interface InFlight {
  handle: string;
  threadId: string;
  items: WakeItem[];
  started: number;
  polled: number;
}

export interface WakerOptions {
  pollMs?: number;
  /** Exit after this long with no live Codex session in the room. */
  idleExitMs?: number;
  /** Stop tracking a wake turn after this long. */
  turnTimeoutMs?: number;
  /** How often to poll a wake turn's status (turn/completed isn't always delivered). */
  turnPollMs?: number;
  /** How often to re-read each live thread's model and status (a /model switch has no hook). */
  modelPollMs?: number;
  signal?: AbortSignal;
  log?: (line: string) => void;
}

const LOCK = 'waker';

/** The live Codex session that should receive wakes for each handle: the newest. */
function targets(board: Board): SessionRow[] {
  const byHandle = new Map<string, SessionRow>();
  for (const s of board.liveSessions()) {
    // Not a board server's own session (BOARD_AGENT without hooks): it has no thread
    // to start a turn in, and must not stand in for one that has (astra's project review, F4).
    if (s.harness !== 'codex' || s.session_id.startsWith('mcp-')) continue;
    const cur = byHandle.get(s.handle);
    if (!cur || s.started > cur.started) byHandle.set(s.handle, s);
  }
  return [...byHandle.values()];
}

/**
 * The waker: one per room. It wakes idle Codex sessions when they are mentioned
 * by starting a turn with the wake text in their thread on the shared app-server
 * daemon, and counts a wake as sent only if that turn doesn't fail. Mentions for
 * a session that is mid-turn wait for its Stop hook or the next idle check.
 */
export async function runWaker(board: Board, api: CodexApi, opts: WakerOptions = {}): Promise<'superseded' | 'idle' | 'aborted'> {
  const pollMs = opts.pollMs ?? 1000;
  const idleExitMs = opts.idleExitMs ?? 10 * 60_000;
  const turnTimeoutMs = opts.turnTimeoutMs ?? 60 * 60_000;
  const turnPollMs = opts.turnPollMs ?? 5000;
  const modelPollMs = opts.modelPollMs ?? 5000;
  /** When each session's thread was last read. */
  const followed = new Map<string, number>();
  const log = opts.log ?? (() => {});
  const mine = String(process.pid);
  const inflight = new Map<string, InFlight>();

  const acquired = board.tx(() => {
    if (board.lockedByOther(LOCK, mine)) return false;
    board.takeLock(LOCK, mine);
    return true;
  });
  let beaten = Date.now();
  if (!acquired) return 'superseded';
  /**
   * Whether this waker still holds the lock, renewing it when due. Checked after
   * every daemon call, not just once a loop: reads can take 20 s each, so a long
   * batch could outlast the lock, and a waker that lost it must not go on to
   * claim mentions and start turns (sol's review, R3).
   */
  const holding = (): boolean => {
    if (Date.now() - beaten < LOCK_BEAT_MS) return board.getMeta(LOCK) === mine;
    if (!board.beatLock(LOCK, mine)) return false;
    beaten = Date.now();
    return true;
  };
  log(`waker ${mine} started for room ${board.room.id}`);

  const finish = (turn: CodexTurn) => {
    const f = inflight.get(turn.id);
    if (!f || turn.status === 'inProgress') return;
    inflight.delete(turn.id);
    // Not left for a later turn when this one never reached the prompt hook (argon's review #5).
    board.setWakeContext(f.threadId, null);
    unsteerable.add(turn.id); // over: a mention now waits for the idle wake
    if (turn.status === 'failed') {
      board.releaseWakes(f.handle, f.items);
      log(`wake turn ${turn.id} for @${f.handle} failed: ${turn.error?.message ?? 'unknown error'}`);
    } else {
      log(`wake turn ${turn.id} for @${f.handle} ${turn.status}`);
    }
  };
  api.onTurnCompleted((_threadId, turn) => finish(turn));
  /** Turns not to steer again: a steer into them failed, or the turn did after one (see steer). */
  const unsteerable = new Set<string>();

  /**
   * Delivers `handle`'s mentions into the thread's turn in progress: the turn gets
   * the wake marker as steered input, whose prompt hook adds the wake text as
   * context, as for a turn the waker starts. The turn is then watched like one: a
   * failed turn gives the mentions back. Nothing when the daemon can't steer, no
   * turn is in progress, or the steer fails (the turn just ended, say): the Stop
   * hook or the next idle wake delivers them then.
   */
  const steer = async (threadId: string, handle: string): Promise<void> => {
    if (!api.steerTurn || !api.activeTurn || board.paused || !board.claimableCount(handle)) return;
    let turnId: string | null;
    try {
      turnId = await api.activeTurn(threadId);
    } catch (e) {
      log(`thread/turns/list ${threadId} failed: ${(e as Error).message}`);
      return;
    }
    // One a steer failed on, or whose steered wake failed, isn't steered again: the
    // mentions wait for its end, not a claim and a failure every second.
    if (!turnId || unsteerable.has(turnId) || !holding()) return;
    const items = board.claimWakes(handle, 'waker');
    if (!items.length) return;
    try {
      board.setWakeContext(threadId, renderWake(handle, items));
      await api.steerTurn(threadId, turnId, wakeMarker());
      inflight.set(turnId, { handle, threadId, items, started: Date.now(), polled: Date.now() });
      log(`steered @${handle} in thread ${threadId} (turn ${turnId}, ${items.length} mention${items.length > 1 ? 's' : ''})`);
    } catch (e) {
      unsteerable.add(turnId);
      board.setWakeContext(threadId, null);
      // Not a failed attempt: the turn ended or moved on, and an idle wake follows.
      board.releaseWakes(handle, items, { failed: false });
      log(`turn/steer for @${handle} failed: ${(e as Error).message}`);
    }
  };

  let lastLive = Date.now();
  try {
    while (!opts.signal?.aborted) {
      if (!holding()) return 'superseded';
      for (const [turnId, f] of inflight) {
        if (Date.now() - f.started > turnTimeoutMs) {
          // Give the mentions back (pending, or failed after 3 attempts) rather
          // than leave them claimed with no turn watching them (kimi review #3).
          inflight.delete(turnId);
          board.setWakeContext(f.threadId, null);
          board.releaseWakes(f.handle, f.items);
          log(`wake turn ${turnId} for @${f.handle} timed out; mentions released`);
          continue;
        }
        if (Date.now() - f.polled < turnPollMs) continue;
        f.polled = Date.now();
        try {
          const turn = await api.readTurn(f.threadId, turnId);
          if (turn) finish(turn);
        } catch (e) {
          log(`thread/turns/list ${f.threadId} failed: ${(e as Error).message}`);
        }
        if (!holding()) return 'superseded';
      }
      const sessions = targets(board);
      if (sessions.length) lastLive = Date.now();
      else if (Date.now() - lastLive > idleExitMs) return 'idle';

      for (let s of sessions) {
        if ([...inflight.values()].some((f) => f.threadId === s.session_id)) continue;
        // A numbered session whose model's handle nobody live holds now (the thread
        // a /new left behind has unloaded) takes it, with its mentions (opus review, P2-5).
        if (board.settleHandle(s.session_id) !== s.handle) s = board.session(s.session_id)!;
        // Read the thread when there is something to deliver, and every few
        // seconds regardless: /model applies to the thread at once, with no hook,
        // so this is how a switch to sol reaches the board before the next prompt.
        const wanted = board.claimableCount(s.handle) > 0 && !board.paused;
        if (!wanted && Date.now() - (followed.get(s.session_id) ?? 0) < modelPollMs) continue;
        followed.set(s.session_id, Date.now());
        let thread: CodexThread;
        try {
          thread = await api.readThread(s.session_id);
        } catch (e) {
          log(`thread/read ${s.session_id} failed: ${(e as Error).message}`);
          if (!holding()) return 'superseded';
          continue;
        }
        if (!holding()) return 'superseded';
        // Gone offline while the daemon answered (its window closed, say): the
        // daemon still has the thread loaded, so it would answer idle, and this
        // read mustn't wake it or bring it back (astra's project review, F9).
        const still = board.session(s.session_id);
        if (!still || still.state === 'offline' || !board.isLive(still)) continue;
        if (thread.status.type === 'notLoaded') {
          board.setSessionState(s.session_id, 'offline');
          log(`@${s.handle} thread ${s.session_id} is not loaded; marked offline`);
          continue;
        }
        // systemError is deliberately woken like idle: Codex leaves a thread in it
        // after any failed turn (a billing error, say) until a turn succeeds, so
        // skipping it would block recovery. A failing wake releases its mentions,
        // and releaseWakes stops after 3 attempts (kimi review #7, astra's triage).
        if (thread.model) {
          const r = board.setSessionModel(s.session_id, thread.model);
          if (r.previous) log(`@${r.previous} is now @${r.handle} in thread ${s.session_id} (model ${thread.model})`);
        }
        // Presence follows the daemon both ways: a poll can land after the Stop
        // hook marked the session idle but before the daemon finished the turn,
        // so a later idle read must restore idle (lifecycle review #2). Threads
        // with a wake in flight are skipped above.
        const now = board.session(s.session_id)!;
        if (thread.status.type === 'active') {
          if (now.state !== 'working') board.setSessionState(s.session_id, 'working');
          // Mid-turn: into the turn in progress (turn/steer), as Pi and DeepSeek Harness
          // do, rather than at its next board call or its end: an agent deep in a long
          // turn saw a mention 7 minutes late (the user, live, Nov 21).
          await steer(s.session_id, now.handle);
          if (!holding()) return 'superseded';
          continue;
        }
        if (now.state === 'working') board.setSessionState(s.session_id, 'idle');
        const handle = board.session(s.session_id)!.handle;
        if (!board.claimableCount(handle) || board.paused) continue;
        const items = board.claimWakes(handle, 'waker');
        if (!items.length) continue;
        // The turn's user message is only a marker; the wake itself reaches the
        // agent through the session's prompt hook as developer context. Anything
        // failing from here gives the claimed mentions back.
        try {
          board.setWakeContext(s.session_id, renderWake(handle, items));
          const turnId = await api.startTurn(s.session_id, wakeMarker());
          inflight.set(turnId, { handle, threadId: s.session_id, items, started: Date.now(), polled: Date.now() });
          board.setSessionState(s.session_id, 'working');
          log(`woke @${handle} in thread ${s.session_id} (turn ${turnId}, ${items.length} mention${items.length > 1 ? 's' : ''})`);
        } catch (e) {
          board.setWakeContext(s.session_id, null);
          board.releaseWakes(handle, items);
          log(`turn/start for @${handle} failed: ${(e as Error).message}`);
        }
      }
      await sleep(pollMs, undefined, { signal: opts.signal }).catch(() => {});
    }
    return 'aborted';
  } finally {
    board.releaseLock(LOCK, mine);
    log(`waker ${mine} stopped`);
  }
}

export function wakerLog(board: Board): (line: string) => void {
  const path = join(board.room.dir, 'waker.log');
  return (line) => {
    try {
      appendFileSync(path, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // Logging must never stop the waker.
    }
  };
}

/** Starts a detached waker for the room unless one is already running. */
export function ensureWaker(board: Board, cliEntry: string = process.argv[1]): boolean {
  if (process.env.BOARD_NO_WAKER) return false;
  if (board.lockedByOther(LOCK, null)) return false;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', cliEntry, 'waker'], {
    cwd: board.room.root,
    env: { ...process.env, BOARD_ROOM_DIR: board.room.root },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  return true;
}
