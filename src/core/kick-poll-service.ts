import { randomBytes } from 'node:crypto';
import type { Logger } from 'pino';
import type {
  GroupChannelAdapter,
  GroupMessageKey,
  IncomingGroupMessage,
  IncomingPollVoteEvent,
} from '../channels/types.js';
import {
  BoundedFifoMap,
  isPnJid,
  normalizeJidList,
  stripDeviceSuffix,
} from '../channels/whatsapp/jid.js';
import type { GroupConfig } from '../config/groups.js';
import type { GuardRepository, KickPollStatus } from '../db/repository.js';
import type { OwnerAlertNotifier } from '../notifications/telegram.js';
import type { ControlService } from './control.js';
import {
  classifyPollVote,
  computePollOptionHash,
  evaluateKickPollOutcome,
  evaluateKickPollTrigger,
  KICK_POLL_OPTION_KEEP,
  KICK_POLL_OPTION_KICK,
  KICK_RATE_LIMIT_WINDOW_MS,
} from './kick-poll.js';
import { SlidingWindowRateLimiter } from './policy.js';

export const DEFAULT_KICK_POLL_CACHE_SIZE = 500;
export const DEFAULT_REPLY_COOLDOWN_MS = 10_000;
const MAX_PENDING_REPORTERS_PER_MSG = 20;

export interface KickPollServiceDeps {
  logger: Logger;
  repo: GuardRepository;
  channel: GroupChannelAdapter;
  control: ControlService;
  groupConfigs: readonly GroupConfig[];
  alertNotifier: OwnerAlertNotifier;
  kickRateLimiter?: SlidingWindowRateLimiter;
  now?: () => number;
  cacheSize?: number;
  replyCooldownMs?: number;
}

function parseAliasesJson(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return normalizeJidList(parsed.filter((entry): entry is string => typeof entry === 'string'));
  } catch {
    return [];
  }
}

function isUniqueConstraintError(err: unknown): boolean {
  const candidates: unknown[] = [err];
  if (err && typeof err === 'object' && 'cause' in err) {
    candidates.push((err as { cause?: unknown }).cause);
  }
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== 'object') continue;
    const msg =
      'message' in candidate && typeof candidate.message === 'string'
        ? candidate.message
        : '';
    const code =
      'code' in candidate && typeof candidate.code === 'string' ? candidate.code : '';
    if (
      msg.includes('UNIQUE constraint failed') ||
      msg.includes('uq_kick_polls_group_target_msg') ||
      code.startsWith('SQLITE_CONSTRAINT')
    ) {
      return true;
    }
  }
  return false;
}

function formatDurationId(seconds: number): string {
  if (seconds >= 60 && seconds % 60 === 0) {
    return `${seconds / 60} menit`;
  }
  if (seconds >= 60) {
    return `${Math.round(seconds / 60)} menit`;
  }
  return `${seconds} detik`;
}

function buildNormalizedCandidateSet(primary: string, aliases?: readonly string[]): Set<string> {
  const set = new Set<string>();
  const cleanPrimary = stripDeviceSuffix(primary);
  if (cleanPrimary && cleanPrimary !== 'unknown' && cleanPrimary.includes('@')) {
    set.add(cleanPrimary);
  }
  for (const alias of aliases ?? []) {
    const clean = stripDeviceSuffix(alias);
    if (clean && clean !== 'unknown' && clean.includes('@')) {
      set.add(clean);
    }
  }
  return set;
}

/**
 * Coordinates community kick-poll triggers (reply + @bot), native WhatsApp voting,
 * expiry resolution, I2 re-checks, and optional offending video removal (I1–I6).
 */
export class KickPollService {
  private readonly groupConfigByJid = new Map<string, GroupConfig>();
  private readonly groupConfigById = new Map<string, GroupConfig>();
  private readonly pendingReports: BoundedFifoMap<string, Map<string, number>>;
  private readonly reporterCooldowns: BoundedFifoMap<string, number>;
  private readonly replyCooldowns: BoundedFifoMap<string, number>;
  private readonly kickRateLimiter: SlidingWindowRateLimiter;
  private readonly triggerQueues = new Map<string, Promise<void>>();
  private readonly inFlightPollIds = new Set<string>();
  private readonly activeTimers = new Map<string, NodeJS.Timeout>();
  private readonly now: () => number;
  private readonly replyCooldownMs: number;
  private stopped = false;

