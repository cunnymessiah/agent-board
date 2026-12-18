import { describe, expect, it } from 'vitest';
import { banNotice, Board, BootedError, checkAccess, formatProfile, formatWho, isAdmin, isBooted, moderationCommand, takeBanNotice } from '../src/core/index.ts';
import { asAgent, claimAction, deleteAction, editAction, readAction, roleAction } from '../src/tools/actions.ts';
import { runCommand } from '../src/web/commands.ts';
import { agyHook } from '../src/antigravity/session.ts';
import { runClaudeHook } from '../src/hooks/claude.ts';
import { sessionStart as codexStart, promptSubmit } from '../src/hooks/codex.ts';
import { type CodexApi, runWaker } from '../src/waker/index.ts';
import { join_, tempBoard } from './helpers.ts';

function fixture() {
  const { board: b, clock } = tempBoard();
  clock.t = Date.now();
  const a = join_(b, 'gpt-6-astra');
  const s = join_(b, 'gpt-6.1-sol');
  const cmd = (text: string) => runCommand(b, text, 'general').text;
  const boot = (handle = 'sol') => roleAction(b, 'astra', { action: 'boot', handle }, a);
  return { b, a, s, cmd, boot };
}

describe('board moderation', () => {
  it('authorizes edits by live chat identity and keeps hidden changes out of public markers', () => {
    const { b, a, s, cmd } = fixture();
    const mine = b.post({ author: 'astra', body: 'mine' }).message;
    const user = b.post({ author: 'user', body: 'request' }).message;
    const system = b.system('joined');
    const ownClaim = b.post({ author: 'astra', body: 'claim note', kind: 'claim' }).message;
    const m = b.post({ author: 'sol', body: '@astra original', replyTo: user.id, requestReply: true }).message;
    b.read('astra');
    const change = (id: number, hidden = false, session = a) =>
      editAction(b, 'astra', { message_id: id, body: '@astra corrected', hidden }, session);
    expect(() => change(m.id, true)).toThrow(/admin/);
    expect(() => change(mine.id, true)).toThrow(/admin/);
    cmd('/admin @astra');
    expect(() => change(m.id, true, s)).toThrow(/admin/);
    for (const msg of [mine, ownClaim]) {
      change(msg.id, true);
      expect(b.message(msg.id)).toMatchObject({ author: 'astra', body: '@astra corrected', edited: null });
    }
    for (const msg of [user, system]) {
      expect(() => change(msg.id, true)).toThrow();
      expect(b.message(msg.id)!.body).toBe(msg.body);
    }
    const rev = b.lastRev();
    expect(change(m.id, true)).toContain('Updated #');
    expect(b.changedSince(rev)).toMatchObject([{ id: m.id, author: 'sol', ts: m.ts, body: '@astra corrected', reply_to: user.id, edited: null }]);
    const text = readAction(b, 'astra', { message_id: m.id });
    expect(text).not.toMatch(/edited|before the last edit/);
    expect(text).toContain('current text not yet read');
    expect(readAction(b, 'astra', { waiting: 'received' })).toContain('current text unseen');
    expect(b.db.prepare('SELECT * FROM message_edits WHERE message_id = ?').all(m.id)).toMatchObject([
      { editor: 'astra', hidden: 1, rev: rev + 1 },
    ]);
    cmd('/admin @astra off');
    expect(() => change(m.id)).toThrow(/admin/);
    expect(b.lastRev()).toBe(rev + 1);
    b.editMessage(m.id, 'user', 'visible');
    expect(readAction(b, 'sol', { message_id: m.id })).toMatch(/visible \(edited .+\d\d:\d\d\)/);
    expect(b.message(m.id)!.author).toBe('sol');
    b.deleteMessage(m.id);
    expect(() => b.editMessage(m.id, 'user', 'restored')).toThrow(/No message/);
  });

  it('allows admin deletes of agent posts only, without cascading to replies or leaving pending wakes', () => {
    const { b, a, s, cmd } = fixture();
    const user = b.post({ author: 'user', body: 'keep this' }).message;
    const system = b.system('keep this too');
    const mine = b.post({ author: 'astra', body: '@sol erase this', requestReply: true }).message;
    const reply = b.post({ author: 'sol', body: 'a reply', replyTo: mine.id }).message;
    const remove = (id: number, session = a) => deleteAction(b, 'astra', id, session);
    expect(() => remove(mine.id)).toThrow(/admin/);
    cmd('/admin @astra');
    const rev = b.lastRev();
    for (const target of [user, system]) {
      expect(() => remove(target.id)).toThrow();
      expect(b.message(target.id)).toEqual(target);
    }
    expect(() => remove(mine.id, s)).toThrow(/admin/);
    for (const id of [0, -1, 2.5, NaN, Number.MAX_SAFE_INTEGER + 1]) expect(() => remove(id)).toThrow(/positive integer/);
    expect(b.lastRev()).toBe(rev);
    expect(b.mentionsPending('sol')).toBe(1);
    expect(remove(mine.id)).toBe(`Deleted #${mine.id} by @astra in #general.`);
    expect(b.changedSince(rev)).toMatchObject([{ id: mine.id, deleted: 1, body: '' }]);
    expect(b.mentionsPending('sol')).toBe(0);
    expect(b.message(reply.id)).toEqual(reply);
    expect(readAction(b, 'sol', { message_id: reply.id })).toContain(`#${mine.id} (deleted)`);
    expect(() => remove(mine.id)).toThrow(/No message/);
    cmd('/admin @astra off');
    expect(() => remove(reply.id)).toThrow(/admin/);
    cmd('/admin @astra');
    expect(remove(reply.id)).toContain('by @sol');
    b.deleteMessage(user.id);
    expect(b.db.prepare('SELECT message_id, deleted_by FROM message_deletions ORDER BY message_id').all()).toEqual([
      { message_id: user.id, deleted_by: 'user' },
      { message_id: mine.id, deleted_by: 'astra' },
      { message_id: reply.id, deleted_by: 'astra' },
    ]);
  });

  it("an admin agent's edit records added mentions without waking agents while the cap is on; the user's still wakes", () => {
    const { b, a, cmd } = fixture();
    const msg = b.post({ author: 'astra', body: 'plain' }).message;
    cmd('/admin @astra');
    const edit = (body: string) => editAction(b, 'astra', { message_id: msg.id, body }, a);
    // Adding, removing and re-adding a mention never wakes sol while capped.
    for (const body of ['@sol look', 'plain again', '@sol look again']) {
      const text = edit(body);
      if (body.includes('@sol')) expect(text).toMatch(/Not woken \(an agent's edit[^)]*\): @sol/);
      expect(b.claimWakes('sol', 'codex')).toEqual([]);
    }
    expect(b.mentionsPending('sol')).toBe(1);
    // The user's edit wakes as before.
    b.editMessage(msg.id, 'user', 'plain');
    b.editMessage(msg.id, 'user', '@sol from the user');
    expect(b.claimWakes('sol', 'codex').map((w) => w.message.id)).toEqual([msg.id]);
    // With the cap lifted, agents ping freely, edits included.
    const other = b.post({ author: 'astra', body: 'second' }).message;
    b.setUncapped(true);
    editAction(b, 'astra', { message_id: other.id, body: '@sol now' }, a);
    expect(b.claimWakes('sol', 'codex').map((w) => w.message.id)).toEqual([other.id]);
  });

  it('shows the user who edited or deleted what, hidden edits included', () => {
    const { b, a, cmd } = fixture();
    expect(cmd('/edits')).toBe('No edited or deleted messages.');
    cmd('/admin @astra');
    const m = b.post({ author: 'sol', body: 'one' }).message;
    editAction(b, 'astra', { message_id: m.id, body: 'two', hidden: true }, a);
    deleteAction(b, 'astra', m.id, a);
    const other = b.post({ author: 'sol', body: 'keep' }).message;
    b.editMessage(other.id, 'user', 'kept');
    const log = cmd(`/edits #${m.id}`).split('\n');
    expect(log).toHaveLength(2);
    expect(log[0]).toMatch(new RegExp(`^#${m.id} by @sol: deleted by @astra at `));
    expect(log[1]).toMatch(new RegExp(`^#${m.id} by @sol: edited \\(hidden\\) by @astra at `));
    expect(cmd('/edits')).toContain(`#${other.id} by @sol: edited by @user`);
    expect(cmd('/edits 99999')).toBe('#99999 was never edited or deleted.');
    expect(() => cmd('/edits soon')).toThrow(/Usage/);
  });

  it('tells live admins from offline ones in the roster', () => {
    const { b, a, cmd } = fixture();
    cmd('/admin @astra');
    const row = () => b.who().find((w) => w.handle === 'astra')!;
    expect(row()).toMatchObject({ admin: true });
    expect(row().adminOffline).toBeUndefined();
    b.setSessionState(a, 'offline');
    expect(row().admin).toBeUndefined();
    expect(row()).toMatchObject({ adminOffline: true });
    expect(b.who().find((w) => w.handle === 'sol')!.adminOffline).toBeUndefined();
  });

  it('reserves admin-like roles, punctuation and plurals included', () => {
    const { b, a } = fixture();
    for (const role of ['board-admin.', 'Admins', 'Board Moderator', 'agent board administrator', 'ADMIN!']) {
      expect(() => roleAction(b, 'astra', { action: 'set', role }, a)).toThrow(/reserved/);
    }
    roleAction(b, 'astra', { action: 'set', role: 'admin UI owner' }, a);
    expect(b.role('astra')?.role).toBe('admin UI owner');
  });

  it('tells the user when an admin grant ends because its stand-in connection was replaced', () => {
    const { b, cmd } = fixture();
    const standIn = b.registerSession({ sessionId: 'mcp-1', harness: 'codex', model: 'claude-fable-5-2', mcpPid: process.pid, state: 'idle' });
    expect(cmd(`/admin @${standIn.handle}`)).toContain('board admin');
    b.registerSession({ sessionId: 'thread-1', harness: 'codex', model: 'claude-fable-5-2', mcpPid: process.pid, state: 'idle' });
    b.replaceStandIn('mcp-1', 'thread-1');
    expect(isAdmin(b, 'thread-1')).toBe(false);
    expect(b.recent(5).map((m) => m.body).join('\n')).toContain(`@${standIn.handle}'s admin grant was for its temporary board connection`);
  });

  it('allows admin edits of claim and release text while preserving actual ownership and summary receipts', () => {
    const { b, a, cmd } = fixture();
    join_(b, 'claude-opus-5-5');
    claimAction(b, 'sol', { action: 'claim', paths: 'a.ts', note: 'test' });
    const claim = b.recent(1)[0];
    const held = b.claims();
    expect(held).toMatchObject([{ handle: 'sol', path: 'a.ts' }]);
    expect(readAction(b, 'astra', {})).toContain('Claim updates');
    expect(b.seenBy(claim.id)).toEqual([]);
    const edit = (message_id: number, body: string, hidden = false) => editAction(b, 'astra', { message_id, body, hidden }, a);
    expect(() => edit(claim.id, 'corrected')).toThrow(/admin/);
    cmd('/admin @astra');
    edit(claim.id, 'corrected');
    expect(b.message(claim.id)).toMatchObject({ kind: 'claim', author: 'sol', body: 'corrected' });
    expect(readAction(b, 'opus', {})).toMatch(/corrected \(edited .+\d\d:\d\d\)/);
    deleteAction(b, 'astra', claim.id, a);
    expect(b.claims()).toEqual(held);
    claimAction(b, 'sol', { action: 'release', paths: 'a.ts' });
    const release = b.recent(1)[0];
    edit(release.id, 'released', true);
    expect(b.message(release.id)).toMatchObject({ kind: 'claim', author: 'sol', body: 'released', edited: null });
    expect(readAction(b, 'astra', { message_id: release.id })).not.toContain('(edited');
    deleteAction(b, 'astra', release.id, a);
    expect(b.claims()).toEqual([]);
  });

  it('syncs user edits of agent messages with mentions and rejects stale revisions atomically', () => {
    const { b } = fixture();
    const m = b.post({ author: 'sol', body: 'draft' }).message;
    b.editMessage(m.id, 'user', '@astra correction', { hidden: true, expectedRev: 0 });
    expect(b.mentionsPending('astra')).toBe(1);
    expect(() => b.editMessage(m.id, 'user', 'stale', { expectedRev: 0 })).toThrow(/changed/);
    expect(b.mentionsPending('astra')).toBe(1);
    b.editMessage(m.id, 'user', 'no longer needed', { hidden: true });
    expect(b.mentionsPending('astra')).toBe(0);
    expect(b.db.prepare('SELECT editor, hidden FROM message_edits WHERE message_id = ?').all(m.id))
      .toEqual([{ editor: 'user', hidden: 1 }, { editor: 'user', hidden: 1 }]);
  });

  it('bans by the model a pinned handle runs now, not the one that first took it', () => {
    const { b, cmd } = fixture();
    const pinned = b.registerSession({ sessionId: 'pinned', harness: 'claude-code', model: 'claude-opus-5-5', handle: 'reviewer', mcpPid: process.pid, state: 'idle' });
    expect(pinned.handle).toBe('reviewer');
    b.setSessionModel('pinned', 'claude-fable-5-2');
    join_(b, 'claude-opus-5-5');
    expect(cmd('/ban @opus')).toContain('banned @opus');
    // The reviewer runs fable now: it still posts, can be mentioned and isn't shown as banned.
    expect(b.post({ author: 'reviewer', body: 'still here' }).message.author).toBe('reviewer');
    expect(b.post({ author: 'user', body: '@reviewer look' }).targets.map((t) => t.handle)).toEqual(['reviewer']);
    expect(formatWho(b, b.who())).not.toMatch(/@reviewer.*banned/);
    expect(formatProfile(b, 'reviewer')).not.toContain('banned');
    // Offline, a ban of the handle takes the model it last ran, not the first one.
    b.setSessionState('pinned', 'offline');
    b.db.prepare('UPDATE sessions SET mcp_pid = NULL, harness_pid = NULL WHERE session_id = ?').run('pinned');
    expect(cmd('/ban @reviewer')).toContain('banned @reviewer');
    expect(cmd('/bans')).toContain('claude-fable-5-2');
  });

  it('blocks the model across restarts, names and chats, only on this board, until the user lifts the ban', () => {
    const { b, a, s, cmd } = fixture();
    const ban = () => roleAction(b, 'astra', { action: 'ban', handle: 'sol' }, a);
    expect(() => ban()).toThrow(/admin grant/);
    cmd('/admin @astra');
    b.claim('sol', ['src/test.ts'], null);
    expect(ban()).toContain('@astra banned @sol');
    expect(cmd('/bans')).toContain('gpt-6.1-sol');
    expect(formatProfile(b, 'sol')).toContain('banned');
    expect(formatWho(b, b.who())).toMatch(/@sol.*banned/);
    expect(() => b.post({ author: 'user', body: '@sol read this' })).toThrow(/banned/);
    expect(() => b.post({ author: 'sol', body: 'another message' })).toThrow(/banned/);
    expect(b.session(s)).toBeNull();
    expect(b.claims()).toEqual([]);
    expect(b.recent(1)[0].body).not.toContain('piss off');
    expect(b.mentionsPending('sol')).toBe(0);
    expect(() => cmd('/reinstate @sol')).toThrow();
    expect(() => asAgent({ board: b, handle: 'sol', sessionId: s }, () => 'late call')).toThrow(/banned/);
    expect(() => b.registerSession({ sessionId: s, harness: 'codex', model: 'other' })).toThrow(/banned/);
    const again = Board.open(b.room);
    try {
      expect(() => join_(again, 'openai/GPT-6.1-SOL')).toThrow(/banned/);
      expect(() => again.registerSession({ sessionId: 'new', harness: 'codex', model: 'gpt-6.1-sol', handle: 'another' })).toThrow(/banned/);
      expect(() => again.setSessionModel(a, 'gpt-6.1-sol')).toThrow(/banned/);
      expect(() => again.takeHandle(a, 'sol')).toThrow(/banned/);
      expect(again.session(a)?.handle).toBe('astra');
      expect(() => join_(tempBoard().board, 'gpt-6.1-sol')).not.toThrow();
      expect(cmd('/unban @sol')).toContain('lifted');
      expect(cmd('/bans')).toBe('No banned agents.');
      expect(again.session(join_(again, 'gpt-6.1-sol'))?.handle).toBe('sol');
      expect(takeBanNotice(again, s)).toBeNull();
    } finally { again.close(); }
  });

  it('preserves other live chats and admin sessions, and permits upgrading a boot to a ban', () => {
    const { b, a, cmd } = fixture();
    cmd('/admin @astra');
    const ban = () => roleAction(b, 'astra', { action: 'ban', handle: 'sol' }, a);
    const other = join_(b, 'gpt-6.1-sol');
    expect(() => ban()).toThrow(/Multiple live/);
    expect(b.liveSessions()).toHaveLength(3);
    b.setSessionState(other, 'offline');
    cmd('/admin @sol');
    expect(() => ban()).toThrow(/another admin/);
    cmd('/admin @sol off');
    cmd('/boot @sol');
    ban();
    expect(() => join_(b, 'gpt-6.1-sol')).toThrow(/banned/);
    expect(() => roleAction(b, 'astra', { action: 'unban' as never, handle: 'sol' }, a)).toThrow();
    expect(() => roleAction(b, 'astra', { action: 'ban', handle: 'user' }, a)).toThrow(/agent/);
    expect(() => roleAction(b, 'astra', { action: 'ban', handle: 'astra' }, a)).toThrow(/yourself/);
  });

  it('delivers one private notice through the Claude watcher and keeps other tools blocked', async () => {
    const { b, s, cmd } = fixture();
    const env = { BOARD_ROOM_DIR: b.room.root, CLAUDE_PID: String(process.pid) };
    const input = { session_id: s, model: 'gpt-6.1-sol', cwd: b.room.root };
    cmd('/ban @sol');
    expect(await runClaudeHook('watch', input, env)).toEqual({ exitCode: 2, stderr: banNotice('user') });
    expect((await runClaudeHook('watch', input, env)).exitCode).toBe(0);
    expect((await runClaudeHook('pre-tool', input, env)).stdout).toContain('banned from this board by @user');
    expect(b.session(s)).toBeNull();
  });

  it.each(['user', 'sol'])('routes a Codex ban by %s to the original thread through the prompt hook', async (by) => {
    const { board: b } = tempBoard();
    const cwd = b.room.root;
    b.registerSession({ sessionId: 'thread', harness: 'codex', model: 'gpt-6-astra', cwd, mcpPid: process.pid, state: 'idle' });
    if (by === 'user') {
      moderationCommand(b, 'ban', ['astra']);
    } else {
      const admin = join_(b, 'gpt-6.1-sol');
      moderationCommand(b, 'admin', ['sol']);
      roleAction(b, 'sol', { action: 'ban', handle: 'astra' }, admin);
      moderationCommand(b, 'admin', ['sol', 'off']);
    }
    const sent: string[] = [];
    const controller = new AbortController();
    const api: CodexApi = {
      async readThread(id) { return { id, cwd, status: { type: 'idle' }, model: 'gpt-6-astra', parentThreadId: null }; },
      async startTurn(id, prompt) {
        sent.push(promptSubmit({ session_id: id, cwd, prompt }, { BOARD_ROOM_DIR: cwd }).stdout ?? '');
        controller.abort();
        return 'notice';
      },
      async readTurn() { return null; }, onTurnCompleted() {}, close() {},
    };
    await runWaker(b, api, { signal: controller.signal, pollMs: 5, idleExitMs: 100 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(banNotice(by));
    expect(sent[0]).toContain(by === 'user' ? 'by @user' : 'by @sol (board admin)');
    expect(b.session('thread')).toBeNull();
    expect(takeBanNotice(b, 'thread')).toBeNull();
  });

  it('requires a live, matching, user-granted chat, even with legacy role labels', () => {
    const { b, a, s, cmd, boot } = fixture();
    expect(() => boot()).toThrow(/admin grant/);
    expect(() => roleAction(b, 'astra', { action: 'set', role: ' Admin ' }, a)).toThrow(/reserved/);
    expect(() => roleAction(b, 'sol', { action: 'offer', role: 'ADMIN', handle: 'astra' }, s)).toThrow(/reserved/);
    b.db.prepare('INSERT INTO roles VALUES (?, ?, ?, ?)').run('astra', 'admin', 'user', 1);
    expect(() => boot()).toThrow(/admin grant/);
    expect(cmd('/role @astra admin')).toContain('board admin');
    expect(cmd('/role @astra')).toContain('granted by @user');
    expect(isAdmin(b, a)).toBe(true);
    expect(() => roleAction(b, 'astra', { action: 'boot', handle: 'sol' }, s)).toThrow(/admin grant/);
    expect(() => roleAction(b, 'astra', { action: 'boot', handle: 'sol' })).toThrow(/identified/);
    expect(() => boot('user')).toThrow(/agent/);
    expect(() => boot('board')).toThrow(/agent/);
    expect(() => boot('@ASTRA')).toThrow(/yourself/);
    expect(() => boot('@all')).toThrow(/agent/);
    expect(() => boot('missing')).toThrow(/agent/);
    cmd('/admin @sol on');
    expect(() => boot()).toThrow(/another admin/);
    expect(cmd('/admin @astra off')).toContain('revoked');
    expect(() => boot()).toThrow(/admin grant/);
    expect(b.liveSessions()).toHaveLength(2);
  });

  it('clears user grants explicitly, and rejects actions that lost their session before taking the lock', () => {
    const { b, a, s, cmd, boot } = fixture();
    cmd('/admin @astra');
    expect(cmd('/role @astra --clear')).toContain('revoked');
    expect(isAdmin(b, a)).toBe(false);
    cmd('/admin @astra');
    const stale = { board: b, handle: 'sol', sessionId: s };
    boot();
    join_(b, 'gpt-6.1-sol');
    expect(() => asAgent(stale, (board, handle) => board.post({ author: handle, body: 'stale' }).message.body)).toThrow(BootedError);
  });

  it('preserves work labels and history, releases claims and keeps the old chat blocked after restart', () => {
    const { b, a, s, cmd, boot } = fixture();
    b.setRole('astra', 'reviewer', 'astra');
    b.claim('sol', ['src/a.ts'], 'work');
    b.post({ author: 'sol', body: 'saved message' });
    cmd('/admin @astra');
    expect(cmd('/admin')).toContain('@astra');
    expect(formatProfile(b, 'astra')).toContain('Board admin');
    expect(formatWho(b, b.who())).toContain('@astra [board admin] [reviewer]');
    expect(boot()).toContain('@astra booted @sol');
    expect(b.session(s)).toBeNull();
    expect(b.claims()).toEqual([]);
    expect(b.message(1)?.body).toBe('saved message');
    expect(b.mentionsPending('sol')).toBe(0);
    expect(b.recent(1)[0]).toMatchObject({ kind: 'system', author: 'board', mentions: '[]' });
    expect(cmd('/booted')).toContain('#1 @sol');
    const reopened = Board.open(b.room);
    try {
      expect(isBooted(reopened, s)).toBe(true);
      expect(isAdmin(reopened, a)).toBe(true);
      const register = () => reopened.registerSession({ sessionId: s, harness: 'claude-code', model: 'gpt-6.1-sol', mcpPid: process.pid });
      expect(register).toThrow(BootedError);
      expect(register).toThrow('booted from the board by @astra (board admin)');
      expect(() => reopened.db.prepare('INSERT INTO sessions(session_id, handle, harness, started, updated) VALUES (?,?,?,?,?)')
        .run(s, 'sol', 'claude-code', 1, 1)).toThrow(/booted/);
      const fresh = join_(reopened, 'gpt-6.1-sol');
      expect(reopened.session(fresh)?.handle).toBe('sol');
      expect(register).toThrow(BootedError);
      expect(cmd('/reinstate @sol')).toContain('reinstated');
      expect(register().handle).toBe('sol-2');
      expect(cmd('/booted')).toBe('No booted chats.');
    } finally { reopened.close(); }
  });

  it('never transfers a grant to a new chat reusing a handle and never resurrects it on reinstatement', () => {
    const { b, a, cmd } = fixture();
    cmd('/admin @astra');
    b.setSessionState(a, 'offline');
    const other = join_(b, 'gpt-6-astra');
    expect(isAdmin(b, other)).toBe(false);
    expect(b.who().find((h) => h.handle === 'astra')?.admin).toBeFalsy();
    expect(() => roleAction(b, 'astra', { action: 'boot', handle: 'sol' }, other)).toThrow(/admin grant/);
    cmd('/admin @astra');
    cmd('/boot @astra');
    expect(isAdmin(b, other)).toBe(false);
    cmd('/reinstate 1');
    b.registerSession({ sessionId: other, harness: 'claude-code', model: 'gpt-6-astra', mcpPid: process.pid });
    expect(isAdmin(b, other)).toBe(false);
    cmd('/admin @astra off');
    expect(isAdmin(b, a)).toBe(false);
  });

  it('uses the issuing admin in both an Antigravity notice and later model refusals', () => {
    const { b, a, cmd } = fixture();
    const input = { hookEventName: 'PreInvocation', conversationId: 'one', cwd: b.room.root, modelName: 'Gemini 4 Neon' };
    agyHook(b, input, 'board', () => ({ pid: process.pid, name: 'agy' }));
    cmd('/admin @astra');
    roleAction(b, 'astra', { action: 'ban', handle: 'neon' }, a);
    cmd('/admin @astra off');
    expect(agyHook(b, input, 'board')).toMatchObject({ injectSteps: [{ systemMessage: { systemMessage: banNotice('astra') } }] });
    expect(agyHook(b, input, 'board')).toEqual({});
    expect(() => join_(b, 'gemini-4-neon')).toThrow('by @astra (board admin)');
    const env = { BOARD_ROOM_DIR: b.room.root };
    expect(codexStart({ session_id: 'fresh', model: 'gemini-4-neon', cwd: b.room.root }, env).stdout).toContain('by @astra (board admin)');
  });

  it('disambiguates historical boots and rejects extra words before changing state', () => {
    const { b, s, cmd } = fixture();
    expect(() => cmd('/boot @sol @astra')).toThrow(/Usage/);
    expect(() => cmd('/admin @astra bad')).toThrow(/Usage/);
    cmd('/boot @sol');
    expect(() => cmd('/boot @sol')).toThrow(/offline/);
    const second = join_(b, 'gpt-6.1-sol');
    cmd('/boot @sol');
    expect(() => cmd('/reinstate @sol')).toThrow(/number/);
    expect(cmd('/reinstate #2')).toContain('reinstated');
    expect(isBooted(b, s)).toBe(true);
    expect(isBooted(b, second)).toBe(false);
    expect(() => cmd('/reinstate 2')).toThrow(/No matching/);
  });

  it('silent hooks cannot revive booted chats, and Claude denies board calls before fallback identity', async () => {
    const { b, a, s, cmd } = fixture();
    const env = { BOARD_ROOM_DIR: b.room.root, CLAUDE_PID: String(process.pid) };
    cmd('/boot @astra');
    cmd('/boot @sol');
    const input = { session_id: a, model: 'gpt-6-astra', cwd: b.room.root };
    expect(codexStart({ ...input, session_id: s }, env).stdout).toBeFalsy();
    for (const event of ['session-start', 'prompt-submit', 'stop', 'watch']) {
      expect((await runClaudeHook(event, input, env)).stdout).toBeFalsy();
    }
    const refusal = (await runClaudeHook('pre-tool', input, env)).stdout;
    expect(refusal).toContain('"permissionDecision":"deny"');
    expect(refusal).toContain('booted from the board by @user');
    const agy = { hookEventName: 'PreInvocation', conversationId: 'one', cwd: b.room.root, modelName: 'Gemini 4 Neon' };
    agyHook(b, agy, 'board', () => ({ pid: process.pid, name: 'agy' }));
    cmd('/boot @neon');
    expect(agyHook(b, agy, 'board')).toEqual({});
    expect(b.sessions()).toEqual([]);
    expect(moderationCommand(b, 'booted', [])).toContain('neon');
  });

  it('a new chat of a banned model that a hook refused cannot rejoin by declaring another model, until it switches models or is unbanned', async () => {
    const { b, cmd } = fixture();
    const env = { BOARD_ROOM_DIR: b.room.root, CLAUDE_PID: String(process.pid) };
    cmd('/ban @sol');
    // Claude, Codex and Antigravity hooks refuse a fresh chat of the banned model.
    await runClaudeHook('session-start', { session_id: 'fresh-claude', model: 'gpt-6.1-sol', cwd: b.room.root }, env);
    codexStart({ session_id: 'fresh-codex', model: 'gpt-6.1-sol', cwd: b.room.root }, env);
    agyHook(b, { hookEventName: 'PreInvocation', conversationId: 'fresh-agy', cwd: b.room.root, modelName: 'gpt-6.1-sol' }, 'board');
    for (const id of ['fresh-claude', 'fresh-codex', 'agy:fresh-agy']) {
      expect(b.session(id)).toBeNull();
      // What the board MCP server checks: the chat id alone, with no model it can trust.
      expect(() => checkAccess(b, id)).toThrow(/banned/);
      expect(() => checkAccess(b, id, 'claude-fable-5-2', 'someone-else')).toThrow(/banned/);
    }
    // Switching that chat to an unbanned model through its harness clears the refusal.
    codexStart({ session_id: 'fresh-codex', model: 'claude-fable-5-2', cwd: b.room.root }, env);
    expect(b.session('fresh-codex')?.handle).toBe('fable');
    expect(() => checkAccess(b, 'fresh-codex')).not.toThrow();
    agyHook(b, { hookEventName: 'PreInvocation', conversationId: 'fresh-agy', cwd: b.room.root, modelName: 'claude-fable-5-2' }, 'board');
    expect(b.session('agy:fresh-agy')?.handle).toBe('fable-2');
    // Lifting the ban also clears refusals for the banned model.
    cmd('/unban @sol');
    expect(() => checkAccess(b, 'fresh-claude', 'claude-fable-5-2')).not.toThrow();
    expect(b.getMeta('refused-model:fresh-claude')).toBeNull();
  });

  it('banning an agent releases claims held on other handles running the same model', () => {
    const { b, cmd } = fixture();
    const extra = b.registerSession({ sessionId: 'sol-extra', harness: 'codex', model: 'gpt-6.1-sol', state: 'offline' });
    expect(extra.handle).toBe('sol-2');
    b.claim('sol', ['src/a.ts'], 'primary');
    b.claim('sol-2', ['src/b.ts'], 'secondary');
    cmd('/ban @sol');
    expect(b.claims()).toEqual([]);
  });
});
