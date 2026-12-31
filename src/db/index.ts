import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { createClient, type Client } from '@libsql/client';
import { drizzle, type LibSQLDatabase } from 'drizzle-orm/libsql';
import * as schema from './schema.js';

export type GuardDatabase = LibSQLDatabase<typeof schema>;

export interface DatabaseHandle {
  db: GuardDatabase;
  client: Client;
  close: () => void;
}

const INIT_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS groups (
    id TEXT PRIMARY KEY NOT NULL,
    group_jid TEXT NOT NULL UNIQUE,
    display_name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    dry_run INTEGER NOT NULL DEFAULT 0,
    paused INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS moderation_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    message_id TEXT NOT NULL,
    sender_jid TEXT NOT NULL,
    rule_matched TEXT NOT NULL,
    action TEXT NOT NULL,
    strike_applied INTEGER NOT NULL DEFAULT 0,
    payload_summary TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_moderation_events_group_msg ON moderation_events (group_id, message_id)`,
  `CREATE INDEX IF NOT EXISTS idx_moderation_events_group_created ON moderation_events (group_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS member_strikes (
    id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL,
    group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
    sender_jid TEXT NOT NULL,
    strike_count INTEGER NOT NULL DEFAULT 0,
    last_rule TEXT NOT NULL,
    last_message_id TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_member_strikes_group_sender ON member_strikes (group_id, sender_jid)`,
  `CREATE TABLE IF NOT EXISTS guard_state (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
];

export async function createDatabase(databaseUrl: string): Promise<DatabaseHandle> {
  if (databaseUrl.startsWith('file:')) {
    const filePath = databaseUrl.slice('file:'.length);
    if (filePath && filePath !== ':memory:') {
      mkdirSync(dirname(filePath), { recursive: true });
    }
  }

  const client = createClient({ url: databaseUrl });
  await client.execute('PRAGMA foreign_keys = ON');
  for (const sql of INIT_STATEMENTS) {
    await client.execute(sql);
  }

  const db = drizzle(client, { schema });
  return {
    db,
    client,
    close: () => client.close(),
  };
}
