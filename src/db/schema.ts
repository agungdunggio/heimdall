import { index, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core';

export const groups = sqliteTable('groups', {
  id: text('id').primaryKey(),
  groupJid: text('group_jid').notNull().unique(),
  displayName: text('display_name').notNull(),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  dryRun: integer('dry_run', { mode: 'boolean' }).notNull().default(false),
  paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const moderationEvents = sqliteTable(
  'moderation_events',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    messageId: text('message_id').notNull(),
    senderJid: text('sender_jid').notNull(),
    ruleMatched: text('rule_matched').notNull(),
    action: text('action').notNull(),
    strikeApplied: integer('strike_applied', { mode: 'boolean' }).notNull().default(false),
    payloadSummary: text('payload_summary').notNull(),
    createdAt: integer('created_at').notNull(),
  },
  (table) => [
    uniqueIndex('uq_moderation_events_group_msg').on(table.groupId, table.messageId),
    index('idx_moderation_events_group_created').on(table.groupId, table.createdAt),
  ]
);

export const memberStrikes = sqliteTable(
  'member_strikes',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    senderJid: text('sender_jid').notNull(),
    strikeCount: integer('strike_count').notNull().default(0),
    lastRule: text('last_rule').notNull(),
    lastMessageId: text('last_message_id').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [uniqueIndex('uq_member_strikes_group_sender').on(table.groupId, table.senderJid)]
);

export const guardState = sqliteTable('guard_state', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
  updatedAt: integer('updated_at').notNull(),
});

export const kickPolls = sqliteTable(
  'kick_polls',
  {
    id: text('id').primaryKey(),
    groupId: text('group_id')
      .notNull()
      .references(() => groups.id, { onDelete: 'cascade' }),
    groupJid: text('group_jid').notNull(),
    targetJid: text('target_jid').notNull(),
    targetAliasesJson: text('target_aliases_json').notNull(),
    targetMessageId: text('target_message_id').notNull(),
    targetMessageParticipant: text('target_message_participant'),
    pollMessageSecretB64: text('poll_message_secret_b64').notNull(),
    kickOptionHash: text('kick_option_hash').notNull(),
    keepOptionHash: text('keep_option_hash').notNull(),
    status: text('status').notNull(),
    kickVotes: integer('kick_votes').notNull().default(0),
    keepVotes: integer('keep_votes').notNull().default(0),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
    resolvedAt: integer('resolved_at'),
  },
  (table) => [
    index('idx_kick_polls_status_expires').on(table.status, table.expiresAt),
    uniqueIndex('uq_kick_polls_group_target_msg').on(table.groupId, table.targetMessageId),
    index('idx_kick_polls_group_target_status').on(
      table.groupId,
      table.targetJid,
      table.status
    ),
  ]
);

export const kickPollVotes = sqliteTable(
  'kick_poll_votes',
  {
    pollId: text('poll_id')
      .notNull()
      .references(() => kickPolls.id, { onDelete: 'cascade' }),
    voterJid: text('voter_jid').notNull(),
    choice: text('choice').notNull(),
    senderTimestampMs: integer('sender_timestamp_ms').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (table) => [uniqueIndex('uq_kick_poll_votes_poll_voter').on(table.pollId, table.voterJid)]
);

export type GroupRow = typeof groups.$inferSelect;
export type ModerationEventRow = typeof moderationEvents.$inferSelect;
export type MemberStrikeRow = typeof memberStrikes.$inferSelect;
export type GuardStateRow = typeof guardState.$inferSelect;
export type KickPollRow = typeof kickPolls.$inferSelect;
export type KickPollVoteRow = typeof kickPollVotes.$inferSelect;
