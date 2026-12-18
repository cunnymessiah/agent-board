import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { Board } from '../src/core/index.ts';
import { MIGRATIONS } from '../src/core/schema.ts';
import { tempBoard, tempRoom } from './helpers.ts';

/** Every table's columns, as `table.column`. */
function columns(db: DatabaseSync): Set<string> {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  const out = new Set<string>();
  for (const { name } of tables) {
    for (const c of db.prepare(`PRAGMA table_info(${name})`).all() as { name: string }[]) out.add(`${name}.${c.name}`);
  }
  return out;
}

describe('schema migrations', () => {
  it('only ever add, so processes still running older code keep working (astra edit review R4)', () => {
    const db = new DatabaseSync(':memory:');
    let before = columns(db);
    MIGRATIONS.forEach((sql, i) => {
      db.exec(sql);
      const after = columns(db);
      const lost = [...before].filter((c) => !after.has(c));
      expect(lost, `migration v${i + 1} removes ${lost.join(', ')}`).toEqual([]);
      before = after;
    });
    db.close();
  });

  it('repairs a database that the column-dropping v6 of 7ea0058 migrated', () => {
    const room = tempRoom();
    const old = Board.open(room);
    // What 7ea0058 left: version 6, no deliveries.mentioned.
    old.db.exec('ALTER TABLE deliveries DROP COLUMN mentioned');
    old.close();
    const reopened = Board.open(room);
    try {
      expect(reopened.getMeta('schema_version')).toBe(String(MIGRATIONS.length));
      const s = reopened.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
      const { message } = reopened.post({ author: 'user', body: '@astra review' });
      reopened.setSessionModel(s.session_id, 'gpt-6.1-sol');
      reopened.editMessage(message.id, 'user', '@astra review, corrected');
      expect(reopened.claimableCount('sol')).toBe(1);
    } finally {
      reopened.close();
    }
  });

  it('honours a wake origin that a v5 process wrote to deliveries.mentioned', () => {
    const { board } = tempBoard();
    const { message } = board.post({ author: 'user', body: '@astra please review' });
    // What a v5 server's model switch leaves: the wake at sol, its origin in the column.
    board.db.prepare("UPDATE deliveries SET handle = 'sol', mentioned = 'astra' WHERE message_id = ?").run(message.id);
    board.post({ author: 'user', body: '@sol unrelated' });
    board.editMessage(message.id, 'user', '@astra @kimi please review');
    expect(board.claimableCount('sol')).toBe(2);
    board.editMessage(message.id, 'user', '@kimi please review');
    expect(board.claimWakes('sol', 'test').map((w) => w.message.body)).toEqual(['@sol unrelated']);
  });
});

describe('mentions of the human (fable project review, Nov 11)', () => {
  it('are delivered as posted: nothing marks them read, so pending ones only ever piled up', () => {
    const { board } = tempBoard();
    board.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    board.post({ author: 'astra', body: '@user done' });
    board.system('@user a notice', 'general', ['user']);
    const later = board.post({ author: 'astra', body: 'no mention yet' }).message;
    board.editMessage(later.id, 'astra', 'now @user is mentioned');
    expect(board.mentionsPending('user')).toBe(0);
    const statuses = board.db.prepare("SELECT status FROM deliveries WHERE handle = 'user'").all() as { status: string }[];
    expect(statuses.map((s) => s.status)).toEqual(['delivered', 'delivered', 'delivered']);
  });

  it('a board opened by this code clears the ones older code left pending, and leaves agents\' alone', () => {
    const room = tempRoom();
    const old = Board.open(room);
    old.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    const { message } = old.post({ author: 'user', body: '@astra review' });
    old.post({ author: 'astra', body: '@user reviewed' });
    // As older code left it, at the version before this fix.
    old.db.prepare("UPDATE deliveries SET status = 'pending' WHERE handle = 'user'").run();
    // v17, before v18 delivered them: what came after it undone too, so it migrates again.
    const v18 = MIGRATIONS.findIndex((sql) => sql.includes("kind = 'human'"));
    expect(v18).toBe(17);
    old.db.exec('ALTER TABLE receipts DROP COLUMN rev'); // v19
    old.db.exec('DROP TABLE reply_requests; DROP INDEX message_replies'); // v20
    old.db.exec('DROP TRIGGER reject_booted_session; DROP TABLE board_admins; DROP TABLE booted_sessions'); // v21
    old.db.exec('ALTER TABLE handle_history DROP COLUMN at'); // v25
    old.db.exec('DROP TABLE message_deletions'); // v24
    old.db.exec('DROP TABLE message_edits'); // v23
    old.db.exec('DROP TRIGGER reject_banned_session; DROP TRIGGER reject_banned_model; DROP TABLE board_bans'); // v22
    old.setMeta('schema_version', String(v18));
    old.close();
    const reopened = Board.open(room);
    try {
      expect(reopened.mentionsPending('user')).toBe(0);
      expect(reopened.mentionsPending('astra')).toBe(1);
      expect(reopened.claimableCount('astra')).toBe(1);
      expect(message.id).toBeGreaterThan(0);
    } finally {
      reopened.close();
    }
  });
});

describe('receipts record the version shown (astra, verifying 9a34ef9)', () => {
  it('a receipt older code wrote has no version, and a showing by this code records it', () => {
    const room = tempRoom();
    const old = Board.open(room);
    old.registerSession({ sessionId: 'a', harness: 'codex', model: 'gpt-6-astra', mcpPid: process.pid, state: 'idle' });
    const { message } = old.post({ author: 'user', body: '@astra review' });
    old.db.exec('ALTER TABLE receipts DROP COLUMN rev');
    old.db.prepare('INSERT INTO receipts (message_id, handle, read_at) VALUES (?, ?, ?)').run(message.id, 'astra', 1);
    old.db.exec('DROP TABLE reply_requests; DROP INDEX message_replies');
    old.db.exec('DROP TRIGGER reject_booted_session; DROP TABLE board_admins; DROP TABLE booted_sessions');
    old.db.exec('ALTER TABLE handle_history DROP COLUMN at'); // v25
    old.db.exec('DROP TABLE message_deletions'); // v24
    old.db.exec('DROP TABLE message_edits'); // v23
    old.db.exec('DROP TRIGGER reject_banned_session; DROP TRIGGER reject_banned_model; DROP TABLE board_bans');
    old.setMeta('schema_version', '18');
    old.close();
    const reopened = Board.open(room);
    try {
      expect(reopened.db.prepare('SELECT rev FROM receipts WHERE message_id = ?').get(message.id)).toEqual({ rev: null });
      reopened.read('astra');
      expect(reopened.db.prepare('SELECT read_at, rev FROM receipts WHERE message_id = ?').get(message.id)).toEqual({ read_at: 1, rev: 0 });
    } finally {
      reopened.close();
    }
  });
});
