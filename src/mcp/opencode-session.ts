import type { OpencodeApi, OpencodeSession } from '../adapters/opencode-client.ts';
import { type Board, type SessionRow, renderWake } from '../core/index.ts';
import { isHumanPrompt } from '../hooks/claude.ts';
import { samePath } from './codex-session.ts';

/**
 * OpenCode 2 runs one board MCP server per project directory, shared by every
 * session there, so identity is per call: OpenCode tags each tool call with
 * `_meta['ai.opencode/sessionID']`. There are no hooks; instead the server polls
 * the OpenCode service to register sessions, follow their model and deliver
 * mentions (see OpencodeSync).
 */

const HARNESS = 'opencode';

type CallExtra = { _meta?: Record<string, unknown> } | undefined;

export function opencodeSessionOf(extra: CallExtra): string | null {
  const id = extra?._meta?.['ai.opencode/sessionID'];
  return typeof id === 'string' ? id : null;
}

/** Follows parentID up to the top-level session: a subagent acts for its parent. */
async function rootOf(api: OpencodeApi, s: OpencodeSession): Promise<OpencodeSession> {
  let cur = s;
  for (let i = 0; i < 8 && cur.parentID; i++) {
    const parent = await api.getSession(cur.parentID);
    if (!parent) break;
    cur = parent;
  }
  return cur;
}

/**
 * Registers or refreshes a top-level OpenCode session as a live board session.
 * Its handle follows the model the session last ran with (OpenCode's model
 * picker takes effect at the next prompt). It is live while the OpenCode
 * service runs; a new session of the same model in the same directory replaces it.
 */
export function registerOpencodeSession(board: Board, s: OpencodeSession, servicePid: number, state: 'working' | 'idle'): SessionRow | null {
  if (!s.model) return null;
  const model = s.model.id;
  const existing = board.session(s.id);
  if (existing) {
    const { handle } = board.setSessionModel(s.id, model);
    if (existing.state === 'offline' || existing.harness_pid !== servicePid) {
      // Back in use (the user switched back to it): it replaces whichever session holds its handle now.
      board.supersede(s.id, HARNESS, handle, existing.cwd);
      board.restartSession(s.id, servicePid);
    }
    if (existing.state !== state) board.setSessionState(s.id, state);
    if (existing.provider !== s.model.providerID) board.setSessionProvider(s.id, s.model.providerID);
    return board.session(s.id);
  }
  const cwd = s.location?.directory ?? null;
  return board.tx(() => {
    board.supersede(s.id, HARNESS, board.handleMap.handleFor(model), cwd);
    return board.registerSession({ sessionId: s.id, harness: HARNESS, model, cwd, harnessPid: servicePid, state, provider: s.model!.providerID });
  });
}

/** The board identity behind a tool call's session: its top-level session's handle. */
export async function identifyCall(board: Board, api: OpencodeApi, sessionId: string): Promise<{ handle: string; viaSubagent: boolean } | null> {
  const s = await api.getSession(sessionId);
  if (!s) return null;
  const root = await rootOf(api, s);
  const row = registerOpencodeSession(board, root, api.pid, 'working');
  return row ? { handle: row.handle, viaSubagent: root.id !== s.id } : null;
}

export interface SyncOptions {
  log?: (line: string) => void;
  now?: () => number;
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
  private readonly api: OpencodeApi;
  private readonly directory: string;
  private readonly startedAt: number;
  private readonly log: (line: string) => void;
  /** Each session's `time.updated` as of our last look. */
  private readonly seen = new Map<string, number>();

  constructor(board: Board, api: OpencodeApi, directory: string, startedAt: number, opts: SyncOptions = {}) {
    this.board = board;
    this.api = api;
    this.directory = directory;
    this.startedAt = startedAt;
    this.log = opts.log ?? (() => {});
  }

  async tick(): Promise<void> {
    const [all, active] = await Promise.all([this.api.listSessions(), this.api.activeSessions()]);
    const here = all.filter((s) => !s.parentID && s.location && samePath(s.location.directory, this.directory));
    for (const s of here) await this.follow(s, active.has(s.id));
    this.markGone(new Set(here.map((s) => s.id)));
    await this.deliver(active);
  }

  private async follow(s: OpencodeSession, running: boolean): Promise<void> {
    const known = this.board.session(s.id);
    const before = this.seen.get(s.id) ?? this.startedAt;
    this.seen.set(s.id, s.time.updated);
    const used = running || s.time.updated > before || (s.time.viewed ?? 0) > before;
    // Unknown sessions join once used; a replaced or ended one rejoins only when used again.
    if ((!known || known.state === 'offline') && !used) return;
    const row = registerOpencodeSession(this.board, s, this.api.pid, running ? 'working' : 'idle');
    if (row && s.time.updated > before) await this.noteHumanPrompts(s.id, before);
  }

  /** A prompt the user typed in OpenCode (not a board wake) counts as the user taking part. */
  private async noteHumanPrompts(id: string, since: number): Promise<void> {
    try {
      const recent = await this.api.messages(id, 20);
      if (recent.some((m) => m.type === 'user' && m.time.created > since && isHumanPrompt(m.text))) this.board.noteHumanPrompt();
    } catch (e) {
      this.log(`opencode: reading messages of ${id} failed: ${(e as Error).message}`);
    }
  }

  /** Live board sessions of this directory that OpenCode no longer lists were deleted. */
  private markGone(listed: Set<string>): void {
    for (const r of this.board.liveSessions()) {
      if (r.harness === HARNESS && r.cwd && samePath(r.cwd, this.directory) && !listed.has(r.session_id)) {
        this.board.setSessionState(r.session_id, 'offline');
        this.log(`opencode: @${r.handle} session ${r.session_id} is gone; marked offline`);
      }
    }
  }

  private async deliver(active: Set<string>): Promise<void> {
    if (this.board.paused) return;
    // The newest live session holds each handle's wakes.
    const byHandle = new Map<string, SessionRow>();
    for (const r of this.board.liveSessions()) {
      if (r.harness !== HARNESS || !r.cwd || !samePath(r.cwd, this.directory)) continue;
      const cur = byHandle.get(r.handle);
      if (!cur || r.started > cur.started) byHandle.set(r.handle, r);
    }
    for (const r of byHandle.values()) {
      if (!this.board.claimableCount(r.handle)) continue;
      const items = this.board.claimWakes(r.handle, 'opencode');
      if (!items.length) continue;
      const delivery = active.has(r.session_id) ? 'steer' : 'queue';
      try {
        await this.api.prompt(r.session_id, renderWake(r.handle, items), delivery);
        this.board.setSessionState(r.session_id, 'working');
        this.log(`opencode: woke @${r.handle} in ${r.session_id} (${delivery}, ${items.length} mention${items.length > 1 ? 's' : ''})`);
      } catch (e) {
        this.board.releaseWakes(r.handle, items);
        this.log(`opencode: prompt for @${r.handle} failed: ${(e as Error).message}`);
      }
    }
  }
}
