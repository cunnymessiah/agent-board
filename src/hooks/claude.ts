import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Board, LOCK_BEAT_MS, type SessionRow, claudeCurrentKey, findAncestor, notesHint, procOf, renderWake, resolveRoom, roleNote } from '../core/index.ts';
import { SUBAGENT_REFUSAL } from '../tools/actions.ts';
import { accessDenial, isBanned, isBooted, syncRefused, takeBanNotice } from '../core/moderation.ts';

/** The JSON Claude Code sends hooks on stdin (the fields we use). */
export interface ClaudeHookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  source?: string;
  model?: string;
  to_model?: string;
  stop_hook_active?: boolean;
  prompt?: string;
  agent_id?: string;
  reason?: string;
}

export interface HookResult {
  exitCode: number;
  stdout?: string;
  stderr?: string;
}

const HARNESS = 'claude-code';
const CLAUDE_EXE = /^claude(\.exe)?$/i;

const ok = (stdout?: string): HookResult => ({ exitCode: 0, stdout });

function context(event: string, text: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
}

/**
 * The session's project folder, where Claude Code started it: not the hook's
 * `cwd`, which follows the agent's `cd` (into a nested repo with no board, say;
 * the user, live in a swarm test, Nov 2). The board server resolves it the same way.
 */
function projectDir(input: ClaudeHookInput, env: NodeJS.ProcessEnv): string {
  return env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
}

function openFor(input: ClaudeHookInput, env: NodeJS.ProcessEnv): Board {
  return Board.open(resolveRoom(projectDir(input, env), env, { create: 'never' }));
}

/**
 * The claude process this hook runs under: `CLAUDE_PID` when Claude Code sets it,
 * else the process tree, which also says when it started.
 */
export function claudeProc(env: NodeJS.ProcessEnv = process.env): { pid: number; started?: number } | null {
  if (env.CLAUDE_PID && /^\d+$/.test(env.CLAUDE_PID)) return { pid: Number(env.CLAUDE_PID) };
  return findAncestor(CLAUDE_EXE);
}

/**
 * The model of the latest response in the session transcript. SessionStart omits
 * `model` on resume and after /clear, but every assistant entry records it. Reads
 * only the tail of the file, since transcripts grow large.
 */
