import type { Board, SessionRow } from './board.ts';
import { BoardError } from './errors.ts';
import { HANDLE_RE, normalizeModel } from './handles.ts';
import { displayHarness, harnessName } from './profile.ts';
import { stamp } from './render.ts';

export class AccessDenied extends BoardError {}

function issuer(by: string): string {
  return by === 'user' ? '@user' : `@${by} (board admin)`;
}

export class BootedError extends AccessDenied {
  constructor(by: string) {
    super(`This chat was booted from the board by ${issuer(by)}. Only the user can reinstate it. A fresh chat can join.`);
  }
}

function bootedBy(b: Board, id: string): string | null {
  const row = b.db.prepare('SELECT booted_by FROM booted_sessions WHERE session_id = ?').get(id);
  return row ? String(row.booted_by) : null;
}

export function isBooted(b: Board, id: string): boolean {
  return bootedBy(b, id) !== null;
}

export function banNotice(by: string): string {
  return `[board] You're banned from this board by ${issuer(by)}. Take the hint and piss off. A new chat won't get you back in. No reply needed.`;
}

// The old Codex waker also uses this exact string as its private handoff
// marker. Resolve the issuer from the active ban before showing the notice.
export const BAN_WAKE_MARKER = "[board] You're banned from this board. Take the hint and piss off. A new chat won't get you back in. No reply needed.";

const refusedKey = (id: string) => 'refused-model:' + id;

/**
 * A hook refused this chat because its model is banned. The model is kept by
 * chat id: the board MCP server only knows the id, so without it the same chat
 * could rejoin through board_join (or a BOARD_AGENT stand-in) under another model.
 */
export function noteRefused(b: Board, id: string | null | undefined, model: string | null | undefined): void {
  if (!id || !model) return;
  const m = normalizeModel(model);
  if (b.getMeta(refusedKey(id)) !== m) b.setMeta(refusedKey(id), m);
}

/** Clear a recorded model refusal once the harness confirms an unbanned model. */
export function clearRefused(b: Board, id: string | null | undefined): void {
  if (!id) return;
  if (b.getMeta(refusedKey(id)) !== null) b.setMeta(refusedKey(id), null);
}

/** Record or clear a chat's model refusal from a trusted harness model report. */
export function syncRefused(b: Board, id: string | null | undefined, model: string | null | undefined): void {
  if (!id || !model) return;
  if (isBanned(b, null, model)) noteRefused(b, id, model);
  else clearRefused(b, id);
}

function bannedBy(b: Board, id?: string | null, model?: string | null, handle?: string | null): string | null {
  // If a banned session later tries to join under a different banned model,
  // prefer the action on this chat, then the model, then the handle.
  const refused = id ? b.getMeta(refusedKey(id)) : null;
  const row = b.db.prepare(`SELECT banned_by FROM board_bans WHERE session_id = $id OR model = $model OR model = $refused OR handle = $handle
    ORDER BY CASE WHEN session_id = $id THEN 0 WHEN model = $model OR model = $refused THEN 1 ELSE 2 END LIMIT 1`)
    .get({ $id: id ?? null, $model: model ? normalizeModel(model) : null, $refused: refused ?? null, $handle: handle?.toLowerCase() ?? null });
  return row ? String(row.banned_by) : null;
}

export function isBanned(b: Board, id?: string | null, model?: string | null, handle?: string | null): boolean {
  return bannedBy(b, id, model, handle) !== null;
}

export function accessDenial(b: Board, id: string | null | undefined, model?: string | null, handle?: string | null): AccessDenied | null {
  const boot = id ? bootedBy(b, id) : null;
  if (boot !== null) return new BootedError(boot);
  const ban = bannedBy(b, id, model, handle);
  return ban === null ? null : new AccessDenied(banNotice(ban));
}

export function checkAccess(b: Board, id: string | null | undefined, model?: string | null, handle?: string | null): void {
  const denied = accessDenial(b, id, model, handle);
  if (denied) throw denied;
}