  constructor(private readonly deps: KickPollServiceDeps) {
    const cacheSize = deps.cacheSize ?? DEFAULT_KICK_POLL_CACHE_SIZE;
    this.pendingReports = new BoundedFifoMap(cacheSize);
    this.reporterCooldowns = new BoundedFifoMap(cacheSize);
    this.replyCooldowns = new BoundedFifoMap(cacheSize);
    this.kickRateLimiter =
      deps.kickRateLimiter ?? new SlidingWindowRateLimiter(1, KICK_RATE_LIMIT_WINDOW_MS);
    this.now = deps.now ?? (() => Date.now());
    this.replyCooldownMs = deps.replyCooldownMs ?? DEFAULT_REPLY_COOLDOWN_MS;

    for (const cfg of deps.groupConfigs) {
      this.groupConfigByJid.set(stripDeviceSuffix(cfg.groupJid), cfg);
      this.groupConfigById.set(cfg.id, cfg);
    }
  }

  /**
   * Fast-path checks whether a group message is a kick-poll report (reply + @bot mention).
   * Returns false immediately on normal chat without calling `getGroupAdmins`.
   */
  async handlePotentialReport(
    msg: IncomingGroupMessage,
    now = this.now()
  ): Promise<boolean> {
    if (this.stopped || msg.payload.isProtocolRevoke) {
      return false;
    }

    const cleanGroupJid = stripDeviceSuffix(msg.groupJid);
    const groupConfig = this.groupConfigByJid.get(cleanGroupJid);
    if (!groupConfig || !groupConfig.enabled || !groupConfig.kickPoll.enabled) {
      return false;
    }

    const quotedContext = msg.payload.quotedContext;
    const quotedTarget = msg.quotedTarget;
    if (!quotedContext || !quotedTarget) {
      return false;
    }

    const mentionedJids = msg.payload.mentionedJids;
    if (!mentionedJids || mentionedJids.length === 0) {
      return false;
    }

    const normalizedOwn = new Set<string>();
    for (const own of this.deps.channel.getOwnJids()) {
      const clean = stripDeviceSuffix(own);
      if (clean) normalizedOwn.add(clean);
    }
    const mentionsBot = mentionedJids.some((jid) =>
      normalizedOwn.has(stripDeviceSuffix(jid))
    );
    if (!mentionsBot) {
      return false;
    }

    await this.enqueueGroupTrigger(cleanGroupJid, () =>
      this.processReport(msg, groupConfig, now)
    );
    return true;
  }

  private enqueueGroupTrigger(groupJid: string, task: () => Promise<void>): Promise<void> {
    const prev = this.triggerQueues.get(groupJid) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(task)
      .finally(() => {
        if (this.triggerQueues.get(groupJid) === next) {
          this.triggerQueues.delete(groupJid);
        }
      });
    this.triggerQueues.set(groupJid, next);
    return next;
  }