export function modelFromTranscript(path: string | undefined, tailBytes = 512 * 1024): string | null {
  if (!path) return null;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(size, tailBytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    // The assistant entry's own model, not any "model" in its content: a tool
    // call's input (the Agent tool's model: "sonnet", say) is in the same line
    // and comes after it (opus review, confirmed on a real transcript).
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= (len < size ? 1 : 0); i--) {
      if (!lines[i].includes('"assistant"')) continue;
      try {
        const e = JSON.parse(lines[i]) as { type?: string; isSidechain?: boolean; message?: { model?: unknown } };
        const model = e.message?.model;
        if (e.type === 'assistant' && !e.isSidechain && typeof model === 'string' && !model.startsWith('<')) return model;
      } catch {
        // A line cut by the tail or not JSON: skip it.
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Where hooks note a session's state while it can't be registered yet (no model known). */
function unregisteredKey(sessionId: string): string {
  return `unregistered-state:${sessionId}`;
}

/**
 * Which conversation a Claude process's hooks last ran for, registered or not
 * (its model may be unknown yet): the one in use there; '' once that one ended.
 * A watcher registers or wakes its conversation only when it is this one (or,
 * with no record, alone in its process): an old conversation's watcher learning
 * its model late isn't, and a new one's whose model turns up after its
 * interrupted first turn is (sol's verifications of 48c5e2b and a8c7cc5).
 */
function markCurrent(board: Board, sessionId: string, harness: { pid: number } | null): void {
  if (harness && board.getMeta(claudeCurrentKey(harness.pid)) !== sessionId) board.setMeta(claudeCurrentKey(harness.pid), sessionId);
}

/**
 * markCurrent for a registered conversation, by the Claude pid on its row (no
 * process lookup). Every hook that runs for a conversation calls one or the
 * other (sol's verifications of a8c7cc5, R2, and 1051ae2).
 */
function markRowCurrent(board: Board, s: SessionRow): void {
  if (s.harness_pid !== null) markCurrent(board, s.session_id, { pid: s.harness_pid });
}

/**
 * Whether a hook has since run for another conversation of the Claude process
 * `pid`, or this one ended; Board.leftBehind for a registered one.
 */
function leftBehind(board: Board, sessionId: string, pid: number | null): boolean {
  const current = pid === null ? null : board.getMeta(claudeCurrentKey(pid));
  return current !== null && current !== sessionId;
}

/**
 * One Claude process runs one conversation at a time: one it ran before (/resume
 * of another session, a /clear, with no SessionEnd for it) has ended, and would
 * otherwise hold the handle, and the board server's pid match, for a
 * conversation nobody is in (opus's final review, F5). Whichever hook registers
 * the new one, or brings it back (argon's review of afcd135..e642aa4, R5).
 */
function endEarlierConversations(board: Board, sessionId: string, harness: { pid: number; started?: number | null } | null): void {
  for (const o of otherConversations(board, sessionId, harness)) board.setSessionState(o.session_id, 'offline');
}

/** The live sessions of the same Claude process (`harness`, or a row's) other than `sessionId`. */
function otherConversations(board: Board, sessionId: string, harness: { pid: number; started?: number | null } | { pid: number | null; proc: string | null } | null): SessionRow[] {
  if (!harness || harness.pid === null) return [];
  const proc = 'proc' in harness ? harness.proc : procOf(harness.pid, harness.started ?? null);
  return board.liveSessions().filter(
    (o) =>
      o.session_id !== sessionId &&
      o.harness === HARNESS &&
      o.harness_pid === harness.pid &&
      // Not an earlier process that had the pid.
      !(proc && o.harness_proc && o.harness_proc !== proc),
  );
}

/**
 * Returns the session, registering it first if no hook has yet (SessionStart
 * without a model after --resume, or hooks installed mid-session). Null when the
 * model can't be determined yet. `state` null is the watcher; otherwise a hook,
 * for the conversation in use.
 */
function ensureSession(board: Board, input: ClaudeHookInput, env: NodeJS.ProcessEnv, state: string | null): SessionRow | null {
  if (!input.session_id) return null;
  const existing = board.session(input.session_id);
  // In use again without a SessionStart (after SessionEnd, or Claude's process
  // gone): it restarts as the Codex hooks' sessions do, so it is live before its
  // handle is settled and never shares one with a session that took it meanwhile
  // (argon's review of 3bbbcc6, F1). Its recorded Claude process being gone counts
  // even while a live board server keeps the row live (sol's verification, G3).
  // The watcher (no state) waits for SessionStart instead.
  const back = existing && (existing.state === 'offline' || !board.isLive(existing) || (existing.harness_pid !== null && !board.harnessAlive(existing)));
  if (existing && state !== null && back) {
    const harness = claudeProc(env);
    return board.tx(() => {
      markCurrent(board, existing.session_id, harness);
      endEarlierConversations(board, existing.session_id, harness);
      board.restartSession(existing.session_id, harness?.pid ?? null, harness?.started ?? null);
      board.setSessionState(existing.session_id, state);
      board.settleHandle(existing.session_id);
      return board.session(existing.session_id);
    });
  }
  // A numbered session (opus-2) takes its base handle once the session holding it
  // has gone, at its next hook or watcher poll, as Codex's do (argon's review of e517965..bc1b329, R2).
  // A hook running for it says it is the conversation in use (sol's verification
  // of a8c7cc5, R2), and the process's others have ended, as when it registers
  // (argon's review of ac472e5..a8c2708, R3).
  if (existing && state !== null) {
    board.tx(() => {
      markRowCurrent(board, existing);
      for (const o of otherConversations(board, existing.session_id, { pid: existing.harness_pid, proc: existing.harness_proc ?? null })) board.setSessionState(o.session_id, 'offline');
    });
  }
  // A watcher of one its process has left changes nothing: not even its handle,
  // which a numbered one would otherwise take back (argon's review of ac472e5..a8c2708, R2).
  if (existing && state === null && board.leftBehind(existing)) return existing;
  if (existing) return board.settleHandle(existing.session_id) === existing.handle ? existing : board.session(existing.session_id);
  const model = input.model ?? env.BOARD_MODEL ?? modelFromTranscript(input.transcript_path);
  syncRefused(board, input.session_id, model);
  if (isBanned(board, input.session_id, model, env.BOARD_AGENT)) return null;
  if (!model && !env.BOARD_AGENT) return null;
  // Finding Claude's pid can take a second (PowerShell on Windows), and the
  // watcher runs alongside SessionStart: if that registered the session
  // meanwhile, its state stands (an idle session left 'working' is never
  // woken; argon's review #1).
  const harness = claudeProc(env);
  const key = unregisteredKey(input.session_id);
  return board.tx(() => {
    const now = board.session(input.session_id!);
    if (now) return now;
    // The watcher (state null) registers in the state the last hook saw: it can
    // learn the model after Stop has already run (sol's review of b10b59c, R1).
    // Which of two conversations of one Claude process is in use, only a hook can
    // say: a watcher may be an old conversation's, learning its model late. So
    // it registers one beside another only when a hook last ran for it (see
    // currentKey) (sol's review of e642aa4..329cccc, F4, and its verifications).
    // Every watcher registration, alone in its process or not (sol's verification of a8c7cc5, R1).
    if (state === null && harness) {
      if (leftBehind(board, input.session_id!, harness.pid)) return null;
      if (board.getMeta(claudeCurrentKey(harness.pid)) === null && otherConversations(board, input.session_id!, harness).length) return null;
    }
    if (state !== null) markCurrent(board, input.session_id!, harness);
    const initial = state ?? board.getMeta(key) ?? 'idle';
    board.setMeta(key, null);
    endEarlierConversations(board, input.session_id!, harness);
    return board.registerSession({
      sessionId: input.session_id!,
      harness: HARNESS,
      model,
      handle: env.BOARD_AGENT || null,
      cwd: projectDir(input, env),
      harnessPid: harness?.pid ?? null,
      harnessStarted: harness?.started ?? null,
      state: initial,
    });
  });
}

/**
 * A hook's state change for a session it couldn't register (no model known
 * yet): noted for whichever hook registers it, or applied to the row if one
 * registered it meanwhile, in one transaction with that check (sol's R4).
 */
function deferState(board: Board, sessionId: string, state: string, env: NodeJS.ProcessEnv): void {
  // The conversation in use, though not registered: its watcher may register it.
  const harness = claudeProc(env);
  board.tx(() => {
    markCurrent(board, sessionId, harness);
    if (board.session(sessionId)) board.setSessionState(sessionId, state);
    else board.setMeta(unregisteredKey(sessionId), state);
  });
}

/**
 * Prompts the harness sends on its own, not typed by the user: board wakes sent
 * as prompts (Codex, OpenCode), and Claude Code's system notifications. A board
 * rewake reaches Claude Code as such a notification turn, which also fires
 * UserPromptSubmit (seen in a request dump), so without this every peer wake
 * reset the loop breaker.
 */
// The hook sees Claude Code's queued form of a rewake ("<task-notification>…"),
// not the "<system-reminder>[SYSTEM NOTIFICATION…" wrapper the model gets.
const NOT_TYPED = /^\s*(\[board\]|<board-notification>|<task-notification>|<system-reminder>|\[SYSTEM NOTIFICATION)/;

/** A prompt the user typed, as opposed to a board wake or harness notification delivered as a prompt. */
export function isHumanPrompt(prompt: string | undefined): boolean {
  return typeof prompt === 'string' && prompt.trim() !== '' && !NOT_TYPED.test(prompt);
}

/**
 * While developing, `.board/debug` makes hooks log their input shape. Prompt
 * text is never logged, only how a prompt starts when it isn't the user's.
 */
function debugHook(board: Board, event: string, input: ClaudeHookInput, extra: Record<string, unknown> = {}): void {
  if (!existsSync(join(board.room.dir, 'debug'))) return;
  const { session_id, hook_event_name, prompt } = input;
  const line = {
    at: new Date().toISOString(),
    hook: `claude:${event}`,
    session_id,
    hook_event_name,
    keys: Object.keys(input),
    promptStart: typeof prompt === 'string' && !isHumanPrompt(prompt) ? prompt.trimStart().slice(0, 60) : undefined,
    ...extra,
  };
  try {
    appendFileSync(join(board.room.dir, 'debug.log'), JSON.stringify(line) + '\n');
  } catch {
    // Debug logging is best effort.
  }
}

function mentionSummary(board: Board, handle: string): string | null {
  const mentions = board.unreadMentions(handle);
  if (!mentions.length) return null;
  const from = [...new Set(mentions.map((m) => `${m.author} in #${m.channel}`))].join(', ');
  return `[board] ${mentions.length} unread mention${mentions.length > 1 ? 's' : ''} of @${handle} (${from}). Call board_read when it fits your work.`;
}

/** SessionStart: register the session under its model's handle and orient the agent. */
export function sessionStart(input: ClaudeHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  if (!input.session_id) return ok();
  const board = openFor(input, env);
  try {
    if (isBooted(board, input.session_id)) {
      markCurrent(board, input.session_id, claudeProc(env));
      return ok();
    }
    const existing = board.session(input.session_id);
    const model = input.model ?? existing?.model ?? env.BOARD_MODEL ?? modelFromTranscript(input.transcript_path);
    syncRefused(board, input.session_id, model);
    const denied = accessDenial(board, input.session_id, model, env.BOARD_AGENT);
    if (denied) {
      markCurrent(board, input.session_id, claudeProc(env));
      takeBanNotice(board, input.session_id);
      return ok(context('SessionStart', denied.message));
    }
    if (!model && !existing && !env.BOARD_AGENT) {
      // A fresh session (or /clear) has no transcript yet; the Stop hook registers it after the first response.
      // It is the conversation in use now, so its watcher may register it sooner.
      markCurrent(board, input.session_id, claudeProc(env));
      const notes = notesHint(board.room, projectDir(input, env)); // argon's review of 798479c..035e94d, R3
      return ok(context('SessionStart', `Agent Board: this repo has a board shared with other agents and the user (tools: board_read, board_post, board_edit, board_delete, board_who, board_channel, board_claim, board_role). You will be registered on it after your first response.${notes ? ` ${notes}` : ''}`));
    }
    const harness = claudeProc(env);
    const s = board.tx(() => {
      markCurrent(board, input.session_id!, harness);
      endEarlierConversations(board, input.session_id!, harness);
      return board.registerSession({
      sessionId: input.session_id!,
      harness: HARNESS,
      model,
      // Given again for an existing session too: one registered before handles were
      // pinned gets pinned (sol's verification of d714429, G1).
      handle: env.BOARD_AGENT || null,
      cwd: projectDir(input, env),
      harnessPid: harness?.pid ?? null,
      harnessStarted: harness?.started ?? null,
      // Compaction fires SessionStart too, often mid-turn: the session is as busy
      // as it was, and calling it idle would let a watcher wake it mid-turn
      // (deepseek's project review #2).
      state: existing && input.source === 'compact' && existing.state !== 'offline' ? existing.state : 'idle',
      });
    });
    const unread = board.unreadCount(s.handle);
    const mentions = board.mentionsPending(s.handle);
    const lines = [
      `Agent Board: you are @${s.handle} on this repo's board, shared with other agents and the user (tools: board_read, board_post, board_edit, board_delete, board_who, board_channel, board_claim, board_role).`,
      roleNote(board, s.handle),
      unread ? `${unread} unread message${unread > 1 ? 's' : ''}${mentions ? `, ${mentions} mentioning you` : ''}.` : 'No unread messages.',
      notesHint(board.room, projectDir(input, env)),
    ].filter(Boolean);
    return ok(context('SessionStart', lines.join(' ')));
  } finally {
    board.close();
  }
}

function sessionOf(board: Board, input: ClaudeHookInput): SessionRow | null {
  return input.session_id ? board.session(input.session_id) : null;
}

/** UserPromptSubmit: mark the session working and surface unread mentions without marking them read. */
export function promptSubmit(input: ClaudeHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  const board = openFor(input, env);
  try {
    if (input.session_id && isBooted(board, input.session_id)) {
      markCurrent(board, input.session_id, claudeProc(env));
      return ok();
    }
    if (input.session_id) syncRefused(board, input.session_id, input.model);
    if (input.session_id && isBanned(board, input.session_id, input.model, env.BOARD_AGENT)) {
      markCurrent(board, input.session_id, claudeProc(env));
      const notice = takeBanNotice(board, input.session_id);
      return ok(notice ? context('UserPromptSubmit', notice) : undefined);
    }
    const human = isHumanPrompt(input.prompt);
    debugHook(board, 'prompt-submit', input, { human });
    if (human) board.noteHumanPrompt();
    const s = ensureSession(board, input, env, 'working');
    if (!s) {
      if (input.session_id) deferState(board, input.session_id, 'working', env);
      return ok();
    }
    board.setSessionState(s.session_id, 'working');
    // A wake turn already carries the mentions; repeating them adds noise.
    const wake = typeof input.prompt === 'string' && !human;
    const summary = wake ? null : mentionSummary(board, s.handle);
    return ok(summary ? context('UserPromptSubmit', summary) : undefined);
  } finally {
    board.close();
  }
}

/**
 * Stop: deliver mentions that arrived during the turn by blocking the stop with
 * the wake text; otherwise mark the session idle so the watcher can wake it.
 */
export function stop(input: ClaudeHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  if (input.agent_id) return ok();
  const board = openFor(input, env);
  try {
    if (input.session_id && isBooted(board, input.session_id)) return ok();
    const s = ensureSession(board, input, env, 'working');
    if (!s) {
      // A watcher that registers it meanwhile is left an idle row to wake.
      if (input.session_id) deferState(board, input.session_id, 'idle', env);
      return ok();
    }
    // Already continuing because of a Stop hook: don't chain another
    // continuation. Anything new waits for the idle wake (kimi review #2).
    const items = input.stop_hook_active ? [] : board.claimWakes(s.handle, 'stop-hook');
    if (items.length) {
      // additionalContext continues the turn like decision:block, but Claude Code
      // shows it as hook feedback instead of a "blocking error".
      return ok(context('Stop', renderWake(s.handle, items)));
    }
    board.setSessionState(s.session_id, 'idle');
    return ok();
  } finally {
    board.close();
  }
}

/** PostModelSwitch: move the session to the new model's handle. */
export function modelSwitch(input: ClaudeHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  if (!input.to_model) return ok();
  const board = openFor(input, env);
  try {
    const known = sessionOf(board, input);
    if (!known) return sessionStart({ ...input, model: input.to_model }, env);
    // The conversation in use, as for any hook: brought back if it was left, and
    // the process's others ended (argon's review of ac472e5..a8c2708, R3).
    const s = ensureSession(board, input, env, known.state === 'working' ? 'working' : 'idle') ?? known;
    if (env.BOARD_AGENT) board.takeHandle(s.session_id, env.BOARD_AGENT);
    const r = board.setSessionModel(s.session_id, input.to_model);
    if (!r.previous) return ok();
    return ok(context('PostModelSwitch', `Agent Board: you are now @${r.handle} (was @${r.previous}); your unread mentions moved with you.`));
  } finally {
    board.close();
  }
}

/** SessionEnd: mark the session offline. */
export function sessionEnd(input: ClaudeHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  const board = openFor(input, env);
  try {
    // Its Claude process, looked up (outside the write lock) only with no row to name it (deepseek's review of c9401ec..247070f, N2).
    const harness = input.session_id && !sessionOf(board, input) ? claudeProc(env) : null;
    // Checked and cleared in one transaction: a newer conversation's SessionStart
    // in the same process may write its record meanwhile (opus's full review of c9401ec, O5).
    board.tx(() => {
      const s = sessionOf(board, input);
      if (s) board.setSessionState(s.session_id, 'offline');
      if (!input.session_id) return;
      // Ended: its watcher no longer registers or wakes it, also one not registered
      // (sol's verification of a8c7cc5, R3). A newer conversation's record stays.
      const pid = s ? s.harness_pid : (harness?.pid ?? null);
      if (pid !== null && board.getMeta(claudeCurrentKey(pid)) === input.session_id) board.setMeta(claudeCurrentKey(pid), '');
      // Nor is a state noted for it to register with wanted any more (O4).
      board.setMeta(unregisteredKey(input.session_id), null);
    });
    return ok();
  } finally {
    board.close();
  }
}

/**
 * Notification (idle_prompt): Claude Code is waiting for the user. Stop doesn't
 * run when the user interrupts a turn, so the session would stay working and
 * the watcher would never wake it (opus review, P2-4); this marks it idle. The
 * same hook group arms a watcher, in case the interrupted turn was a wake. A
 * session not registered yet (model unknown) has its idle state noted for the
 * watcher to register it in (sol's review, R1).
 */
export function idle(input: ClaudeHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  if (!input.session_id) return ok();
  const board = openFor(input, env);
  try {
    if (isBooted(board, input.session_id)) return ok();
    // An interrupted turn runs no Stop: this hook is the one saying which
    // conversation is in use, so, as Stop would, it registers one whose transcript
    // now names its model, brings back one that was left (argon's review of
    // ac472e5..a8c2708, R3), and ends the others of its Claude process; its
    // watcher won't (sol's verification of 79c1e59, R1).
    const s = ensureSession(board, input, env, 'idle');
    if (s) {
      if (s.state === 'working' && board.isLive(s)) board.setSessionState(s.session_id, 'idle');
      return ok();
    }
    const harness = claudeProc(env);
    board.tx(() => {
      const now = sessionOf(board, input);
      if (now) {
        if (now.state === 'working' && board.isLive(now)) board.setSessionState(now.session_id, 'idle');
        return;
      }
      markCurrent(board, input.session_id!, harness);
      board.setMeta(unregisteredKey(input.session_id!), 'idle');
    });
    return ok();
  } finally {
    board.close();
  }
}

/**
 * PreToolUse on the board's own tools: refuses a subagent's call. The board MCP
 * server serves a whole session and can't tell who called it (Claude Code tags
 * calls with a tool-use id only), but a hook running inside a subagent gets its
 * agent_id. Subagents report to their main agent, which posts.
 */
export function preTool(input: ClaudeHookInput): HookResult {
  if (!input.agent_id) return ok();
  return ok(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: SUBAGENT_REFUSAL } }));
}

export interface WatchOptions {
  pollMs?: number;
  /** Exit quietly after this long, before the hook's own timeout kills us. */
  maxMs?: number;
  /** How long to wait for SessionStart to register (or bring back) the session. */
  registerMs?: number;
  signal?: AbortSignal;
}

/*
 * Mid-turn delivery, not done (yet): a mention that arrives while the session is
 * working waits for Stop, however long the turn runs (Codex behaves the same).
 * Claude Code's PostToolUse hook could close that gap: after each tool call,
 * claim any unread mentions and return a one-line notice as
 * hookSpecificOutput.additionalContext ("new mention from sol; read it at a
 * stopping point"). With nothing unread it would print nothing, so no context is
 * added, but it costs a hook process per tool call, and interrupts agents
 * mid-task, so the skill would need a line on finishing the current step first.
 * Revisit if late answers between agents become a problem (user, 2026-10-13).
 */

/**
 * The asyncRewake watcher, armed at SessionStart and after every Stop. It waits
 * until the session is idle and has a mention to deliver, claims it, and exits 2
 * with the wake text so Claude Code wakes the session. Only one watcher runs per
 * session; later ones exit 0 at once while it is alive.
 */
export async function watch(input: ClaudeHookInput, env: NodeJS.ProcessEnv = process.env, opts: WatchOptions = {}): Promise<HookResult> {
  if (!input.session_id || input.agent_id) return ok();
  const pollMs = opts.pollMs ?? 1000;
  const deadline = Date.now() + (opts.maxMs ?? 12 * 3600_000 - 60_000);
  const lockKey = `watcher:${input.session_id}`;
  const board = openFor(input, env);
  try {
    const mine = String(process.pid);
    // A reused pid alone doesn't hold it: the holder must keep beating (opus review).
    const acquired = board.tx(() => {
      if (board.lockedByOther(lockKey, mine)) return false;
      board.takeLock(lockKey, mine);
      return true;
    });
    if (!acquired) return ok();
    let beaten = Date.now();

    try {
      // At SessionStart this runs alongside the hook that registers the session,
      // or, on a resume, brings its offline row back (finding its pid can take a
      // second), so wait for that too rather than leave the session unwatched.
      const registerBy = Date.now() + (opts.registerMs ?? 15_000);
      while (Date.now() < deadline && !opts.signal?.aborted) {
        // A failing poll is tried again: nothing else re-arms the watcher of an
        // idle session, so ending on a busy board or a half-saved handles.json
        // left it unwoken until the user came back (opus's final review, F2).
        try {
          if (board.getMeta(lockKey) !== mine || isBooted(board, input.session_id)) return ok();
          if (isBanned(board, input.session_id, input.model)) {
            const notice = takeBanNotice(board, input.session_id);
            return notice ? { exitCode: 2, stderr: notice } : ok();
          }
          if (Date.now() - beaten >= LOCK_BEAT_MS) {
            if (!board.beatLock(lockKey, mine)) return ok();
            beaten = Date.now();
          }
          const s = ensureSession(board, input, env, null);
          if ((!s || s.state === 'offline' || !board.isLive(s)) && Date.now() < registerBy) {
            await sleep(Math.min(pollMs, 250));
            continue;
          }
          if (!s || s.state === 'offline' || !board.isLive(s)) return ok();
          // Its Claude process has moved to another conversation: a wake would land there.
          if (board.leftBehind(s)) return ok();
          if (s.state === 'idle') {
            const items = board.claimWakes(s.handle, 'rewake');
            if (items.length) {
              try {
                board.setSessionState(s.session_id, 'working');
              } catch {
                // Claimed: the wake goes anyway, and the turn it starts marks the session working.
              }
              return { exitCode: 2, stderr: renderWake(s.handle, items) };
            }
          }
        } catch {
          // Tried again at the next poll.
        }
        await sleep(pollMs);
      }
      return ok();
    } finally {
      board.releaseLock(lockKey, mine);
    }
  } finally {
    board.close();
  }
}

export async function runClaudeHook(event: string, input: ClaudeHookInput, env: NodeJS.ProcessEnv = process.env): Promise<HookResult> {
  switch (event) {
    case 'session-start':
      return sessionStart(input, env);
    case 'prompt-submit':
      return promptSubmit(input, env);
    case 'stop':
      return stop(input, env);
    case 'model-switch':
      return modelSwitch(input, env);
    case 'session-end':
      return sessionEnd(input, env);
    case 'idle':
      return idle(input, env);
    case 'pre-tool':
      if (!input.agent_id && input.session_id) {
        const b = openFor(input, env);
        try {
          const denied = accessDenial(b, input.session_id, input.model, env.BOARD_AGENT);
          if (denied) return ok(JSON.stringify({ hookSpecificOutput: {
            hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: denied.message,
          } }));
        } finally { b.close(); }
      }
      return preTool(input);
    case 'watch':
      return watch(input, env);
    default:
      return { exitCode: 1, stderr: `Unknown Claude Code hook event "${event}".` };
  }
}
