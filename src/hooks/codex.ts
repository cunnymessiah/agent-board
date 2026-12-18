import { appendFileSync, closeSync, existsSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { Board, type SessionRow, codexEndKey, findAncestor, notesHint, renderWakePrompt, resolveRoom, roleNote } from '../core/index.ts';
import { forgetWindow, windowClosed } from '../adapters/codex-window.ts';
import { type HookResult, isHumanPrompt } from './claude.ts';
import { accessDenial, BAN_WAKE_MARKER, BootedError, isBanned, isBooted, syncRefused, takeBanNotice } from '../core/moderation.ts';

/**
 * The JSON Codex sends hooks on stdin (the fields we use). Every event carries
 * `session_id`, `cwd` and `model`; the session id is the thread id the waker
 * targets on the app-server daemon.
 */
export interface CodexHookInput {
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  hook_event_name?: string;
  model?: string;
  source?: string;
  turn_id?: string;
  stop_hook_active?: boolean;
  prompt?: string;
  reason?: string;
}

const HARNESS = 'codex';
const CODEX_EXE = /^codex(\.exe)?$/i;

const ok = (stdout?: string): HookResult => ({ exitCode: 0, stdout });

function context(event: string, text: string): string {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } });
}

function openFor(input: CodexHookInput, env: NodeJS.ProcessEnv): Board {
  return Board.open(resolveRoom(input.cwd || process.cwd(), env, { create: 'never' }));
}

/** While developing, `.board/debug` makes hooks log their input shape (not prompt text). */
function debug(board: Board, event: string, input: CodexHookInput): void {
  if (!existsSync(join(board.room.dir, 'debug'))) return;
  const { session_id, cwd, model, source, turn_id, stop_hook_active, hook_event_name, reason } = input;
  const line = { at: new Date().toISOString(), hook: `codex:${event}`, pid: process.pid, ppid: process.ppid, keys: Object.keys(input), session_id, cwd, model, source, turn_id, stop_hook_active, hook_event_name, reason };
  try {
    appendFileSync(join(board.room.dir, 'debug.log'), JSON.stringify(line) + '\n');
  } catch {
    // Debug logging is best effort.
  }
}

