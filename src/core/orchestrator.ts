import type { Logger } from 'pino';
import type {
  GroupChannelAdapter,
  IncomingGroupMessage,
  SelfCommandEvent,
} from '../channels/types.js';
import { formatPayloadSummary } from '../channels/whatsapp/inspect.js';
import { BoundedFifoMap, stripDeviceSuffix } from '../channels/whatsapp/jid.js';
import type { GroupConfig } from '../config/groups.js';
import type { GuardRepository } from '../db/repository.js';
import type { OwnerAlertNotifier } from '../notifications/telegram.js';
import type { ControlService } from './control.js';
import type { KickPollService } from './kick-poll-service.js';
import {
  evaluatePolicy,
  matchModerationRule,
  shouldAuditPayload,
  type SlidingWindowRateLimiter,
} from './policy.js';

export const DEFAULT_ALERT_COOLDOWN_MS = 15_000;
export const DEFAULT_RATE_LIMIT_ALERT_COOLDOWN_MS = 60_000;
export const DEFAULT_ALERT_COOLDOWN_CACHE_SIZE = 500;

export interface GuardOrchestratorDeps {
  logger: Logger;
  repo: GuardRepository;
  channel: GroupChannelAdapter;
  control: ControlService;
  rateLimiter: SlidingWindowRateLimiter;
  groupConfigs: readonly GroupConfig[];
  alertNotifier: OwnerAlertNotifier;
  kickPoll?: KickPollService;
  alertCooldownMs?: number;
  rateLimitAlertCooldownMs?: number;
}

export class GuardOrchestrator {
  private readonly groupConfigByJid = new Map<string, GroupConfig>();
  private readonly inFlightKeys = new Set<string>();
  private readonly alertCooldowns = new BoundedFifoMap<
    string,
    { lastSentAt: number; suppressed: number }
  >(DEFAULT_ALERT_COOLDOWN_CACHE_SIZE);
  private readonly alertCooldownMs: number;
  private readonly rateLimitAlertCooldownMs: number;

  constructor(private readonly deps: GuardOrchestratorDeps) {
    this.alertCooldownMs = deps.alertCooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS;
    this.rateLimitAlertCooldownMs =
      deps.rateLimitAlertCooldownMs ?? DEFAULT_RATE_LIMIT_ALERT_COOLDOWN_MS;
    for (const cfg of deps.groupConfigs) {
      this.groupConfigByJid.set(stripDeviceSuffix(cfg.groupJid), cfg);
    }
  }

  private async notifyWithCooldown(
    key: string,
    message: string,
    now: number,
    cooldownMs: number
  ): Promise<void> {
    if (cooldownMs <= 0) {
      await this.deps.alertNotifier.notify(message);
      return;
    }

    const entry = this.alertCooldowns.get(key);
    if (entry && now - entry.lastSentAt < cooldownMs) {
      entry.suppressed += 1;
      this.deps.logger.debug(
        { alertKey: key, suppressed: entry.suppressed },
        'Suppressed duplicate owner alert during cooldown'
      );
      return;
    }

    const priorSuppressed = entry?.suppressed ?? 0;
    this.alertCooldowns.set(key, { lastSentAt: now, suppressed: 0 });
    const finalMessage =
      priorSuppressed > 0 ? `${message} (+${priorSuppressed} suppressed)` : message;
    await this.deps.alertNotifier.notify(finalMessage);
  }

  register(): void {
    this.deps.channel.setHandlers({
      onGroupMessage: (msg) => this.handleGroupMessage(msg),
      onSelfCommand: (event) => this.handleSelfCommand(event),
      ...(this.deps.kickPoll
        ? {
            onPollVote: (event) => this.deps.kickPoll!.handlePollVote(event),
            getPollMessageSecret: (pollMessageId) =>
              this.deps.repo.getKickPollSecret(pollMessageId),
            onConnectionOpen: () => this.deps.kickPoll!.recoverActivePolls(),
          }
        : {}),
    });
  }

  async handleSelfCommand(event: SelfCommandEvent): Promise<void> {
    if (!event.isNoteToSelf) return;

    try {
      const reply = await this.deps.control.handleCommand(event.text);
      if (reply) {
        await this.deps.channel.sendOwnerAlert(reply);
      }
    } catch (err) {
      const errName = err instanceof Error ? err.name : 'Error';
      this.deps.logger.error({ errName }, 'Error handling Note-to-Self !guard command');
      await this.deps.channel.sendOwnerAlert(
        'Heimdall encountered an internal error while processing that command.'
      );
    }
  }

