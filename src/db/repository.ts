import { and, count, desc, eq, sql } from 'drizzle-orm';
import type { GroupConfig } from '../config/groups.js';
import type { GuardDatabase } from './index.js';
import {
  groups,
  guardState,
  memberStrikes,
  moderationEvents,
  type GroupRow,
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
  | 'skipped_admin_unavailable';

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
}