  private async processReport(
    msg: IncomingGroupMessage,
    groupConfig: GroupConfig,
    now: number
  ): Promise<void> {
    if (this.stopped) return;

    const cleanGroupJid = stripDeviceSuffix(msg.groupJid);
    const quotedTarget = msg.quotedTarget;
    if (!quotedTarget) return;

    try {
      const dbGroup = await this.deps.repo.getGroupById(groupConfig.id);
      if (!dbGroup || !dbGroup.enabled) {
        return;
      }

      const globalPaused = await this.deps.control.isGlobalPaused();
      if (globalPaused || dbGroup.paused) {
        return;
      }

      const adminState = await this.deps.channel.getGroupAdmins(cleanGroupJid);
      const targetJid = stripDeviceSuffix(quotedTarget.targetJid);
      const targetAliases = normalizeJidList(quotedTarget.targetAliases);

      const [hasPollForTargetMessage, hasActivePollForTarget] = await Promise.all([
        this.deps.repo.hasPollForTargetMessage(groupConfig.id, quotedTarget.messageId),
        this.deps.repo.hasActivePollForTarget(groupConfig.id, targetJid, targetAliases),
      ]);

      const pendingKey = `${groupConfig.id}:${quotedTarget.messageId}`;
      const maxAgeMs = groupConfig.kickPoll.maxMessageAgeSeconds * 1000;
      const existingMap = this.getPrunedPendingReporters(pendingKey, now, maxAgeMs);

      const reporterCandidates = buildNormalizedCandidateSet(msg.senderJid, msg.senderAliases);
      const canonicalReporter =
        [...reporterCandidates].find(isPnJid) ?? stripDeviceSuffix(msg.senderJid);

      let reporterLastTriggeredAt: number | undefined;
      for (const candidate of reporterCandidates) {
        const ts = this.reporterCooldowns.get(`${groupConfig.id}:${candidate}`);
        if (
          ts !== undefined &&
          (reporterLastTriggeredAt === undefined || ts > reporterLastTriggeredAt)
        ) {
          reporterLastTriggeredAt = ts;
        }
      }

      const decision = evaluateKickPollTrigger({
        groupConfig,
        globalPaused,
        groupPaused: dbGroup.paused,
        ownJids: this.deps.channel.getOwnJids(),
        mentionedJids: msg.payload.mentionedJids ?? [],
        quotedTarget: {
          targetJid,
          targetAliases,
          fromMe: quotedTarget.deleteKey.fromMe,
          messageId: quotedTarget.messageId,
          timestamp: quotedTarget.timestamp,
          payload: {
            kind:
              quotedTarget.kind === 'video'
                ? 'video'
                : quotedTarget.kind === 'audio'
                  ? 'audio'
                  : 'unknown',
            isGifPlayback: quotedTarget.isGifPlayback,
            isViewOnce: quotedTarget.isViewOnce,
          },
        },
        reporterJid: canonicalReporter,
        reporterAliases: msg.senderAliases,
        reporterFromMe: msg.fromMe,
        adminState,
        hasPollForTargetMessage,
        hasActivePollForTarget,
        reporterLastTriggeredAt,
        existingReporters: new Set(existingMap.keys()),
        now,
      });

      switch (decision.action) {
        case 'record_report': {
          if (existingMap.size < MAX_PENDING_REPORTERS_PER_MSG) {
            existingMap.set(canonicalReporter, now);
            this.pendingReports.set(pendingKey, existingMap);
          }
          if (!decision.isReporterAdmin) {
            this.reporterCooldowns.set(`${groupConfig.id}:${canonicalReporter}`, now);
          }
          const remaining = Math.max(0, decision.requiredReporters - decision.currentReporters);
          await this.sendReplyWithCooldown(
            `${groupConfig.id}:report:${quotedTarget.messageId}:${canonicalReporter}`,
            cleanGroupJid,
            `Laporan diterima (${decision.currentReporters}/${decision.requiredReporters}). Butuh ${remaining} pelapor lagi dengan reply pesan yang sama dan mention bot untuk membuka voting.`,
            now,
            msg.deleteKey
          );
          return;
        }

        case 'reject_admin_unavailable': {
          await this.sendReplyWithCooldown(
            `${groupConfig.id}:admin_unavail:${quotedTarget.messageId}`,
            cleanGroupJid,
            'Metadata admin grup belum tersedia saat ini. Voting belum dapat dibuka demi keamanan.',
            now,
            msg.deleteKey
          );
          return;
        }

        case 'reject_target_immune': {
          await this.sendReplyWithCooldown(
            `${groupConfig.id}:immune:${quotedTarget.messageId}`,
            cleanGroupJid,
            'Pengirim tersebut tidak dapat di-voting untuk dikeluarkan.',
            now,
            msg.deleteKey
          );
          return;
        }

        case 'reject_duplicate_poll': {
          const text =
            decision.reason === 'target_message_already_polled'
              ? 'Pesan ini sudah pernah di-voting sebelumnya.'
              : 'Masih ada voting aktif untuk anggota tersebut di grup ini.';
          await this.sendReplyWithCooldown(
            `${groupConfig.id}:dup:${decision.reason}:${quotedTarget.messageId}`,
            cleanGroupJid,
            text,
            now,
            msg.deleteKey
          );
          return;
        }

        case 'reject_reporter_cooldown': {
          await this.sendReplyWithCooldown(
            `${groupConfig.id}:cooldown:${canonicalReporter}`,
            cleanGroupJid,
            'Kamu baru saja melapor. Tunggu sebentar sebelum melapor lagi.',
            now,
            msg.deleteKey
          );
          return;
        }

        case 'reject': {
          const replyMap: Partial<Record<typeof decision.reason, string>> = {
            unsupported_media_kind:
              'Voting hanya berlaku untuk balasan ke video atau audio biasa (bukan GIF atau View Once).',
            message_too_old_or_unknown:
              'Pesan tersebut terlalu lama atau tidak tercatat. Voting hanya berlaku untuk pesan terbaru.',
            self_report: 'Tidak dapat melaporkan pesan sendiri.',
            no_quoted_target:
              'Balas (reply) video atau audio yang ingin dilaporkan lalu mention bot.',
          };
          const reply = replyMap[decision.reason];
          if (reply) {
            await this.sendReplyWithCooldown(
              `${groupConfig.id}:reject:${decision.reason}:${quotedTarget.messageId}`,
              cleanGroupJid,
              reply,
              now,
              msg.deleteKey
            );
          }
          return;
        }

        case 'open_poll': {
          const pollMessageSecret = new Uint8Array(randomBytes(32));
          const kickOptionHash = computePollOptionHash(KICK_POLL_OPTION_KICK);
          const keepOptionHash = computePollOptionHash(KICK_POLL_OPTION_KEEP);
          const durationLabel = formatDurationId(groupConfig.kickPoll.durationSeconds);
          const pollName = `Voting keluarkan pengirim video/audio ini? (${durationLabel}, min ${groupConfig.kickPoll.minTotalVotes} suara)`;

          const pollMessageId = await this.deps.channel.sendGroupPoll(cleanGroupJid, {
            name: pollName,
            values: [KICK_POLL_OPTION_KICK, KICK_POLL_OPTION_KEEP],
            selectableCount: 1,
            messageSecret: pollMessageSecret,
          });

          if (!pollMessageId) {
            this.deps.logger.warn(
              { groupId: groupConfig.id },
              'sendGroupPoll did not return a message ID; poll not persisted'
            );
            return;
          }

          const expiresAt = now + groupConfig.kickPoll.durationSeconds * 1000;
          try {
            await this.deps.repo.createKickPoll({
              id: pollMessageId,
              groupId: groupConfig.id,
              groupJid: cleanGroupJid,
              targetJid,
              targetAliases,
              targetMessageId: quotedTarget.messageId,
              targetMessageParticipant: quotedTarget.deleteKey.participant ?? null,
              pollMessageSecret,
              kickOptionHash,
              keepOptionHash,
              expiresAt,
              createdAt: now,
            });
          } catch (err) {
            if (isUniqueConstraintError(err)) {
              this.deps.logger.warn(
                { groupId: groupConfig.id, targetMessageId: quotedTarget.messageId },
                'Skipped duplicate kick poll creation due to unique constraint'
              );
              return;
            }
            throw err;
          }

          this.pendingReports.delete(pendingKey);
          if (!decision.isReporterAdmin) {
            this.reporterCooldowns.set(`${groupConfig.id}:${canonicalReporter}`, now);
          }

          await this.sendGroupMessageSafe(
            cleanGroupJid,
            `Voting dibuka (${durationLabel}, min ${groupConfig.kickPoll.minTotalVotes} suara). Pilih "${KICK_POLL_OPTION_KICK}" atau "${KICK_POLL_OPTION_KEEP}" pada polling di atas. Jika seri atau kurang suara, anggota tetap di grup.`,
            quotedTarget.deleteKey
          );

          this.schedulePollResolution(pollMessageId, expiresAt, now);

          this.deps.logger.info(
            {
              groupId: groupConfig.id,
              pollId: pollMessageId,
              trigger: decision.trigger,
              durationSeconds: groupConfig.kickPoll.durationSeconds,
              minTotalVotes: groupConfig.kickPoll.minTotalVotes,
            },
            'Kick poll opened'
          );

          await this.deps.alertNotifier.notify(
            `[Heimdall POLL OPENED] Group: ${groupConfig.displayName} | Trigger: ${decision.trigger} | Duration: ${groupConfig.kickPoll.durationSeconds}s | MinVotes: ${groupConfig.kickPoll.minTotalVotes}`
          );
          return;
        }
      }
    } catch (err) {
      const errName = err instanceof Error ? err.name : 'Error';
      this.deps.logger.error(
        { errName, groupId: groupConfig.id, messageId: msg.messageId },
        'Error handling potential kick-poll report; failed closed'
      );
    }
  }

