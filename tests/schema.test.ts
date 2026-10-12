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
