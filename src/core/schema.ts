/**
 * Ordered migrations. Index + 1 is the schema version after applying it.
 * The `meta` table (room_id, schema_version, paused, ...) is created before these run.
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
];