  private getPrunedPendingReporters(
    pendingKey: string,
    now: number,
    maxAgeMs: number
  ): Map<string, number> {
    const existing = this.pendingReports.get(pendingKey);
    const pruned = new Map<string, number>();
    if (!existing) return pruned;
    for (const [reporter, ts] of existing.entries()) {
      if (now - ts <= maxAgeMs) {
        pruned.set(reporter, ts);
      }
    }
    if (pruned.size === 0) {
      this.pendingReports.delete(pendingKey);
    } else if (pruned.size !== existing.size) {
      this.pendingReports.set(pendingKey, pruned);
    }
    return pruned;
  }

  /**
   * Persists a decrypted WhatsApp poll vote after ignoring inactive/expired polls,
   * bot votes, and target self-votes.
   */
  async handlePollVote(event: IncomingPollVoteEvent, now = this.now()): Promise<void> {
    if (this.stopped || event.fromMe) {
      return;
    }

    try {
      const voterCandidates = buildNormalizedCandidateSet(event.voterJid, event.voterAliases);
      if (voterCandidates.size === 0) {
        return;
      }

      for (const own of this.deps.channel.getOwnJids()) {
        if (voterCandidates.has(stripDeviceSuffix(own))) {
          return;
        }
      }

      const poll = await this.deps.repo.getKickPollById(event.pollMessageId);
      if (!poll || poll.status !== 'active') {
        return;
      }

      if (stripDeviceSuffix(poll.groupJid) !== stripDeviceSuffix(event.groupJid)) {
        return;
      }

      if (poll.expiresAt <= now) {
        return;
      }

      const targetCandidates = buildNormalizedCandidateSet(
        poll.targetJid,
        parseAliasesJson(poll.targetAliasesJson)
      );
      for (const candidate of voterCandidates) {
        if (targetCandidates.has(candidate)) {
          return;
        }
      }

      const choice = classifyPollVote(
        event.selectedOptionHashes,
        poll.kickOptionHash,
        poll.keepOptionHash
      );

      const canonicalVoter =
        [...voterCandidates].find(isPnJid) ?? stripDeviceSuffix(event.voterJid);

      await this.deps.repo.upsertKickPollVote({
        pollId: poll.id,
        voterJid: canonicalVoter,
        choice,
        senderTimestampMs: event.senderTimestampMs > 0 ? event.senderTimestampMs : now,
        updatedAt: now,
      });
    } catch (err) {
      const errName = err instanceof Error ? err.name : 'Error';
      this.deps.logger.error(
        { errName, pollId: event.pollMessageId },
        'Error handling kick-poll vote'
      );
    }
  }