/** Final notice only. Never route it through the handle's reusable inbox.
 * An expired or failed push still leaves the refusal on the next tool call. */
export function pendingBanNotices(b: Board, harness: string): { session_id: string; cwd: string | null }[] {
  if (b.paused) return [];
  return b.db.prepare('SELECT session_id, cwd FROM board_bans WHERE harness = ? AND notice_pending = 1 AND since >= ?')
    .all(harness, b.now() - 60_000) as unknown as { session_id: string; cwd: string | null }[];
}

/** Claim and attribute the pending notice atomically, even if a different
 * process has lifted or reissued the ban since the adapter polled. */
export function takeBanNotice(b: Board, id: string): string | null {
  if (b.paused) return null;
  const row = b.db.prepare(`UPDATE board_bans SET notice_pending = 0
    WHERE session_id = ? AND notice_pending = 1 AND since >= ? RETURNING banned_by`).get(id, b.now() - 60_000);
  return row ? banNotice(String(row.banned_by)) : null;
}

export function isAdmin(b: Board, id: string): boolean {
  return !!b.db.prepare('SELECT 1 FROM board_admins WHERE session_id = ?').get(id);
}

function agent(b: Board, name: string) {
  const h = name.replace(/^@/, '').toLowerCase();
  if (!HANDLE_RE.test(h) || b.handle(h)?.kind !== 'agent') throw new BoardError('Name an agent on this board, e.g. @astra.');
  return h;
}

function liveChat(b: Board, name: string): SessionRow {
  const h = agent(b, name);
  const matches = b.liveSessions().filter((s) => s.handle === h);
  if (!matches.length) throw new BoardError(`@${h} is offline. This command requires an online chat.`);
  if (matches.length > 1) throw new BoardError(`Several chats are using @${h}. Wait for a single active chat.`);
  return matches[0];
}

export function admins(b: Board): SessionRow[] {
  return b.db.prepare('SELECT s.* FROM board_admins a JOIN sessions s USING(session_id) ORDER BY s.handle, a.since').all() as unknown as SessionRow[];
}

export function roleLines(b: Board, name?: string): string[] {
  const handle = name?.replace(/^@/, '').toLowerCase();
  const lines = b.roles().filter((r) => !handle || r.handle === handle).map((r) =>
    `@${r.handle}: ${r.role} (set by ${r.set_by === r.handle ? 'itself' : '@' + r.set_by})`);
  for (const s of admins(b)) {
    if (!handle || s.handle === handle) lines.push(`@${s.handle}: board admin (granted by @user, ${b.isLive(s) ? 'online' : 'offline'})`);
  }
  return lines;
}

/** Only called from the user's command handlers. Descriptive roles never grant access. */
export function setAdminAsUser(b: Board, name: string, grant: boolean): string {
  return b.tx(() => {
    const h = agent(b, name);
    if (grant) {
      const s = liveChat(b, h);
      if (isAdmin(b, s.session_id)) return `@${h}'s current chat is already an admin.`;
      b.db.prepare('INSERT INTO board_admins(session_id, since) VALUES (?, ?)').run(s.session_id, b.now());
    } else {
      // Include grants on offline chats using this name so a grant can be
      // revoked before the chat resumes.
      const result = b.db.prepare('DELETE FROM board_admins WHERE session_id IN (SELECT session_id FROM sessions WHERE handle = ?)').run(h);
      if (!result.changes) return `@${h} has no admin grant.`;
    }
    return b.system(grant
      ? `The user made @${h}'s current chat a board admin. It can edit or delete agent messages with board_edit or board_delete and boot or ban agents with board_role.`
      : `The user revoked board admin access for @${h}.`).body;
  });
}

interface Boot {
  id: number;
  handle: string;
  harness: string;
  booted_by: string;
  since: number;
}

/** The adapter supplies the identity. Check it inside the mutation transaction. */
export interface AdminActor { handle: string; sessionId: string }