/** The parent thread a rollout records in its first line (session_meta), if it is a subagent's. */
export function rolloutParent(path: string | undefined): string | null {
  if (!path) return null;
  let fd: number | undefined;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const meta = JSON.parse(buf.subarray(0, n).toString('utf8').split('\n')[0]) as { type?: string; payload?: { parent_thread_id?: unknown } };
    const parent = meta.type === 'session_meta' ? meta.payload?.parent_thread_id : null;
    return typeof parent === 'string' && parent ? parent : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Returns the session, registering it if needed, and follows model changes:
 * every Codex hook reports the current model, so a switch is noticed at the next hook.
 */
function ensureSession(board: Board, input: CodexHookInput, env: NodeJS.ProcessEnv, state: string): SessionRow | null {
  if (!input.session_id || isBooted(board, input.session_id)) return null;
  const reported = input.model ?? env.BOARD_MODEL;
  syncRefused(board, input.session_id, reported);
  if (isBanned(board, input.session_id, reported, env.BOARD_AGENT)) return null;
  const existing = board.session(input.session_id);
  if (existing) {
    // Coming back (a resume, a thread reopened after SessionEnd, or one whose MCP
    // server died without SessionEnd): record the Codex process it now runs
    // under and restart it, so the board MCP server waiting in standby can find
    // it (see Board.sessionJoinedFor). A session whose Codex process was never
    // found isn't looked up again on every hook (argon's review #9).
    const back = existing.state === 'offline' || !board.isLive(existing) || (existing.harness_pid !== null && !board.harnessAlive(existing));
    const codex = back ? findAncestor(CODEX_EXE) : null;
    return board.tx(() => {
      if (env.BOARD_AGENT) board.takeHandle(existing.session_id, env.BOARD_AGENT);
      if (input.model) board.setSessionModel(existing.session_id, input.model);
      if (back) board.restartSession(existing.session_id, codex?.pid ?? null, codex?.started ?? null);
      if (existing.state === 'offline') board.setSessionState(existing.session_id, state);
      // On astra-2 since a thread left loaded after /new held astra: once that one
      // is gone, this takes the handle and its mentions (opus review, P2-5).
      board.settleHandle(existing.session_id);
      return board.session(existing.session_id);
    });
  }
  const model = input.model ?? env.BOARD_MODEL ?? null;
  if (!model && !env.BOARD_AGENT) return null;
  // A subagent's thread reports to its parent and never joins (Codex 0.163 runs no
  // hooks for them, seen over 31 threads; this keeps it so if that changes).
  if (rolloutParent(input.transcript_path)) return null;
  // A new Codex session replaces older ones of the same model in this directory:
  // the daemon keeps threads loaded after their TUI exits, and SessionEnd may
  // not fire, so without this the board would keep waking an abandoned thread.
  const codex = findAncestor(CODEX_EXE);
  // One write transaction: handles.json is only changed under the board's write
  // lock, so two processes can't both add a model and lose one (kimi review #4).
  return board.tx(() => {
    const handle = env.BOARD_AGENT || board.handleMap.handleFor(model!);
    board.supersede(input.session_id!, HARNESS, handle, input.cwd ?? null);
    return board.registerSession({
      sessionId: input.session_id!,
      harness: HARNESS,
      model,
      handle: env.BOARD_AGENT || null,
      cwd: input.cwd ?? null,
      harnessPid: codex?.pid ?? null,
      harnessStarted: codex?.started ?? null,
      state,
    });
  });
}

function mentionSummary(board: Board, handle: string): string | null {
  const mentions = board.unreadMentions(handle);
  if (!mentions.length) return null;
  const from = [...new Set(mentions.map((m) => `${m.author} in #${m.channel}`))].join(', ');
  return `[board] ${mentions.length} unread mention${mentions.length > 1 ? 's' : ''} of @${handle} (${from}). Call board_read when it fits your work.`;
}

// Codex waits for a hook's whole process tree to exit, so a hook must never
// start the long-running waker: Codex would time the hook out and kill the
// waker with it. The Codex board MCP server supervises the waker instead.

export function sessionStart(input: CodexHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  const board = openFor(input, env);
  try {
    debug(board, 'session-start', input);
    const reported = input.model ?? env.BOARD_MODEL;
    syncRefused(board, input.session_id, reported);
    const denied = accessDenial(board, input.session_id, reported, env.BOARD_AGENT);
    if (denied instanceof BootedError) return ok();
    if (denied) {
      if (input.session_id) takeBanNotice(board, input.session_id);
      return ok(context('SessionStart', denied.message));
    }
    // Codex runs SessionStart at a window's first prompt: a closed window's thread was resumed in another.
    if (input.session_id && windowClosed(board, input.session_id)) forgetWindow(board, input.session_id);
    const s = ensureSession(board, input, env, 'idle');
    if (!s) return ok();
    board.setSessionState(s.session_id, 'idle');
    const unread = board.unreadCount(s.handle);
    const mentions = board.mentionsPending(s.handle);
    const notes = notesHint(board.room, input.cwd || process.cwd());
    const role = roleNote(board, s.handle);
    return ok(
      context(
        'SessionStart',
        `Agent Board: you are @${s.handle} on this repo's board, shared with other agents and the user (tools: board_read, board_post, board_edit, board_delete, board_who, board_channel, board_claim, board_role). ` +
          (role ? `${role} ` : '') +
          (unread ? `${unread} unread message${unread > 1 ? 's' : ''}${mentions ? `, ${mentions} mentioning you` : ''}.` : 'No unread messages.') +
          (notes ? ` ${notes}` : ''),
      ),
    );
  } finally {
    board.close();
  }
}

export function promptSubmit(input: CodexHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  const board = openFor(input, env);
  try {
    debug(board, 'prompt-submit', input);
    const reported = input.model ?? env.BOARD_MODEL;
    syncRefused(board, input.session_id, reported);
    const denied = input.session_id && accessDenial(board, input.session_id, reported, env.BOARD_AGENT);
    if (denied instanceof BootedError) return ok();
    if (input.session_id && denied) {
      const notice = board.takeWakeContext(input.session_id) === BAN_WAKE_MARKER ? denied.message : takeBanNotice(board, input.session_id);
      return ok(notice ? context('UserPromptSubmit', notice) : undefined);
    }
    const human = isHumanPrompt(input.prompt);
    if (human) board.noteHumanPrompt();
    if (input.session_id && windowClosed(board, input.session_id)) {
      // Not the user, in a thread whose window closed: it stays off the board (argon's review, R1).
      if (!human) return ok();
      // The user typing there: it was resumed in a window that can't be told, so it is back.
      forgetWindow(board, input.session_id);
    }
    const s = ensureSession(board, input, env, 'working');
    if (!s) return ok();
    board.setSessionState(s.session_id, 'working');
    // A waker turn carries only a marker: its wake text is added here, as
    // context (developer role in Codex) rather than as a user message.
    const wake = human ? null : board.takeWakeContext(s.session_id);
    const text = wake ?? mentionSummary(board, s.handle);
    return ok(text ? context('UserPromptSubmit', text) : undefined);
  } finally {
    board.close();
  }
}

/**
 * Stop: deliver mentions that arrived during the turn. Codex turns the block
 * `reason` into a continuation prompt. Otherwise mark the session idle so the
 * waker can reach it.
 */
export function stop(input: CodexHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  const board = openFor(input, env);
  try {
    debug(board, 'stop', input);
    // A turn ending after its window closed: nobody to deliver to (argon's review, R1).
    if (input.session_id && windowClosed(board, input.session_id)) return ok();
    const s = ensureSession(board, input, env, 'working');
    if (!s) return ok();
    // Already continuing because of a Stop hook: don't chain another
    // continuation. Anything new goes to the waker's idle wake (kimi review #2).
    const items = input.stop_hook_active ? [] : board.claimWakes(s.handle, 'stop-hook');
    if (items.length) return ok(JSON.stringify({ decision: 'block', reason: renderWakePrompt(s.handle, items) }));
    board.setSessionState(s.session_id, 'idle');
    return ok();
  } finally {
    board.close();
  }
}

export function sessionEnd(input: CodexHookInput, env: NodeJS.ProcessEnv = process.env): HookResult {
  const board = openFor(input, env);
  try {
    debug(board, 'session-end', input);
    if (input.session_id && board.session(input.session_id)) {
      board.setSessionState(input.session_id, 'offline');
      // Why it ended, for discovery: a window closing (then restarted onto the same
      // thread) can mean a resume; /new or /clear ("clear") can't (see the Codex board server).
      board.setMeta(codexEndKey(input.session_id), input.reason ?? null);
    }
    return ok();
  } finally {
    board.close();
  }
}

export async function runCodexHook(event: string, input: CodexHookInput, env: NodeJS.ProcessEnv = process.env): Promise<HookResult> {
  switch (event) {
    case 'session-start':
      return sessionStart(input, env);
    case 'prompt-submit':
      return promptSubmit(input, env);
    case 'stop':
      return stop(input, env);
    case 'session-end':
      return sessionEnd(input, env);
    default:
      return { exitCode: 1, stderr: `Unknown Codex hook event "${event}".` };
  }
}
