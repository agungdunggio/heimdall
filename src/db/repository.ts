import { and, asc, count, desc, eq, sql } from 'drizzle-orm';
import type { GroupConfig } from '../config/groups.js';
import type { GuardDatabase } from './index.js';
import {
  groups,
  guardState,
  kickPolls,
  kickPollVotes,
  memberStrikes,
  moderationEvents,
  type GroupRow,
  type KickPollRow,
  type MemberStrikeRow,
  type ModerationEventRow,
} from './schema.js';

export type ModerationAction =
  | 'deleted'
  | 'delete_failed'
  | 'dry_run'
  | 'audit_only'
  | 'rate_limited'
  | 'skipped_immune'
  | 'skipped_admin_unavailable'
  | 'kicked'
  | 'kick_poll_kept'
  | 'kick_poll_dry_run'
  | 'kick_poll_rate_limited'
  | 'kick_poll_cancelled_immune'
  | 'kick_poll_failed';

export type KickPollStatus =
  | 'active'
  | 'kicked'
  | 'kept'
  | 'dry_run_kick'
  | 'cancelled_immune'
  | 'rate_limited'
  | 'error';

export type KickPollVoteChoice = 'kick' | 'keep' | 'none';

export interface CreateKickPollInput {
  id: string;
  groupId: string;
  groupJid: string;
  targetJid: string;
  targetAliases: readonly string[];
  targetMessageId: string;
  targetMessageParticipant?: string | null;
  pollMessageSecret: Uint8Array;
  kickOptionHash: string;
  keepOptionHash: string;
  expiresAt: number;
  createdAt?: number;
}

export interface UpsertKickPollVoteInput {
  pollId: string;
  voterJid: string;
  choice: KickPollVoteChoice;
  senderTimestampMs: number;
  updatedAt?: number;
}

export interface ResolveKickPollInput {
  pollId: string;
  status: Exclude<KickPollStatus, 'active'>;
  kickVotes: number;
  keepVotes: number;
  resolvedAt?: number;
}

export interface RecordModerationEventInput {
  groupId: string;
  messageId: string;
  senderJid: string;
  ruleMatched: string;
  action: ModerationAction;
  applyStrike: boolean;
  payloadSummary: string;
  createdAt?: number;
}

export interface RecordModerationEventResult {
  inserted: boolean;
  strikeCount?: number;
}

export interface GroupEventCountSummary {
  groupId: string;
  action: string;
  total: number;
}

export class GuardRepository {
  constructor(private readonly db: GuardDatabase) {}

  async upsertGroup(cfg: GroupConfig, now = Date.now()): Promise<void> {
    await this.db
      .insert(groups)
      .values({
        id: cfg.id,
        groupJid: cfg.groupJid,
        displayName: cfg.displayName,
        enabled: cfg.enabled,
        dryRun: cfg.dryRun,
        paused: false,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: groups.id,
        set: {
          groupJid: cfg.groupJid,
          displayName: cfg.displayName,
          enabled: cfg.enabled,
          updatedAt: now,
        },
      });
  }

  async listGroups(): Promise<GroupRow[]> {
    return this.db.select().from(groups).orderBy(groups.id);
  }

  async getGroupById(id: string): Promise<GroupRow | undefined> {
    const rows = await this.db.select().from(groups).where(eq(groups.id, id)).limit(1);
    return rows[0];
  }

  async getGroupByJid(groupJid: string): Promise<GroupRow | undefined> {
    const rows = await this.db
      .select()
      .from(groups)
      .where(eq(groups.groupJid, groupJid))
      .limit(1);
    return rows[0];
  }

  async setGroupPaused(groupId: string, paused: boolean, now = Date.now()): Promise<void> {
    await this.db
      .update(groups)
      .set({ paused, updatedAt: now })
      .where(eq(groups.id, groupId));
  }

  async setGroupDryRun(groupId: string, dryRun: boolean, now = Date.now()): Promise<void> {
    await this.db
      .update(groups)
      .set({ dryRun, updatedAt: now })
      .where(eq(groups.id, groupId));
  }