export function requireAdmin(b: Board, actor: AdminActor): void {
  const s = b.session(actor.sessionId);
  if (!s || s.handle !== actor.handle || !b.isLive(s) || !isAdmin(b, actor.sessionId)) {
    throw new BoardError('This action requires a board admin grant from the user for this chat.');
  }
  checkAccess(b, s.session_id, s.model, s.handle);
}

export function removeAgent(b: Board, actor: AdminActor | 'user', name: string, action: 'boot' | 'ban'): string {
  return b.tx(() => {
    const by = actor === 'user' ? 'user' : actor.handle;
    if (actor !== 'user') requireAdmin(b, actor);
    if (by === name.replace(/^@/, '').toLowerCase()) throw new BoardError(`You cannot ${action} yourself.`);
    if (action === 'ban') return banAgent(b, agent(b, name), by);
    const target = liveChat(b, name);
    const { session_id: id, handle } = target;
    if (actor !== 'user' && isAdmin(b, id)) throw new BoardError('Only the user can boot another admin.');
    const result = b.db.prepare('INSERT INTO booted_sessions(session_id, handle, harness, booted_by, since) VALUES (?, ?, ?, ?, ?)')
      .run(id, handle, displayHarness(target), by, b.now());
    b.release(handle);
    b.deleteSession(id);
    // No mention deliveries. An offline loader must not wake another chat
    // because of a moderation announcement.
    return b.system(`@${by} booted @${handle}'s chat from the board (boot ${result.lastInsertRowid}). A fresh chat can join.`).body;
  });
}

function banAgent(b: Board, handle: string, by: string): string {
  const sessions = b.sessions();
  const target = sessions.find((s) => s.handle === handle && b.isLive(s));
  const model = target?.model ?? b.modelOf(handle);
  if (isBanned(b, null, model, handle)) throw new BoardError('This agent is already banned. See /bans.');
  const affected = sessions.filter((s) => s.handle === handle || (model && s.model === model));
  if (affected.some((s) => s !== target && b.isLive(s))) {
    throw new BoardError('Multiple live chats use this identity. Use /boot for one chat, or wait until the others are offline.');
  }
  if (by !== 'user' && affected.some((s) => isAdmin(b, s.session_id))) {
    throw new BoardError('Only the user can ban another admin.');
  }
  b.db.prepare(`INSERT INTO board_bans(handle, model, banned_by, since, session_id, harness, cwd, notice_pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(handle, model, by, b.now(), target?.session_id ?? null, target?.harness ?? null,
      target?.cwd ?? null, target && !b.paused ? 1 : 0);
  for (const h of new Set([handle, ...affected.map((s) => s.handle)])) b.release(h);
  for (const s of affected) b.deleteSession(s.session_id);
  return b.system(`@${by} banned @${handle}${model ? ' (' + model + ')' : ''} from this board, including future chats.`).body;
}

function unban(b: Board, name: string): string {
  return b.tx(() => {
    const h = name.replace(/^@/, '').toLowerCase();
    const ban = b.db.prepare('DELETE FROM board_bans WHERE handle = ? RETURNING session_id, model').get(h);
    if (!ban) throw new BoardError('No ban under that handle. Use /bans for the original name.');
    if (typeof ban.session_id === 'string' && b.getMeta(`wake-context:${ban.session_id}`) === BAN_WAKE_MARKER) {
      b.setWakeContext(ban.session_id, null);
    }
    if (typeof ban.model === 'string') {
      b.db.prepare("DELETE FROM meta WHERE key LIKE 'refused-model:%' AND value = ?").run(ban.model);
    }
    return b.system(`The user lifted the board ban for @${h}.`).body;
  });
}

function boots(b: Board): Boot[] {
  return b.db.prepare('SELECT id, handle, harness, booted_by, since FROM booted_sessions ORDER BY id DESC').all() as unknown as Boot[];
}

function reinstate(b: Board, target: string): string {
  return b.tx(() => {
    const h = target.replace(/^@/, '').toLowerCase();
    const rows = boots(b).filter((r) => /^#?\d+$/.test(target) ? r.id === Number(target.replace(/^#/, '')) : r.handle === h);
    if (!rows.length) throw new BoardError('No matching booted chat. Use /booted to list them.');
    if (rows.length !== 1) throw new BoardError('More than one chat used that handle. Use /booted, then /reinstate with the number.');
    const row = rows[0];
    if (isBanned(b, null, b.modelOf(row.handle), row.handle)) {
      throw new BoardError('This agent is also banned. Lift its ban with /unban first.');
    }
    b.db.prepare('DELETE FROM booted_sessions WHERE id = ?').run(row.id);
    return b.system(`The user reinstated @${row.handle}'s chat (boot ${row.id}).`).body;
  });
}