  async handleGroupMessage(msg: IncomingGroupMessage, now = Date.now()): Promise<void> {
    const cleanGroupJid = stripDeviceSuffix(msg.groupJid);
    const inFlightKey = `${cleanGroupJid}:${msg.messageId}`;
    if (this.inFlightKeys.has(inFlightKey)) {
      return;
    }
    this.inFlightKeys.add(inFlightKey);

    try {
      // I1: Strict group whitelist gate.
      const groupConfig = this.groupConfigByJid.get(cleanGroupJid);
      if (!groupConfig || !groupConfig.enabled) {
        return;
      }

      // I3: Non-recursion guard.
      if (msg.payload.isProtocolRevoke || this.deps.channel.isBotRevokedMessage(msg.messageId)) {
        return;
      }

      const dbGroup = await this.deps.repo.getGroupById(groupConfig.id);
      if (!dbGroup || !dbGroup.enabled) {
        return;
      }

      // I3: Idempotent check against SQLite before side effects.
      if (await this.deps.repo.hasModerationEvent(groupConfig.id, msg.messageId)) {
        return;
      }

      const [globalPaused, globalAuditMode] = await Promise.all([
        this.deps.control.isGlobalPaused(),
        this.deps.control.isAuditMode(),
      ]);

      const potentialRule = matchModerationRule(msg.payload, groupConfig.rules);
      const needsAdminMetadata = Boolean(potentialRule) && !globalPaused && !dbGroup.paused;
      const adminState = needsAdminMetadata
        ? await this.deps.channel.getGroupAdmins(cleanGroupJid)
        : ({ status: 'unavailable', reason: 'not_required' } as const);

      const decision = evaluatePolicy({
        groupConfig,
        groupPaused: dbGroup.paused,
        globalPaused,
        globalAuditMode,
        groupDryRun: dbGroup.dryRun,
        isBotRevoked: this.deps.channel.isBotRevokedMessage(msg.messageId),
        senderJid: msg.senderJid,
        senderAliases: msg.senderAliases,
        fromMe: msg.fromMe,
        ownJids: this.deps.channel.getOwnJids(),
        payload: msg.payload,
        adminState,
        rateLimiter: this.deps.rateLimiter,
        now,
      });

      const payloadSummary = formatPayloadSummary(msg.payload);

      switch (decision.action) {
        case 'ignore': {
          if (this.deps.kickPoll && decision.reason === 'no_rule_matched') {
            await this.deps.kickPoll.handlePotentialReport(msg, now);
          }
          return;
        }

        case 'audit_only': {
          const reason =
            shouldAuditPayload(msg.payload, groupConfig.rules, globalAuditMode) ?? decision.reason;
          this.deps.logger.info(
            {
              groupId: groupConfig.id,
              groupJid: cleanGroupJid,
              senderJid: msg.senderJid,
              messageId: msg.messageId,
              reason,
              payloadSummary,
            },
            'Audit payload observed (no delete/strike)'
          );
          await this.deps.repo.recordModerationEvent({
            groupId: groupConfig.id,
            messageId: msg.messageId,
            senderJid: msg.senderJid,
            ruleMatched: reason,
            action: 'audit_only',
            applyStrike: false,
            payloadSummary,
            createdAt: now,
          });
          if (this.deps.kickPoll) {
            await this.deps.kickPoll.handlePotentialReport(msg, now);
          }
          return;
        }

        case 'skip_immune': {
          this.deps.logger.debug(
            {
              groupId: groupConfig.id,
              senderJid: msg.senderJid,
              messageId: msg.messageId,
              rule: decision.rule,
              immunityReason: decision.reason,
            },
            'Skipped immune sender (I2)'
          );
          await this.deps.repo.recordModerationEvent({
            groupId: groupConfig.id,
            messageId: msg.messageId,
            senderJid: msg.senderJid,
            ruleMatched: decision.rule,
            action: 'skipped_immune',
            applyStrike: false,
            payloadSummary,
            createdAt: now,
          });
          return;
        }

        case 'skip_admin_unavailable': {
          this.deps.logger.warn(
            {
              groupId: groupConfig.id,
              groupJid: cleanGroupJid,
              messageId: msg.messageId,
              rule: decision.rule,
              payloadSummary,
            },
            'Skipped revoke because group admin metadata is unavailable (I2 fail-closed)'
          );
          await this.deps.repo.recordModerationEvent({
            groupId: groupConfig.id,
            messageId: msg.messageId,
            senderJid: msg.senderJid,
            ruleMatched: decision.rule,
            action: 'skipped_admin_unavailable',
            applyStrike: false,
            payloadSummary,
            createdAt: now,
          });
          await this.notifyWithCooldown(
            `${groupConfig.id}:skipped_admin_unavailable`,
            `[Heimdall SKIPPED] Group: ${groupConfig.displayName} | Rule: ${decision.rule} | Reason: admin metadata unavailable`,
            now,
            this.rateLimitAlertCooldownMs
          );
          return;
        }

        case 'dry_run': {
          this.deps.logger.info(
            {
              groupId: groupConfig.id,
              groupJid: cleanGroupJid,
              senderJid: msg.senderJid,
              messageId: msg.messageId,
              rule: decision.rule,
              reason: decision.reason,
              payloadSummary,
            },
            'Dry-run/Audit match (no delete/strike)'
          );
          await this.deps.repo.recordModerationEvent({
            groupId: groupConfig.id,
            messageId: msg.messageId,
            senderJid: msg.senderJid,
            ruleMatched: decision.rule,
            action: 'dry_run',
            applyStrike: false,
            payloadSummary,
            createdAt: now,
          });
          await this.notifyWithCooldown(
            `${groupConfig.id}:dry_run:${decision.rule}`,
            `[Heimdall DRY-RUN] Group: ${groupConfig.displayName} | Rule: ${decision.rule} | ${payloadSummary}`,
            now,
            this.alertCooldownMs
          );
          return;
        }

        case 'rate_limited': {
          this.deps.logger.warn(
            {
              groupId: groupConfig.id,
              groupJid: cleanGroupJid,
              messageId: msg.messageId,
              rule: decision.rule,
              currentCount: decision.currentCount,
              limitPerMin: decision.limitPerMin,
            },
            'Revoke skipped due to per-group rate limit (I3)'
          );
          await this.deps.repo.recordModerationEvent({
            groupId: groupConfig.id,
            messageId: msg.messageId,
            senderJid: msg.senderJid,
            ruleMatched: decision.rule,
            action: 'rate_limited',
            applyStrike: false,
            payloadSummary,
            createdAt: now,
          });
          await this.notifyWithCooldown(
            `${groupConfig.id}:rate_limited`,
            `[Heimdall RATE-LIMIT] Group: ${groupConfig.displayName} | Rule: ${decision.rule} | Limit: ${decision.currentCount}/${decision.limitPerMin} per min`,
            now,
            this.rateLimitAlertCooldownMs
          );
          return;
        }

        case 'delete': {
          try {
            await this.deps.channel.deleteMessage(cleanGroupJid, msg.deleteKey);
          } catch (err) {
            const errName = err instanceof Error ? err.name : 'Error';
            this.deps.logger.warn(
              {
                errName,
                groupId: groupConfig.id,
                messageId: msg.messageId,
                rule: decision.rule,
              },
              'Failed to delete offending message; no strike applied (I3)'
            );
            await this.deps.repo.recordModerationEvent({
              groupId: groupConfig.id,
              messageId: msg.messageId,
              senderJid: msg.senderJid,
              ruleMatched: decision.rule,
              action: 'delete_failed',
              applyStrike: false,
              payloadSummary,
              createdAt: now,
            });
            await this.notifyWithCooldown(
              `${groupConfig.id}:delete_failed`,
              `[Heimdall DELETE FAILED] Group: ${groupConfig.displayName} | Rule: ${decision.rule} | Error: ${errName}`,
              now,
              this.rateLimitAlertCooldownMs
            );
            return;
          }

          const record = await this.deps.repo.recordModerationEvent({
            groupId: groupConfig.id,
            messageId: msg.messageId,
            senderJid: msg.senderJid,
            ruleMatched: decision.rule,
            action: 'deleted',
            applyStrike: true,
            payloadSummary,
            createdAt: now,
          });

          const strikeLabel =
            record.strikeCount !== undefined
              ? `${record.strikeCount}/${groupConfig.strikeThreshold}`
              : 'n/a';

          this.deps.logger.info(
            {
              groupId: groupConfig.id,
              groupJid: cleanGroupJid,
              senderJid: msg.senderJid,
              messageId: msg.messageId,
              rule: decision.rule,
              strikeCount: record.strikeCount,
              payloadSummary,
            },
            'Deleted offending group message'
          );

          await this.notifyWithCooldown(
            `${groupConfig.id}:deleted:${decision.rule}`,
            `[Heimdall DELETED] Group: ${groupConfig.displayName} | Rule: ${decision.rule} | Strike: ${strikeLabel}`,
            now,
            this.alertCooldownMs
          );
          return;
        }
      }
    } catch (err) {
      // I4: Fail closed and never crash the WhatsApp listener.
      const errName = err instanceof Error ? err.name : 'Error';
      this.deps.logger.error(
        { errName, groupId: this.groupConfigByJid.get(cleanGroupJid)?.id, messageId: msg.messageId },
        'Unexpected error handling group message; failed closed'
      );
    } finally {
      this.inFlightKeys.delete(inFlightKey);
    }
  }
}