  async hasModerationEvent(groupId: string, messageId: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: moderationEvents.id })
      .from(moderationEvents)
      .where(
        and(eq(moderationEvents.groupId, groupId), eq(moderationEvents.messageId, messageId))
      )
      .limit(1);
    return rows.length > 0;
  }

  async recordModerationEvent(
    input: RecordModerationEventInput
  ): Promise<RecordModerationEventResult> {
    const createdAt = input.createdAt ?? Date.now();
    const shouldApplyStrike = input.applyStrike && input.action === 'deleted';

    return this.db.transaction(async (tx) => {
      const insertedRows = await tx
        .insert(moderationEvents)
        .values({
          groupId: input.groupId,
          messageId: input.messageId,
          senderJid: input.senderJid,
          ruleMatched: input.ruleMatched,
          action: input.action,
          strikeApplied: shouldApplyStrike,
          payloadSummary: input.payloadSummary,
          createdAt,
        })
        .onConflictDoNothing({
          target: [moderationEvents.groupId, moderationEvents.messageId],
        })
        .returning({ id: moderationEvents.id });

      if (insertedRows.length === 0) {
        return { inserted: false };
      }

      if (!shouldApplyStrike) {
        return { inserted: true };
      }

      const [strikeRow] = await tx
        .insert(memberStrikes)
        .values({
          groupId: input.groupId,
          senderJid: input.senderJid,
          strikeCount: 1,
          lastRule: input.ruleMatched,
          lastMessageId: input.messageId,
          updatedAt: createdAt,
        })
        .onConflictDoUpdate({
          target: [memberStrikes.groupId, memberStrikes.senderJid],
          set: {
            strikeCount: sql`${memberStrikes.strikeCount} + 1`,
            lastRule: input.ruleMatched,
            lastMessageId: input.messageId,
            updatedAt: createdAt,
          },
        })
        .returning({ strikeCount: memberStrikes.strikeCount });

      return {
        inserted: true,
        strikeCount: strikeRow?.strikeCount ?? 1,
      };
    });
  }

  async getMemberStrike(groupId: string, senderJid: string): Promise<MemberStrikeRow | undefined> {
    const rows = await this.db
      .select()
      .from(memberStrikes)
      .where(
        and(eq(memberStrikes.groupId, groupId), eq(memberStrikes.senderJid, senderJid))
      )
      .limit(1);
    return rows[0];
  }

  async getRecentEvents(limit = 20): Promise<ModerationEventRow[]> {
    const boundedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db
      .select()
      .from(moderationEvents)
      .orderBy(desc(moderationEvents.createdAt), desc(moderationEvents.id))
      .limit(boundedLimit);
  }

  async getEventCountsByGroup(): Promise<GroupEventCountSummary[]> {
    return this.db
      .select({
        groupId: moderationEvents.groupId,
        action: moderationEvents.action,
        total: count(),
      })
      .from(moderationEvents)
      .groupBy(moderationEvents.groupId, moderationEvents.action);
  }

  async getState(key: string): Promise<string | undefined> {
    const rows = await this.db
      .select({ value: guardState.value })
      .from(guardState)
      .where(eq(guardState.key, key))
      .limit(1);
    return rows[0]?.value;
  }

  async setState(key: string, value: string, now = Date.now()): Promise<void> {
    await this.db
      .insert(guardState)
      .values({ key, value, updatedAt: now })
      .onConflictDoUpdate({
        target: guardState.key,
        set: { value, updatedAt: now },
      });
  }

  async createKickPoll(input: CreateKickPollInput): Promise<void> {
    const createdAt = input.createdAt ?? Date.now();
    await this.db.insert(kickPolls).values({
      id: input.id,
      groupId: input.groupId,
      groupJid: input.groupJid,
      targetJid: input.targetJid,
      targetAliasesJson: JSON.stringify(input.targetAliases),
      targetMessageId: input.targetMessageId,
      targetMessageParticipant: input.targetMessageParticipant ?? null,
      pollMessageSecretB64: Buffer.from(input.pollMessageSecret).toString('base64'),
      kickOptionHash: input.kickOptionHash,
      keepOptionHash: input.keepOptionHash,
      status: 'active',
      kickVotes: 0,
      keepVotes: 0,
      expiresAt: input.expiresAt,
      createdAt,
      resolvedAt: null,
    });
  }

  async getKickPollById(pollId: string): Promise<KickPollRow | undefined> {
    const rows = await this.db
      .select()
      .from(kickPolls)
      .where(eq(kickPolls.id, pollId))
      .limit(1);
    return rows[0];
  }

  async getKickPollSecret(pollId: string): Promise<Uint8Array | undefined> {
    const rows = await this.db
      .select({ secretB64: kickPolls.pollMessageSecretB64 })
      .from(kickPolls)
      .where(eq(kickPolls.id, pollId))
      .limit(1);
    const secretB64 = rows[0]?.secretB64;
    if (!secretB64) return undefined;
    return new Uint8Array(Buffer.from(secretB64, 'base64'));
  }

  async listActiveKickPolls(): Promise<KickPollRow[]> {
    return this.db
      .select()
      .from(kickPolls)
      .where(eq(kickPolls.status, 'active'))
      .orderBy(asc(kickPolls.expiresAt));
  }

  async hasPollForTargetMessage(groupId: string, targetMessageId: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: kickPolls.id })
      .from(kickPolls)
      .where(
        and(eq(kickPolls.groupId, groupId), eq(kickPolls.targetMessageId, targetMessageId))
      )
      .limit(1);
    return rows.length > 0;
  }

  async hasActivePollForTarget(groupId: string, targetJid: string): Promise<boolean> {
    const rows = await this.db
      .select({ id: kickPolls.id })
      .from(kickPolls)
      .where(
        and(
          eq(kickPolls.groupId, groupId),
          eq(kickPolls.targetJid, targetJid),
          eq(kickPolls.status, 'active')
        )
      )
      .limit(1);
    return rows.length > 0;
  }

  async upsertKickPollVote(input: UpsertKickPollVoteInput): Promise<{ updated: boolean }> {
    const updatedAt = input.updatedAt ?? Date.now();
    return this.db.transaction(async (tx) => {
      const existingRows = await tx
        .select({ senderTimestampMs: kickPollVotes.senderTimestampMs })
        .from(kickPollVotes)
        .where(
          and(
            eq(kickPollVotes.pollId, input.pollId),
            eq(kickPollVotes.voterJid, input.voterJid)
          )
        )
        .limit(1);

      const existing = existingRows[0];
      if (existing && input.senderTimestampMs < existing.senderTimestampMs) {
        return { updated: false };
      }

      await tx
        .insert(kickPollVotes)
        .values({
          pollId: input.pollId,
          voterJid: input.voterJid,
          choice: input.choice,
          senderTimestampMs: input.senderTimestampMs,
          updatedAt,
        })
        .onConflictDoUpdate({
          target: [kickPollVotes.pollId, kickPollVotes.voterJid],
          set: {
            choice: input.choice,
            senderTimestampMs: input.senderTimestampMs,
            updatedAt,
          },
        });

      return { updated: true };
    });
  }

  async tallyKickPollVotes(pollId: string): Promise<{ kickVotes: number; keepVotes: number }> {
    const rows = await this.db
      .select({
        choice: kickPollVotes.choice,
        total: count(),
      })
      .from(kickPollVotes)
      .where(eq(kickPollVotes.pollId, pollId))
      .groupBy(kickPollVotes.choice);

    let kickVotes = 0;
    let keepVotes = 0;
    for (const row of rows) {
      if (row.choice === 'kick') kickVotes = row.total;
      else if (row.choice === 'keep') keepVotes = row.total;
    }
    return { kickVotes, keepVotes };
  }

  async resolveKickPoll(input: ResolveKickPollInput): Promise<boolean> {
    const updated = await this.db
      .update(kickPolls)
      .set({
        status: input.status,
        kickVotes: input.kickVotes,
        keepVotes: input.keepVotes,
        resolvedAt: input.resolvedAt ?? Date.now(),
      })
      .where(and(eq(kickPolls.id, input.pollId), eq(kickPolls.status, 'active')))
      .returning({ id: kickPolls.id });

    return updated.length > 0;
  }
}