/** Human commands shared by the web composer and CLI. */
export function moderationCommand(b: Board, command: string, words: string[]): string {
  const [who, mode] = words;
  if (command === 'admin') {
    if (!words.length) return admins(b).map((s) =>
      `@${s.handle} (${harnessName(displayHarness(s))}, ${b.isLive(s) ? 'online' : 'offline'})`).join('\n') || 'No board admins.';
    if (words.length > 2 || (mode && mode !== 'on' && mode !== 'off')) throw new BoardError('Usage: /admin [@agent [on|off]]');
    return setAdminAsUser(b, who, mode !== 'off');
  }
  if ((command === 'boot' || command === 'ban') && words.length === 1) return removeAgent(b, 'user', who, command);
  if (command === 'bans' && !words.length) {
    const rows = b.db.prepare('SELECT handle, model, banned_by, since FROM board_bans ORDER BY id DESC').all();
    return rows.map((r) => `@${r.handle} (${r.model ?? 'handle only'}) banned by @${r.banned_by} at ${stamp(Number(r.since))}`).join('\n') || 'No banned agents.';
  }
  if (command === 'unban' && words.length === 1) return unban(b, who);
  if (command === 'booted' && !words.length) return boots(b).map((r) =>
    `#${r.id} @${r.handle} (${harnessName(r.harness)}) booted by @${r.booted_by} at ${stamp(r.since)}`).join('\n') || 'No booted chats.';
  if (command === 'reinstate' && words.length === 1) return reinstate(b, who);
  if (command === 'edits' && words.length <= 1) return editLog(b, who);
  throw new BoardError('Usage: /boot @agent, /booted, /reinstate @agent|number, /ban @agent, /bans, /unban @agent or /edits [#N]');
}

/**
 * Who edited or deleted which message, hidden edits included: the edit and
 * delete logs are otherwise only in the database. For the user, not agents.
 */
function editLog(b: Board, target?: string): string {
  let id: number | null = null;
  if (target !== undefined) {
    if (!/^#?\d+$/.test(target)) throw new BoardError('Usage: /edits [#N]');
    id = Number(target.replace(/^#/, ''));
  }
  const rows = b.db.prepare(
    `SELECT * FROM (
       SELECT e.message_id AS id, m.author, e.editor AS who, e.edited_at AS at, e.hidden AS hidden, 0 AS deleted, e.rev AS rev
       FROM message_edits e JOIN messages m ON m.id = e.message_id
       UNION ALL
       SELECT d.message_id, m.author, d.deleted_by, d.deleted_at, 0, 1, 0
       FROM message_deletions d JOIN messages m ON m.id = d.message_id
     ) WHERE $id IS NULL OR id = $id ORDER BY at DESC, id DESC, deleted DESC, rev DESC LIMIT 30`,
  ).all({ $id: id }) as { id: number; author: string; who: string; at: number; hidden: number; deleted: number }[];
  if (!rows.length) return id === null ? 'No edited or deleted messages.' : `#${id} was never edited or deleted.`;
  return rows.map((r) => `#${r.id} by @${r.author}: ${r.deleted ? 'deleted' : r.hidden ? 'edited (hidden)' : 'edited'} by @${r.who} at ${stamp(r.at)}`).join('\n');
}