  /**
   * Resolves an active kick poll exactly once with fresh I2 admin/owner re-verification.
   */
  async resolvePoll(pollId: string, now = this.now()): Promise<void> {
    if (this.stopped) {
      return;
    }
    if (this.inFlightPollIds.has(pollId)) {
      return;
    }
    this.inFlightPollIds.add(pollId);

    try {
      const existingTimer = this.activeTimers.get(pollId);
      if (existingTimer) {
        clearTimeout(existingTimer);
        this.activeTimers.delete(pollId);
      }

      const poll = await this.deps.repo.getKickPollById(pollId);
      if (!poll || poll.status !== 'active') {
        return;
      }

      const groupConfig = this.groupConfigById.get(poll.groupId);
      const dbGroup = await this.deps.repo.getGroupById(poll.groupId);
      const { kickVotes, keepVotes } = await this.deps.repo.tallyKickPollVotes(poll.id);
      const eventMessageId = `kick_poll:${poll.id}`;

      if (!groupConfig || !groupConfig.enabled || !dbGroup || !dbGroup.enabled || !groupConfig.kickPoll.enabled) {
        const resolved = await this.deps.repo.resolveKickPoll({
          pollId: poll.id,
          status: 'kept',
          kickVotes,
          keepVotes,
          resolvedAt: now,
        });
        if (!resolved) return;

        await this.deps.repo.recordModerationEvent({
          groupId: poll.groupId,
          messageId: eventMessageId,
          senderJid: poll.targetJid,
          ruleMatched: 'kick_poll',
          action: 'kick_poll_kept',
          applyStrike: false,
          payloadSummary: `kick_poll result=kept reason=disabled votes=${kickVotes}-${keepVotes}`,
          createdAt: now,
        });
        return;
      }

      const cleanGroupJid = stripDeviceSuffix(poll.groupJid);
      const targetAliases = parseAliasesJson(poll.targetAliasesJson);

      // I2 re-check: invalidate cache and fetch fresh group metadata before deciding outcome.
      this.deps.channel.invalidateGroupAdminCache(cleanGroupJid);
      const adminState = await this.deps.channel.getGroupAdmins(cleanGroupJid);
      const globalAuditMode = await this.deps.control.isAuditMode();

      const decision = evaluateKickPollOutcome({
        groupConfig,
        globalAuditMode,
        groupDryRun: dbGroup.dryRun,
        targetJid: poll.targetJid,
        targetAliases,
        targetFromMe: false,
        ownJids: this.deps.channel.getOwnJids(),
        adminState,
        kickVotes,
        keepVotes,
        kickRateLimiter: this.kickRateLimiter,
        now,
      });

      const targetStatus: Exclude<KickPollStatus, 'active'> =
        decision.action === 'kick'
          ? 'kicked'
          : decision.action === 'keep'
            ? 'kept'
            : decision.action === 'dry_run_kick'
              ? 'dry_run_kick'
              : decision.action === 'cancel_immune'
                ? 'cancelled_immune'
                : 'rate_limited';

      const resolved = await this.deps.repo.resolveKickPoll({
        pollId: poll.id,
        status: targetStatus,
        kickVotes,
        keepVotes,
        resolvedAt: now,
      });
      if (!resolved) {
        return;
      }

      switch (decision.action) {
        case 'keep': {
          await this.deps.repo.recordModerationEvent({
            groupId: poll.groupId,
            messageId: eventMessageId,
            senderJid: poll.targetJid,
            ruleMatched: 'kick_poll',
            action: 'kick_poll_kept',
            applyStrike: false,
            payloadSummary: `kick_poll result=kept reason=${decision.reason} votes=${decision.kickVotes}-${decision.keepVotes}`,
            createdAt: now,
          });
          const reasonLabel =
            decision.reason === 'below_quorum'
              ? `suara kurang dari minimal ${groupConfig.kickPoll.minTotalVotes}`
              : 'hasil seri atau mayoritas memilih Pertahankan';
          await this.sendGroupMessageSafe(
            cleanGroupJid,
            `Voting selesai (${decision.kickVotes} ${KICK_POLL_OPTION_KICK} vs ${decision.keepVotes} ${KICK_POLL_OPTION_KEEP}). Anggota tetap di grup (${reasonLabel}).`
          );
          return;
        }

        case 'cancel_immune': {
          await this.deps.repo.recordModerationEvent({
            groupId: poll.groupId,
            messageId: eventMessageId,
            senderJid: poll.targetJid,
            ruleMatched: 'kick_poll',
            action: 'kick_poll_cancelled_immune',
            applyStrike: false,
            payloadSummary: `kick_poll result=cancelled_immune reason=${decision.reason} votes=${kickVotes}-${keepVotes}`,
            createdAt: now,
          });
          await this.sendGroupMessageSafe(
            cleanGroupJid,
            'Voting dibatalkan demi keamanan karena status admin/imunitas anggota tidak memenuhi syarat atau metadata admin tidak tersedia.'
          );
          await this.deps.alertNotifier.notify(
            `[Heimdall POLL CANCELLED] Group: ${groupConfig.displayName} | Reason: ${decision.reason} | Votes: ${kickVotes}-${keepVotes}`
          );
          return;
        }

        case 'dry_run_kick': {
          await this.deps.repo.recordModerationEvent({
            groupId: poll.groupId,
            messageId: eventMessageId,
            senderJid: poll.targetJid,
            ruleMatched: 'kick_poll',
            action: 'kick_poll_dry_run',
            applyStrike: false,
            payloadSummary: `kick_poll result=dry_run reason=${decision.reason} votes=${decision.kickVotes}-${decision.keepVotes}`,
            createdAt: now,
          });
          await this.sendGroupMessageSafe(
            cleanGroupJid,
            `Voting selesai (${decision.kickVotes} ${KICK_POLL_OPTION_KICK} vs ${decision.keepVotes} ${KICK_POLL_OPTION_KEEP}). Mode uji coba aktif, tidak ada tindakan yang diambil.`
          );
          await this.deps.alertNotifier.notify(
            `[Heimdall POLL DRY-RUN] Group: ${groupConfig.displayName} | Reason: ${decision.reason} | Votes: ${decision.kickVotes}-${decision.keepVotes}`
          );
          return;
        }

        case 'rate_limited': {
          await this.deps.repo.recordModerationEvent({
            groupId: poll.groupId,
            messageId: eventMessageId,
            senderJid: poll.targetJid,
            ruleMatched: 'kick_poll',
            action: 'kick_poll_rate_limited',
            applyStrike: false,
            payloadSummary: `kick_poll result=rate_limited count=${decision.currentCount}/${decision.limitPerHour} votes=${decision.kickVotes}-${decision.keepVotes}`,
            createdAt: now,
          });
          await this.sendGroupMessageSafe(
            cleanGroupJid,
            `Voting selesai (${decision.kickVotes} ${KICK_POLL_OPTION_KICK} vs ${decision.keepVotes} ${KICK_POLL_OPTION_KEEP}), namun batas pengeluaran anggota per jam sudah tercapai.`
          );
          await this.deps.alertNotifier.notify(
            `[Heimdall POLL RATE-LIMIT] Group: ${groupConfig.displayName} | Limit: ${decision.currentCount}/${decision.limitPerHour} per hour | Votes: ${decision.kickVotes}-${decision.keepVotes}`
          );
          return;
        }

        case 'kick': {
          let result: 'removed' | 'already_left';
          try {
            result = await this.deps.channel.removeGroupParticipant(
              cleanGroupJid,
              poll.targetJid,
              targetAliases
            );
          } catch (err) {
            const errName = err instanceof Error ? err.name : 'Error';
            this.deps.logger.error(
              { errName, groupId: groupConfig.id, pollId: poll.id },
              'Failed to remove participant after kick poll passed'
            );
            await this.deps.repo.markKickPollError(poll.id, now);
            await this.deps.repo.recordModerationEvent({
              groupId: poll.groupId,
              messageId: eventMessageId,
              senderJid: poll.targetJid,
              ruleMatched: 'kick_poll',
              action: 'kick_poll_failed',
              applyStrike: false,
              payloadSummary: `kick_poll result=failed err=${errName} votes=${decision.kickVotes}-${decision.keepVotes}`,
              createdAt: now,
            });
            await this.sendGroupMessageSafe(
              cleanGroupJid,
              `Voting selesai (${decision.kickVotes} ${KICK_POLL_OPTION_KICK} vs ${decision.keepVotes} ${KICK_POLL_OPTION_KEEP}), namun gagal mengeluarkan anggota. Pastikan bot masih menjadi admin.`
            );
            await this.deps.alertNotifier.notify(
              `[Heimdall KICK FAILED] Group: ${groupConfig.displayName} | Error: ${errName} | Votes: ${decision.kickVotes}-${decision.keepVotes}`
            );
            return;
          }

          if (decision.deleteOriginalVideo && poll.targetMessageId) {
            const cleanParticipant = poll.targetMessageParticipant
              ? stripDeviceSuffix(poll.targetMessageParticipant)
              : undefined;
            try {
              await this.deps.channel.deleteMessage(cleanGroupJid, {
                remoteJid: cleanGroupJid,
                id: poll.targetMessageId,
                fromMe: false,
                ...(cleanParticipant ? { participant: cleanParticipant } : {}),
              });
            } catch (err) {
              const errName = err instanceof Error ? err.name : 'Error';
              this.deps.logger.warn(
                { errName, groupId: groupConfig.id, pollId: poll.id },
                'Could not delete offending video on kick (may already be deleted)'
              );
            }
          }

          await this.deps.repo.recordModerationEvent({
            groupId: poll.groupId,
            messageId: eventMessageId,
            senderJid: poll.targetJid,
            ruleMatched: 'kick_poll',
            action: 'kicked',
            applyStrike: false,
            payloadSummary: `kick_poll result=${result} votes=${decision.kickVotes}-${decision.keepVotes}`,
            createdAt: now,
          });
          const text =
            result === 'removed'
              ? `Voting selesai (${decision.kickVotes} ${KICK_POLL_OPTION_KICK} vs ${decision.keepVotes} ${KICK_POLL_OPTION_KEEP}). Anggota telah dikeluarkan dari grup.`
              : `Voting selesai (${decision.kickVotes} ${KICK_POLL_OPTION_KICK} vs ${decision.keepVotes} ${KICK_POLL_OPTION_KEEP}). Anggota sudah tidak berada di grup.`;
          await this.sendGroupMessageSafe(cleanGroupJid, text);
          await this.deps.alertNotifier.notify(
            `[Heimdall KICKED] Group: ${groupConfig.displayName} | Result: ${result} | Votes: ${decision.kickVotes}-${decision.keepVotes}`
          );
          return;
        }
      }
    } catch (err) {
      const errName = err instanceof Error ? err.name : 'Error';
      this.deps.logger.error({ errName, pollId }, 'Unexpected error resolving kick poll');
    } finally {
      this.inFlightPollIds.delete(pollId);
    }
  }

