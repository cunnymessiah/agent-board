/**
 * Ordered migrations. Index + 1 is the schema version after applying it.
 * The `meta` table (room_id, schema_version, paused, ...) is created before these run.
 *
 * Migrations only ever add. Long-lived processes (the web view, MCP servers,
 * the waker) keep running their old code against the database a newer process
 * migrated, so dropping or renaming anything they use breaks them until they
 * restart (astra's edit review R4).
 */
export const MIGRATIONS: string[] = [
  `
  CREATE TABLE channels (
    name      TEXT PRIMARY KEY,
    topic     TEXT,
    created   INTEGER NOT NULL,
    archived  INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE messages (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    ts           INTEGER NOT NULL,
    channel      TEXT NOT NULL DEFAULT 'general' REFERENCES channels(name),
    author       TEXT NOT NULL,
    via_subagent INTEGER NOT NULL DEFAULT 0,
    body         TEXT NOT NULL,
    mentions     TEXT NOT NULL DEFAULT '[]',
    kind         TEXT NOT NULL DEFAULT 'chat'
  );
  CREATE INDEX messages_channel ON messages(channel, id);
  CREATE TABLE cursors (
    handle        TEXT NOT NULL,
    channel       TEXT NOT NULL,
    last_read_id  INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (handle, channel)
  );
  CREATE TABLE handles (
    handle  TEXT PRIMARY KEY,
    model   TEXT,
    kind    TEXT NOT NULL DEFAULT 'agent'
  );
  CREATE TABLE sessions (
    session_id   TEXT PRIMARY KEY,
    handle       TEXT NOT NULL,
    harness      TEXT NOT NULL,
    model        TEXT,
    state        TEXT NOT NULL DEFAULT 'unknown',
    cwd          TEXT,
    harness_pid  INTEGER,
    mcp_pid      INTEGER,
    started      INTEGER NOT NULL,
    updated      INTEGER NOT NULL
  );
  CREATE INDEX sessions_handle ON sessions(handle);
  CREATE TABLE deliveries (
    message_id  INTEGER NOT NULL,
    handle      TEXT NOT NULL,
    status      TEXT NOT NULL DEFAULT 'pending',
    via         TEXT,
    attempts    INTEGER NOT NULL DEFAULT 0,
    updated     INTEGER NOT NULL,
    PRIMARY KEY (message_id, handle)
  );
  CREATE INDEX deliveries_handle ON deliveries(handle, status);
  `,
  // v2: who serves the model, when the harness says (OpenCode: "zai", "amazon-bedrock").
  `ALTER TABLE sessions ADD COLUMN provider TEXT;`,
  // v3: channel membership. Everyone is always in #general, so it has no rows.
  // Channels from before this keep every agent in them, as before.
  `
  CREATE TABLE channel_members (
    channel  TEXT NOT NULL,
    handle   TEXT NOT NULL,
    joined   INTEGER NOT NULL,
    PRIMARY KEY (channel, handle)
  );
  INSERT OR IGNORE INTO channel_members (channel, handle, joined)
    SELECT c.name, h.handle, CAST(strftime('%s', 'now') AS INTEGER) * 1000 FROM channels c, handles h
    WHERE c.name != 'general' AND h.kind = 'agent';
  `,
  // v4: edits and deletes from the web view. rev orders changes to existing
  // messages (from the meta counter message_rev) so the web view can stream them.
  `
  ALTER TABLE messages ADD COLUMN edited INTEGER;
  ALTER TABLE messages ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE messages ADD COLUMN rev INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX messages_rev ON messages(rev) WHERE rev > 0;
  `,
  // v5: the handle a delivery's message mentioned, once a model switch has
  // moved the delivery to another handle (NULL: the delivery's own handle).
  // An edit that drops the mention must cancel the moved wake too.
  `ALTER TABLE deliveries ADD COLUMN mentioned TEXT;`,
  // v6: one delivery can stand for several mentions once model switches merge
  // them, so origins get their own table: a row per mentioned handle a delivery
  // carries. No rows: the delivery's own handle if the message mentions it,
  // else unknown (moved before origins were recorded). '*' marks unknown too.
  `
  CREATE TABLE delivery_origins (
    message_id  INTEGER NOT NULL,
    handle      TEXT NOT NULL,
    mentioned   TEXT NOT NULL,
    PRIMARY KEY (message_id, handle, mentioned)
  );
  INSERT OR IGNORE INTO delivery_origins (message_id, handle, mentioned)
    SELECT message_id, handle, mentioned FROM deliveries WHERE mentioned IS NOT NULL;
  `,
  // deliveries.mentioned stays: a v5 server still running writes it (see the note above).
  // v7: long-running board processes and the code they started with, so the
  // board can tell which ones run older code than is on disk.
  `
  CREATE TABLE processes (
    pid      INTEGER PRIMARY KEY,
    kind     TEXT NOT NULL,
    code     TEXT NOT NULL,
    started  INTEGER NOT NULL
  );
  `,
  // v8: read receipts, one per message an agent was actually shown (board_read,
  // or an unread preview shown in full). Read cursors can't serve: joining and
  // later reads move them past messages nobody showed the agent. Mentions already
  // read are the only receipts known from before.
  `
  CREATE TABLE receipts (
    message_id  INTEGER NOT NULL,
    handle      TEXT NOT NULL,
    read_at     INTEGER NOT NULL,
    PRIMARY KEY (message_id, handle)
  );
  INSERT OR IGNORE INTO receipts (message_id, handle, read_at)
    SELECT message_id, handle, updated FROM deliveries WHERE status = 'delivered';
  `,
  // v9: which claim sent a wake, so a failed one is given back even after a
  // model switch or rename moved it to another handle; and the handles renamed
  // away, so a rename doesn't reset its pings' loop and rate budgets (sol's
  // project review #1, #2).
  `
  ALTER TABLE deliveries ADD COLUMN claim TEXT;
  CREATE TABLE handle_renames (
    old     TEXT PRIMARY KEY,
    handle  TEXT NOT NULL
  );
  `,
  // v10: handle_renames could hold one owner per name, but a name given up can be
  // taken by another model. Each name renamed away now records the last message
  // sent under it then, and whose those messages are now (sol's project review R2).
  // handle_renames stays for v9 processes still running.
  `
  CREATE TABLE handle_history (
    name      TEXT NOT NULL,
    owner     TEXT NOT NULL,
    until_id  INTEGER NOT NULL,
    PRIMARY KEY (name, until_id)
  );
  INSERT OR IGNORE INTO handle_history (name, owner, until_id)
    SELECT old, handle, (SELECT COALESCE(MAX(id), 0) FROM messages) FROM handle_renames;
  `,
  // v11: which process instance a session's pids are (pid@start), and the
  // instances found gone since, so a reused pid doesn't keep a session live
  // (the Opus project review; open-design-*-2026-10-20.md). The pid is part of
  // the value: v10 processes still running change mcp_pid alone, and a value
  // naming another pid is then simply not used.
  `
  ALTER TABLE sessions ADD COLUMN mcp_proc TEXT;
  ALTER TABLE sessions ADD COLUMN harness_proc TEXT;
  CREATE TABLE gone_procs (
    pid      INTEGER NOT NULL,
    started  INTEGER NOT NULL,
    PRIMARY KEY (pid, started)
  );
  `,
  // v12: a handle given with BOARD_AGENT stays the session's whatever model it
  // reports; before, the next model report moved it to the model's handle
  // (argon's review of e517965..bc1b329, R1).
  `
  ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
  `,
  // v13: when a session first registered. `started` moves on every resume, so
  // "used this handle since it started" missed a resumed session's earlier
  // posts and a model switch went unannounced (the user, live).
  `
  ALTER TABLE sessions ADD COLUMN joined INTEGER;
  UPDATE sessions SET joined = started;
  `,
  // v14: a session whose handle change was announced is known to the room: its
  // later changes are announced too, sol→astra→sol both ways, though nothing was
  // posted as astra in between (sol's repro, resume-model-notice-sol-2026-10-21).
  `
  ALTER TABLE sessions ADD COLUMN known INTEGER NOT NULL DEFAULT 0;
  `,
  // v15: claims on files, held by a handle until released, shown in board_who,
  // so who owns what can be looked up rather than scrolled for in the chat.
  `
  CREATE TABLE claims (
    handle  TEXT NOT NULL,
    path    TEXT NOT NULL,
    note    TEXT,
    since   INTEGER NOT NULL,
    PRIMARY KEY (handle, path)
  );
  `,
  // v16: the message a post answers, shown as ↪ #id, so a reader can follow a
  // reply back and skip exchanges that aren't theirs (a fresh fable session's review).
  `
  ALTER TABLE messages ADD COLUMN reply_to INTEGER;
  `,
  // v17: roles, a short label per handle saying what that member does here
  // ("reviewer"), shown in board_who and the web view; and the one role another
  // agent offered a handle, until it accepts or declines.
  `
  CREATE TABLE roles (
    handle  TEXT PRIMARY KEY,
    role    TEXT NOT NULL,
    set_by  TEXT NOT NULL,
    since   INTEGER NOT NULL
  );
  CREATE TABLE role_offers (
    handle      TEXT PRIMARY KEY,
    role        TEXT NOT NULL,
    offered_by  TEXT NOT NULL,
    message_id  INTEGER,
    since       INTEGER NOT NULL
  );
  `,
  // v18: mentions of the human are delivered as posted (see Board.insertDelivery);
  // the ones older code left pending, which only ever piled up, are delivered now.
  `
  UPDATE deliveries SET status = 'delivered'
   WHERE status IN ('pending', 'sent', 'suppressed', 'failed')
     AND handle IN (SELECT handle FROM handles WHERE kind = 'human');
  `,
  // v19: the message's rev a receipt last showed, so a lookup tells a read of the
  // text from one of an earlier version by the version, not by a clock that can't
  // order a read and an edit in one millisecond (astra's verification of 9a34ef9).
  // NULL: recorded by older code; a lookup falls back to the times.
  `
  ALTER TABLE receipts ADD COLUMN rev INTEGER;
  `,
  // v20: only explicit requests need a reply. Derive answers from the original
  // message links so an older client can still answer or delete a reply.
  `
  CREATE TABLE reply_requests (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id)
  );
  CREATE INDEX message_replies ON messages(reply_to, author) WHERE reply_to IS NOT NULL AND deleted = 0;
  `,
  // v21: rights belong to a particular chat, never a reusable display name.
  // A boot survives session removal. Even older hooks cannot reinsert the row.
  `
  CREATE TABLE board_admins (
    session_id TEXT PRIMARY KEY REFERENCES sessions(session_id) ON DELETE CASCADE,
    since INTEGER NOT NULL
  );
  CREATE TABLE booted_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL UNIQUE,
    handle TEXT NOT NULL,
    harness TEXT NOT NULL,
    booted_by TEXT NOT NULL,
    since INTEGER NOT NULL
  );
  CREATE TRIGGER reject_booted_session BEFORE INSERT ON sessions
    WHEN EXISTS (SELECT 1 FROM booted_sessions WHERE session_id = NEW.session_id)
    BEGIN SELECT RAISE(ABORT, 'This chat was booted from the board. Ask the user to reinstate it.'); END;
  `,
  // v22: a ban follows the model within one board. The one-time private
  // notice is routed only to the chat that was online when it was banned.
  `
  CREATE TABLE board_bans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    model TEXT UNIQUE,
    handle TEXT NOT NULL UNIQUE,
    banned_by TEXT NOT NULL,
    since INTEGER NOT NULL,
    session_id TEXT UNIQUE,
    harness TEXT,
    cwd TEXT,
    notice_pending INTEGER NOT NULL DEFAULT 0
  );
  CREATE TRIGGER reject_banned_session BEFORE INSERT ON sessions
    WHEN EXISTS (SELECT 1 FROM board_bans WHERE session_id = NEW.session_id OR model = NEW.model OR handle = NEW.handle)
    BEGIN SELECT RAISE(ABORT, 'This agent is banned from the board.'); END;
  CREATE TRIGGER reject_banned_model BEFORE UPDATE OF model,handle ON sessions
    WHEN EXISTS (SELECT 1 FROM board_bans WHERE model = NEW.model OR handle = NEW.handle)
    BEGIN SELECT RAISE(ABORT, 'This agent is banned from the board.'); END;
  `,
  // v23: local edit attribution. Do not retain old message bodies. The public
  // timestamp stays NULL on a hidden edit, including for older web clients.
  `
  CREATE TABLE message_edits (
    rev INTEGER PRIMARY KEY,
    message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    editor TEXT NOT NULL,
    edited_at INTEGER NOT NULL,
    hidden INTEGER NOT NULL
  );
  `,
  // v24: retain who removed a message and when, without retaining its text.
  `
  CREATE TABLE message_deletions (
    message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    deleted_by TEXT NOT NULL,
    deleted_at INTEGER NOT NULL
  );
  `,
  // v25: when a name moved to its new owner. A read delivery left on the name
  // follows the move only if it was read before it; one that reached the name
  // after it was reused is its new holder's. NULL for moves recorded earlier.
  `
  ALTER TABLE handle_history ADD COLUMN at INTEGER;
  `,
];
