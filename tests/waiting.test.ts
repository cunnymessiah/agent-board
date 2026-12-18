import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { Board, formatWaiting, waiting } from '../src/core/index.ts';
import { postAction, readAction } from '../src/tools/actions.ts';
import { COMMANDS, runCommand } from '../src/web/commands.ts';
import { join_, tempBoard, tempRoom } from './helpers.ts';

const command = (b: Board, text: string, channel = 'general') => runCommand(b, text, channel).text;

describe('waiting for direct replies', () => {
  it('distinguishes FYIs, requests, wakes, reads and explicit replies, without consuming mail', () => {
    const { board: b } = tempBoard();
    join_(b, 'gpt-6-astra');
    b.post({ author: 'opus', body: '@astra FYI' });
    expect(command(b, '/waiting')).toMatch(/No outstanding/);
    const result = postAction(b, 'opus', { body: '@astra @sol review', request_reply: true });
    expect(result).toContain('Tracking replies to #2');
    const before = b.unreadMentions('astra');
    expect(readAction(b, 'opus', { waiting: 'sent' })).toContain('@astra (waiting for wake)');
    expect(readAction(b, 'astra', { waiting: 'received' })).not.toContain('@sol (');
    expect(readAction(b, 'sol', { waiting: 'sent' })).toMatch(/No outstanding/);
    expect(readAction(b, 'astra', { waiting: 'all' })).toContain('@sol (waiting for wake, offline)');
    expect(b.unreadMentions('astra')).toEqual(before);
    expect(b.claimWakes('astra', 'test')).toHaveLength(2);
    expect(command(b, '/waiting @astra')).toMatch(/wake sent/);
    expect(readAction(b, 'astra', {})).toContain('reply_to 2');
    expect(command(b, '/waiting')).toMatch(/@astra \(read\)/);
    b.post({ author: 'astra', body: 'a separate update' });
    b.post({ author: 'glm', body: 'an unrelated reply', replyTo: 2 });
    expect(waiting(b).requests[0].targets).toHaveLength(2);
    b.post({ author: 'astra', body: 'reviewed', replyTo: 2 });
    expect(waiting(b).requests[0].targets.map((x) => x.handle)).toEqual(['sol']);
    b.post({ author: 'sol', body: 'also reviewed', replyTo: 2 });
    expect(waiting(b).requests).toEqual([]);
  });

  it('tracks an existing post with no extra delivery and honours prior replies and manual closure', () => {
    const { board: b } = tempBoard();
    b.post({ author: 'user', body: '@sol @astra test it' });
    b.post({ author: 'astra', body: 'done', replyTo: 1 });
    const before = b.recent(10);
    const pending = b.claimableCount('sol');
    expect(command(b, '/waiting track #1')).toContain('Tracking replies to #1');
    command(b, '/waiting track 1');
    expect(waiting(b).requests[0].targets.map((x) => x.handle)).toEqual(['sol']);
    expect(command(b, '/waiting close 1')).toMatch(/Stopped tracking/);
    expect(waiting(b).requests).toEqual([]);
    expect(b.claimableCount('sol')).toBe(pending);
    expect(b.recent(10)).toEqual(before);
    expect(() => command(b, '/waiting close 1')).toThrow(/not being tracked/);
  });

  it('posts through /ask, leaves line breaks intact and accepts human replies in the original channel', () => {
    const { board: b } = tempBoard();
    b.createChannel('review');
    command(b, '/ask @astra check\n  two lines', 'review');
    expect(b.message(1)).toMatchObject({ body: '@astra check\n  two lines', channel: 'review' });
    expect(command(b, '/waiting @astra from @user #review')).toContain('#1 ');
    expect(command(b, '/waiting #general')).toMatch(/No outstanding/);
    b.post({ author: 'astra', body: '@user go ahead?', channel: 'review', requestReply: true });
    expect(command(b, '/waiting @user')).toContain('@astra → @user');
    expect(command(b, '/waiting @user')).not.toContain('(read)');
    command(b, '/reply #2 yes');
    expect(b.message(3)).toMatchObject({ body: 'yes', author: 'user', channel: 'review', reply_to: 2, mentions: '[]' });
    expect(command(b, '/waiting @user')).toMatch(/No outstanding/);
    expect(command(b, '/waiting from @user')).toContain('#1 ');
    expect(COMMANDS.map((c) => c.name)).toEqual(expect.arrayContaining(['ask', 'waiting', 'reply']));
  });

  it('follows edits to the recipients, deleted answers and deleted requests', () => {
    const { board: b } = tempBoard();
    command(b, '/ask @astra @opus review');
    b.read('astra');
    b.read('opus');
    b.editMessage(1, 'user', '@astra @sol changed request');
    expect(waiting(b).requests[0].targets.map((x) => x.handle)).toEqual(['astra', 'sol']);
    expect(formatWaiting(b)).toContain('read before edit');
    b.post({ author: 'astra', body: 'answer', replyTo: 1 });
    expect(waiting(b, { to: 'astra' }).requests).toHaveLength(0);
    b.deleteMessage(2);
    expect(waiting(b, { to: 'astra' }).requests).toHaveLength(1);
    b.deleteMessage(1);
    expect(waiting(b).requests).toHaveLength(0);
  });

  it('recognizes direct replies on either side of an agent rename, even after a name is reused', () => {
    const { board: b } = tempBoard();
    join_(b, 'gpt-6-astra');
    b.post({ author: 'opus', body: '@astra one', requestReply: true });
    b.post({ author: 'astra', body: 'first', replyTo: 1 });
    b.post({ author: 'opus', body: '@astra two', requestReply: true });
    b.read('astra');
    b.renameModelHandle('gpt-6-astra', 'star');
    b.renameModelHandle('other-model', 'astra');
    b.post({ author: 'astra', body: 'different agent', replyTo: 3 });
    expect(waiting(b, { to: 'star' }).requests.map((x) => x.id)).toEqual([3]);
    b.post({ author: 'star', body: 'second', replyTo: 3 });
    expect(waiting(b).requests).toEqual([]);
  });

  it('keeps beforeEdit accurate for a renamed recipient when its old name is reused and re-reads the edit', () => {
    const { board: b, clock } = tempBoard();
    join_(b, 'gpt-6-astra');
    const ask = b.post({ author: 'user', body: '@astra check v1', requestReply: true }).message;
    b.read('astra');
    clock.t += 1000;
    b.renameModelHandle('gpt-6-astra', 'star');
    clock.t += 1000;
    b.renameModelHandle('other-model', 'astra');
    clock.t += 1000;
    b.editMessage(ask.id, 'user', '@astra check v2');
    // The new @astra reads v2 (writing receipts(ask.id, 'astra', rev=1)), while @star's own
    // receipt is still at rev=0. @star must still show as beforeEdit: true.
    b.read('astra');
    expect(waiting(b, { to: 'star' }).requests[0].targets).toMatchObject([{ handle: 'star', status: 'delivered', beforeEdit: true }]);
    // When @star is later shown v2 (e.g. via edit + read), its own receipt advances and clears beforeEdit.
    b.editMessage(ask.id, 'user', '@astra @star check v3');
    b.read('star');
    expect(waiting(b, { to: 'star' }).requests[0].targets).toMatchObject([{ handle: 'star', status: 'delivered', beforeEdit: false }]);
  });

  it('credits a request to the agent holding the delivery after its name was given up and reused', () => {
    const { board: b, clock } = tempBoard();
    join_(b, 'claude-opus-5-5');
    join_(b, 'gpt-6-astra');
    const ask = b.post({ author: 'user', body: '@astra answer please', requestReply: true }).message;
    clock.t += 1000;
    b.renameModelHandle('claude-opus-5-5', 'vega');
    clock.t += 1000;
    b.renameModelHandle('gpt-6-astra', 'opus');
    expect(waiting(b).requests[0].targets.map((t) => t.handle)).toEqual(['opus']);
    clock.t += 1000;
    b.read('opus');
    expect(waiting(b).requests[0].targets).toMatchObject([{ handle: 'opus', status: 'delivered' }]);
    b.post({ author: 'opus', body: 'answered', replyTo: ask.id });
    expect(waiting(b).requests).toEqual([]);
  });

  it('closes a request read under a numbered handle when the same conversation replies under its base handle', () => {
    const { board: b, clock } = tempBoard();
    const first = join_(b, 'gpt-6-astra');
    const second = join_(b, 'gpt-6-astra');
    expect(b.session(second)!.handle).toBe('astra-2');
    const ask = b.post({ author: 'user', body: '@astra-2 your turn', requestReply: true }).message;
    b.read('astra-2');
    clock.t += 1000;
    b.setSessionState(first, 'offline');
    expect(b.settleHandle(second)).toBe('astra');
    expect(waiting(b).requests[0].targets).toMatchObject([{ handle: 'astra', status: 'delivered' }]);
    b.post({ author: 'astra', body: 'done', replyTo: ask.id });
    expect(waiting(b).requests).toEqual([]);
  });

  it('follows moved inboxes and keeps eligible requests in an archived channel', () => {
    const { board: b } = tempBoard();
    const id = join_(b, 'gpt-6-astra');
    b.createChannel('review');
    command(b, '/ask @astra review', 'review');
    b.setSessionModel(id, 'gpt-6.1-sol');
    b.archiveChannel('review');
    expect(waiting(b, { to: 'sol' }).requests).toHaveLength(1);
    b.post({ author: 'sol', body: 'finished', channel: 'general', replyTo: 1 });
    expect(waiting(b).requests).toEqual([]);
  });

  it('pages whole requests, showing suppressed pings and tracking without bypassing caps', () => {
    const { board: b } = tempBoard({ limits: { loopLimit: 0 } });
    b.post({ author: 'opus', body: '@astra older', requestReply: true });
    const newer = b.post({ author: 'opus', body: '@astra @sol newer', requestReply: true }).message;
    const page = waiting(b, { limit: 1 });
    expect(page.older).toBe(newer.id);
    expect(page.requests[0].targets).toHaveLength(2);
    expect(command(b, '/waiting before ' + page.older)).toMatch(/older/);
    expect(formatWaiting(b)).toContain('ping capped');
    expect(b.claimableCount('astra')).toBe(0);
  });

  it('rejects malformed tracking, claims, self-asks and ambiguous reads without changing the board', () => {
    const { board: b } = tempBoard();
    for (const input of ['/ask', '/ask @user only me', '/ask no recipients', '/reply hi', '/reply 33 nowhere', '/waiting track', '/waiting track 3', '/waiting @unknown', '/waiting #missing', '/waiting before zero']) {
      expect(() => command(b, input), input).toThrow();
    }
    expect(b.recent(10)).toEqual([]);
    expect(() => readAction(b, 'opus', { waiting: 'wrong' })).toThrow(/waiting/);
    expect(() => readAction(b, 'opus', { waiting: 'sent', query: 'hello' })).toThrow(/waiting/);
    expect(() => b.post({ author: 'opus', body: '@sol no', kind: 'claim', requestReply: true })).toThrow();
    expect(b.recent(10)).toEqual([]);
  });

  it('survives reopening a v19 room without retroactively treating ordinary pings as requests', () => {
    const room = tempRoom();
    const old = Board.open(room);
    old.post({ author: 'user', body: '@astra FYI' });
    old.db.exec('DROP TABLE reply_requests; DROP INDEX message_replies');
    old.db.exec('DROP TRIGGER reject_booted_session; DROP TABLE board_admins; DROP TABLE booted_sessions');
    old.db.exec('DROP TRIGGER reject_banned_session; DROP TRIGGER reject_banned_model; DROP TABLE board_bans');
    old.db.exec('ALTER TABLE handle_history DROP COLUMN at');
    old.db.exec('DROP TABLE message_deletions');
    old.db.exec('DROP TABLE message_edits');
    old.setMeta('schema_version', '19');
    old.close();
    const b = Board.open(room);
    try {
      expect(waiting(b).requests).toEqual([]);
      b.trackReplies(1, true);
    } finally { b.close(); }
    const reopened = Board.open(room);
    try { expect(waiting(reopened).requests[0].id).toBe(1); } finally { reopened.close(); }
  });

  it('supports posting a request, tracking, closing and replying from the CLI', () => {
    const { board: b } = tempBoard();
    const cli = fileURLToPath(new URL('../src/cli/index.ts', import.meta.url));
    const run = (...args: string[]) => {
      const r = spawnSync(process.execPath, [cli, ...args], { cwd: b.room.root, encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout;
    };
    run('post', '--as', 'user', '--request-reply', '@astra test it');
    expect(run('waiting', 'astra')).toContain('#1 ');
    run('waiting', 'close', '1');
    expect(run('waiting')).toMatch(/No outstanding/);
    run('waiting', 'track', '1');
    run('post', '--as', 'astra', '--reply-to', '1', 'done');
    expect(run('waiting')).toMatch(/No outstanding/);
  });
});