  private schedulePollResolution(pollId: string, expiresAt: number, now = this.now()): void {
    if (this.stopped) {
      return;
    }
    const existing = this.activeTimers.get(pollId);
    if (existing) {
      clearTimeout(existing);
    }
    const delayMs = Math.max(0, expiresAt - now);
    const timer = setTimeout(() => {
      void this.resolvePoll(pollId);
    }, delayMs);
    timer.unref?.();
    this.activeTimers.set(pollId, timer);
  }

  private async sendReplyWithCooldown(
    cooldownKey: string,
    groupJid: string,
    text: string,
    now: number,
    quotedKey?: GroupMessageKey
  ): Promise<void> {
    if (this.replyCooldownMs > 0) {
      const lastSent = this.replyCooldowns.get(cooldownKey);
      if (lastSent !== undefined && now - lastSent < this.replyCooldownMs) {
        return;
      }
      this.replyCooldowns.set(cooldownKey, now);
    }
    await this.sendGroupMessageSafe(groupJid, text, quotedKey);
  }

  private async sendGroupMessageSafe(
    groupJid: string,
    text: string,
    quotedKey?: GroupMessageKey
  ): Promise<void> {
    try {
      await this.deps.channel.sendGroupMessage(
        groupJid,
        text,
        quotedKey ? { quotedKey } : undefined
      );
    } catch (err) {
      const errName = err instanceof Error ? err.name : 'Error';
      this.deps.logger.warn({ errName }, 'Failed to send kick-poll group message');
    }
  }

  /**
   * Restores timers for active polls persisted in SQLite and resolves any already expired.
   * Idempotent across reconnects.
   */
  async recoverActivePolls(now = this.now()): Promise<void> {
    if (this.stopped) {
      return;
    }
    const activePolls = await this.deps.repo.listActiveKickPolls();
    for (const poll of activePolls) {
      if (this.stopped) return;
      if (this.inFlightPollIds.has(poll.id)) continue;
      if (poll.expiresAt <= now) {
        await this.resolvePoll(poll.id, now);
      } else if (!this.activeTimers.has(poll.id)) {
        this.schedulePollResolution(poll.id, poll.expiresAt, now);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.activeTimers.values()) {
      clearTimeout(timer);
    }
    this.activeTimers.clear();
  }
}
