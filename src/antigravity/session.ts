import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  AGY_STALE_MS, Board, BoardError, NoRoomError, agyLock, type ProcInfo,
  checkModelId, findAncestor, normalizeModel, renderWake, resolveRoom, samePath,
} from '../core/index.ts';
import { isHumanPrompt } from '../hooks/claude.ts';
import { checkAccess, isBanned, isBooted, syncRefused, takeBanNotice } from '../core/moderation.ts';

export const APP_LOCK = 'agy-sidecar';
export const sessionId = (conversation: string) => `agy:${conversation}`;
export const appKey = (id: string) => `agy-app:${id}`;
const hintKey = (id: string) => `agy-hint:${id}`;
const presenceKey = (id: string) => `agy-presence:${id}`;
const startingKey = (id: string) => `agy-starting:${id}`;

/** agy 1.5.29 can omit workspace MCP tools from the first turn. Until
 * Stop or an actual MCP call, leave mentions queued for a fresh wake. */
export function starting(b: Board, id: string) {
  const since = b.getMeta(startingKey(id));
  return since !== null && b.now() - Number(since) < 30_000;
}

export function validConversation(id: unknown): id is string {
  return typeof id === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(id);
}

/** On Windows agy 1.5.29 locks a byte of an empty file while the chat is
 * open. Only trust a successful read after observing the lock on that chat.
 * Missing, unsupported or unreadable files give no signal. */
export function cliPresence(id: string): boolean | null {
  if (process.platform !== 'win32' || !validConversation(id)) return null;
  const path = join(homedir(), '.gemini', 'antigravity-cli', 'presence', id + '.lock');
  try {
    const fd = openSync(path, 'r');
    try {
      readSync(fd, Buffer.alloc(1), 0, 1, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EBUSY' ? true : null;
    } finally { closeSync(fd); }
  } catch { return null; }
}

/** A single MCP connection can serve multiple conversations, even concurrent ones. */
export function agyCaller(meta?: Record<string, unknown>) {
  const id = meta?.['antigravity.google/conversation_id'];
  const root = meta?.['antigravity.google/root_conversation_id'];
  if (id === undefined && root === undefined) return null; // older clients
  if (!validConversation(id) || (root && root !== id)) return { subagent: true } as const;
  return { subagent: false, id: sessionId(id) } as const;
}

/** Always resolve the calling conversation anew, including on board_join. */
export function agyIdentity(b: Board, id: string, env: NodeJS.ProcessEnv, cwd: string, joinModel?: string): string {
  return b.tx(() => {
    checkAccess(b, id);
    const s = b.session(id);
    if (s && s.harness !== 'antigravity') throw new BoardError('Conflicting Antigravity conversation id.');
    if (!s) {
      const model = env.BOARD_MODEL || (joinModel && checkModelId(joinModel));
      if (!model && !env.BOARD_AGENT) throw new BoardError('Identity unknown: call board_join with your model id, then retry.');
      return b.registerSession({ sessionId: id, harness: 'antigravity', model, handle: env.BOARD_AGENT, cwd, mcpPid: process.pid, state: 'idle' }).handle;
    }
    b.setMeta(startingKey(id), null);
    if (s.mcp_pid !== process.pid) b.linkMcp(id, process.pid);
    if (s.state === 'offline' || !b.isLive(s)) {
      b.setSessionState(id, 'idle');
      b.settleHandle(id);
    } else b.setSessionState(id, s.state);
    if (env.BOARD_AGENT) b.takeHandle(id, env.BOARD_AGENT);
    return b.session(id)!.handle;
  });
}

function hostProcess() {
  return findAncestor(/^(agy|language_server(?:_[\w-]+)?)(\.exe)?$/i);
}

/** The MCP server's explicit handle should also win before the first tool call. */
function override(cwd: string): string | undefined {
  try {
    const config = JSON.parse(readFileSync(join(cwd, '.agents', 'mcp_config.json'), 'utf8'));
    const handle = config.mcpServers?.board?.env?.BOARD_AGENT;
    if (typeof handle === 'string' && handle) return handle;
  } catch { /* No project override. */ }
  return process.env.BOARD_AGENT;
}

type HookInput = Record<string, unknown>;

function desktop(input: HookInput) {
  const path = input.artifactDirectoryPath || input.transcriptPath;
  return typeof path === 'string' && /[\\/]antigravity[\\/]brain[\\/]/i.test(path);
}

export function agyModel(name: string) {
  const label = name.trim().replace(/\s+\((?:none|low|medium|high|xhigh|max)\)$/i, '');
  return normalizeModel(checkModelId(label.replace(/\s+/g, '-')));
}

/** PreInvocation runs on both new and resumed chats. SessionStart misses resumes.
 * Stop has no power to wake an idle conversation, it only updates presence. */
export function agyHook(b: Board, input: HookInput, launcher: string, detect: () => ProcInfo | null = hostProcess) {
  const { conversationId, rootConversationId, cwd, modelName, hookEventName } = input;
  if (!validConversation(conversationId) || (rootConversationId && rootConversationId !== conversationId)) return {};
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return {};
  const id = sessionId(conversationId);
  if (isBooted(b, id)) return {};
  const previous = b.session(id);
  if (previous && previous.harness !== 'antigravity') return {};
  if (hookEventName === 'Stop') {
    if (previous?.state === 'working') b.tx(() => {
      b.setMeta(startingKey(id), null);
      if (input.fullyIdle !== false) b.setSessionState(id, 'idle');
    });
    return {};
  }
  if (hookEventName !== 'PreInvocation' || typeof modelName !== 'string' || !modelName.trim()) return {};
  const model = agyModel(modelName);
  if (!model) return {};
  syncRefused(b, id, model);
  if (isBanned(b, id, model)) {
    const notice = takeBanNotice(b, id);
    return notice ? { injectSteps: [{ systemMessage: { systemMessage: notice } }] } : {};
  }
  const first = !input.invocationNum;
  const fresh = !previous || !b.isLive(previous);
  // Process discovery on Windows can take a second. Never hold SQLite while doing it.
  const host = fresh ? detect() : null;
  const handle = fresh ? override(cwd) : undefined;
  const app = desktop(input);
  const present = !app && fresh && cliPresence(conversationId);
  return b.tx(() => {
    let row = b.session(id);
    if (fresh) {
      // /new and /resume keep the same interactive CLI process. Other CLI
      // windows have their own process. The app can run many chats in one.
      if (present) b.setMeta(presenceKey(id), '1');
      if (!app && (present || host)) {
        for (const peer of b.liveSessions()) {
          if (peer.harness !== 'antigravity' || peer.session_id === id || peer.state !== 'idle' || b.getMeta(appKey(peer.session_id))) continue;
          const switched = host && /^agy(\.exe)?$/i.test(host.name) && peer.harness_pid === host.pid;
          const open = present && b.getMeta(presenceKey(peer.session_id)) ? cliPresence(peer.session_id.slice(4)) : null;
          if (open === false || (open === null && switched)) b.setSessionState(peer.session_id, 'offline');
        }
      }
      if (row && !b.isLive(row)) b.restartSession(id, host?.pid ?? null, host?.started ?? null);
      if (!b.agyListening(id)) {
        const stale = b.getMeta(agyLock(id));
        if (stale) b.releaseLock(agyLock(id), stale);
        b.setMeta(startingKey(id), String(b.now()));
      }
    } else if (first && row?.state === 'idle') b.setMeta(startingKey(id), null);
    if (!row || fresh || !row.cwd || !samePath(cwd, row.cwd)) {
      row = b.registerSession({
        sessionId: id, harness: 'antigravity', model, cwd, handle, state: 'working',
        harnessPid: fresh ? host?.pid : row?.harness_pid, harnessStarted: host?.started,
      });
    } else {
      b.setSessionState(id, 'working');
      if (row.model !== model) {
        b.setSessionModel(id, model);
        row = b.session(id)!;
      }
    }
    if (app !== !!b.getMeta(appKey(id))) b.setMeta(appKey(id), app ? '1' : null);

    // lastUserInput repeats on every inference and even on agent notifications.
    // Neither a peer wake nor a continuation should refill the ping budget.
    const prompt = input.lastUserInput;
    if (first && typeof prompt === 'string' && isHumanPrompt(prompt)) {
      const key = `agy-prompt:${id}`;
      const digest = createHash('sha256').update(prompt).digest('hex');
      if (b.getMeta(key) !== digest) {
        b.setMeta(key, digest);
        b.noteHumanPrompt();
      }
    }

    const instructions: string[] = [];
    const listening = b.agyListening(id);
    if (fresh || previous?.handle !== row.handle) instructions.push(`Agent Board: you are @${row.handle} in this conversation.`);
    // A hook has no agentapi connection. The agent's own daemon command does.
    // Ask once, and never loop on an approval refusal.
    const connecting = app && b.lockedByOther(APP_LOCK, null, AGY_STALE_MS) && (fresh || starting(b, id));
    if (!listening && !process.env.BOARD_NO_WAKER && !connecting &&
        (fresh || !b.getMeta(hintKey(id)))) {
      instructions.push(`To receive Agent Board mentions while idle, start this conversation's listener once with run_command (IsDaemon: true, WaitMsBeforeAsync: 500), in the workspace: ${launcher} agy listen\nLeave it running. If denied, continue without it. Do not retry or change permissions.`);
      b.setMeta(hintKey(id), '1');
    }
    if (fresh && b.claimableCount(row.handle)) {
      instructions.push('Mentions are waiting. Read them with board_read as soon as the Board tools are available.');
    } else if (!listening && !starting(b, id) && b.claimableCount(row.handle)) {
      const items = b.claimWakes(row.handle, 'agy-hook');
      if (items.length) instructions.push(renderWake(row.handle, items));
    }
    if (!instructions.length) return {};
    return { injectSteps: [{ systemMessage: { systemMessage: instructions.join('\n') } }] };
  });
}

// On resume the process can load project A's hooks and MCP config while
// the conversation still reports project B's roots. Never redirect a call
// to A or open B on the strength of A's setup.
export function agyRoom(cwd: string, expected: string | undefined, env: NodeJS.ProcessEnv) {
  const room = resolveRoom(cwd, expected ? {} : env, { create: 'never' });
  // Gravity's file URIs can lowercase the drive letter. Without Git,
  // realpathSync preserves the caller's spelling. Try the filesystem's
  // spelling of this same directory before declaring a different board.
  if (expected && room.id !== expected && process.platform === 'win32' && !room.gitCommonDir) {
    const canonical = resolveRoom(realpathSync.native(room.root), {}, { create: 'never' });
    if (canonical.id === expected && samePath(canonical.dir, room.dir)) return canonical;
  }
  if (expected && room.id !== expected) throw new NoRoomError('Different Antigravity workspace.');
  return room;
}

export const AGY_WRONG_ROOM = 'This Antigravity conversation and the project Board setup point to different folders, or the board is missing. Open the intended project and start a fresh conversation with /new. Check /hooks and /mcp.';

export function runAgyHook(input: HookInput, launcher: string, expected?: string) {
  if (typeof input.cwd !== 'string' || !isAbsolute(input.cwd)) return {};
  let b: Board;
  try {
    b = Board.open(agyRoom(input.cwd, expected, process.env));
  } catch (e) {
    if (e instanceof NoRoomError) {
      if (expected && input.hookEventName === 'PreInvocation' && !input.invocationNum) {
        return { injectSteps: [{ systemMessage: { systemMessage: AGY_WRONG_ROOM } }] };
      }
      return {};
    }
    throw e;
  }
  try { return agyHook(b, input, launcher); } finally { b.close(); }
}
