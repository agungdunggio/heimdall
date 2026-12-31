import { createHash } from 'node:crypto';
import type { GroupAdminSnapshot, InspectedPayload } from '../channels/types.js';
import { stripDeviceSuffix } from '../channels/whatsapp/jid.js';
import type { GroupConfig } from '../config/groups.js';
import type { KickPollVoteChoice } from '../db/repository.js';
import {
  evaluateSenderImmunity,
  type ImmunityReason,
  type SlidingWindowRateLimiter,
} from './policy.js';

export const KICK_POLL_OPTION_KICK = 'Keluarkan';
export const KICK_POLL_OPTION_KEEP = 'Pertahankan';
export const KICK_RATE_LIMIT_WINDOW_MS = 60 * 60_000;

export function computePollOptionHash(optionName: string): string {
  return createHash('sha256').update(optionName).digest('base64');
}

function buildNormalizedJidSet(primary: string, aliases?: readonly string[]): Set<string> {
  const result = new Set<string>();
  const cleanPrimary = stripDeviceSuffix(primary);
  if (cleanPrimary && cleanPrimary !== 'unknown' && cleanPrimary.includes('@')) {
    result.add(cleanPrimary);
  }
  for (const alias of aliases ?? []) {
    const clean = stripDeviceSuffix(alias);
    if (clean && clean !== 'unknown' && clean.includes('@')) {
      result.add(clean);
    }
  }
  return result;
}

/**
 * Returns true ONLY when admin metadata is ready and the reporter is
 * the group owner, a current group admin, or the bot itself.
 * Fails closed (returns false) when admin metadata is unavailable.
 */
export function isReporterAdminOrOwner(
  reporterJid: string,
  reporterAliases: readonly string[] | undefined,
  fromMe: boolean,
  ownJids: ReadonlySet<string>,
  adminState: GroupAdminSnapshot
): boolean {
  if (adminState.status !== 'ready') {
    return false;
  }

  if (fromMe) {
    return true;
  }

  const candidateSet = buildNormalizedJidSet(reporterJid, reporterAliases);
  if (candidateSet.size === 0) {
    return false;
  }

  for (const own of ownJids) {
    if (candidateSet.has(stripDeviceSuffix(own))) {
      return true;
    }
  }

  for (const owner of adminState.ownerJids) {
    if (candidateSet.has(stripDeviceSuffix(owner))) {
      return true;
    }
  }

  for (const admin of adminState.adminJids) {
    if (candidateSet.has(stripDeviceSuffix(admin))) {
      return true;
    }
  }

  return false;
}

export interface QuotedKickPollTarget {
  targetJid: string;
  targetAliases?: readonly string[];
  fromMe?: boolean;
  messageId: string;
  timestamp?: number;
  payload: Pick<InspectedPayload, 'kind' | 'isViewOnce' | 'isGifPlayback'>;
}

export interface EvaluateKickPollTriggerInput {
  groupConfig: GroupConfig | undefined;
  globalPaused: boolean;
  groupPaused: boolean;
  ownJids: ReadonlySet<string>;
  mentionedJids: readonly string[];
  quotedTarget: QuotedKickPollTarget | undefined;
  reporterJid: string;
  reporterAliases?: readonly string[];
  reporterFromMe: boolean;
  adminState: GroupAdminSnapshot;
  hasPollForTargetMessage: boolean;
  hasActivePollForTarget: boolean;
  reporterLastTriggeredAt?: number;
  existingReporters: ReadonlySet<string>;
  now?: number;
}

export type KickPollRejectReason =
  | 'group_not_whitelisted_or_disabled'
  | 'kick_poll_disabled'
  | 'paused'
  | 'bot_not_mentioned'
  | 'no_quoted_target'
  | 'unsupported_media_kind'
  | 'message_too_old_or_unknown'
  | 'unknown_reporter'
  | 'self_report';

export type KickPollTriggerDecision =
  | { action: 'reject'; reason: KickPollRejectReason }
  | { action: 'reject_admin_unavailable'; reason: 'admin_metadata_unavailable' }
  | { action: 'reject_target_immune'; reason: Exclude<ImmunityReason, 'admin_metadata_unavailable'> }
  | {
      action: 'reject_duplicate_poll';
      reason: 'target_message_already_polled' | 'target_already_has_active_poll';
    }
  | { action: 'reject_reporter_cooldown'; reason: 'reporter_on_cooldown' }
  | {
      action: 'record_report';
      currentReporters: number;
      requiredReporters: number;
      isReporterAdmin: boolean;
    }
  | {
      action: 'open_poll';
      trigger: 'admin_single_trigger' | 'reporter_threshold';
      currentReporters: number;
      requiredReporters: number;
      isReporterAdmin: boolean;
    };

/**
 * Pure deterministic evaluator for kick-poll trigger attempts (Lapis A).
 * Enforces I1 (whitelist), I2 (strict admin/owner/self/exempt immunity, fail-closed),
 * and anti-abuse gates (mention, media kind, message age, self-report, dedup, cooldown).
 */
export function evaluateKickPollTrigger(
  input: EvaluateKickPollTriggerInput
): KickPollTriggerDecision {
  const { groupConfig, quotedTarget } = input;
  const now = input.now ?? Date.now();

  if (!groupConfig || !groupConfig.enabled) {
    return { action: 'reject', reason: 'group_not_whitelisted_or_disabled' };
  }

  if (!groupConfig.kickPoll.enabled) {
    return { action: 'reject', reason: 'kick_poll_disabled' };
  }

  if (input.globalPaused || input.groupPaused) {
    return { action: 'reject', reason: 'paused' };
  }

  const normalizedOwn = new Set<string>();
  for (const own of input.ownJids) {
    const clean = stripDeviceSuffix(own);
    if (clean) normalizedOwn.add(clean);
  }
  const mentionsBot = input.mentionedJids.some((jid) =>
    normalizedOwn.has(stripDeviceSuffix(jid))
  );
  if (!mentionsBot) {
    return { action: 'reject', reason: 'bot_not_mentioned' };
  }

  if (!quotedTarget) {
    return { action: 'reject', reason: 'no_quoted_target' };
  }

  const { payload } = quotedTarget;
  if (
    payload.isViewOnce ||
    payload.isGifPlayback ||
    (payload.kind !== 'video' && payload.kind !== 'audio')
  ) {
    return { action: 'reject', reason: 'unsupported_media_kind' };
  }

  const maxAgeMs = groupConfig.kickPoll.maxMessageAgeSeconds * 1000;
  if (
    quotedTarget.timestamp === undefined ||
    !Number.isFinite(quotedTarget.timestamp) ||
    now - quotedTarget.timestamp > maxAgeMs
  ) {
    return { action: 'reject', reason: 'message_too_old_or_unknown' };
  }

  const reporterCandidates = buildNormalizedJidSet(input.reporterJid, input.reporterAliases);
  if (reporterCandidates.size === 0 && !input.reporterFromMe) {
    return { action: 'reject', reason: 'unknown_reporter' };
  }

  const targetCandidates = buildNormalizedJidSet(
    quotedTarget.targetJid,
    quotedTarget.targetAliases
  );
  for (const candidate of reporterCandidates) {
    if (targetCandidates.has(candidate)) {
      return { action: 'reject', reason: 'self_report' };
    }
  }

  // I2 fail-closed: admin metadata must be ready and target must be non-immune.
  if (input.adminState.status !== 'ready') {
    return {
      action: 'reject_admin_unavailable',
      reason: 'admin_metadata_unavailable',
    };
  }

  const immunity = evaluateSenderImmunity({
    senderJid: quotedTarget.targetJid,
    senderAliases: quotedTarget.targetAliases,
    fromMe: quotedTarget.fromMe ?? false,
    ownJids: input.ownJids,
    exemptSenders: groupConfig.exemptSenders,
    adminState: input.adminState,
  });
  if (immunity.immune) {
    if (immunity.reason === 'admin_metadata_unavailable') {
      return {
        action: 'reject_admin_unavailable',
        reason: 'admin_metadata_unavailable',
      };
    }
    return {
      action: 'reject_target_immune',
      reason: immunity.reason ?? 'bot_self',
    };
  }

  if (input.hasPollForTargetMessage) {
    return {
      action: 'reject_duplicate_poll',
      reason: 'target_message_already_polled',
    };
  }
  if (input.hasActivePollForTarget) {
    return {
      action: 'reject_duplicate_poll',
      reason: 'target_already_has_active_poll',
    };
  }

  const isAdmin = isReporterAdminOrOwner(
    input.reporterJid,
    input.reporterAliases,
    input.reporterFromMe,
    input.ownJids,
    input.adminState
  );

  const cooldownMs = groupConfig.kickPoll.reporterCooldownSeconds * 1000;
  if (
    !isAdmin &&
    cooldownMs > 0 &&
    input.reporterLastTriggeredAt !== undefined &&
    now - input.reporterLastTriggeredAt < cooldownMs
  ) {
    return { action: 'reject_reporter_cooldown', reason: 'reporter_on_cooldown' };
  }

  const uniqueReporters = new Set<string>();
  for (const existing of input.existingReporters) {
    const clean = stripDeviceSuffix(existing);
    if (clean) uniqueReporters.add(clean);
  }

  let reporterAlreadyCounted = false;
  for (const candidate of reporterCandidates) {
    if (uniqueReporters.has(candidate)) {
      reporterAlreadyCounted = true;
      break;
    }
  }
  if (!reporterAlreadyCounted) {
    const canonical =
      stripDeviceSuffix(input.reporterJid) || [...reporterCandidates][0] || 'self';
    uniqueReporters.add(canonical);
  }

  const currentReporters = uniqueReporters.size;
  const requiredReporters = groupConfig.kickPoll.minReporters;

  if (groupConfig.kickPoll.adminSingleTrigger && isAdmin) {
    return {
      action: 'open_poll',
      trigger: 'admin_single_trigger',
      currentReporters,
      requiredReporters,
      isReporterAdmin: true,
    };
  }

  if (currentReporters >= requiredReporters) {
    return {
      action: 'open_poll',
      trigger: 'reporter_threshold',
      currentReporters,
      requiredReporters,
      isReporterAdmin: isAdmin,
    };
  }

  return {
    action: 'record_report',
    currentReporters,
    requiredReporters,
    isReporterAdmin: isAdmin,
  };
}

/**
 * Classifies decrypted WhatsApp poll vote option hashes into 'kick', 'keep', or 'none'.
 * Empty selections or dual selections (both options checked) resolve to 'none'.
 */
export function classifyPollVote(
  selectedOptionHashes: readonly string[],
  kickOptionHash: string,
  keepOptionHash: string
): KickPollVoteChoice {
  const hasKick = selectedOptionHashes.includes(kickOptionHash);
  const hasKeep = selectedOptionHashes.includes(keepOptionHash);
  if (hasKick && !hasKeep) return 'kick';
  if (hasKeep && !hasKick) return 'keep';
  return 'none';
}

export interface EvaluateKickPollOutcomeInput {
  groupConfig: GroupConfig;
  globalAuditMode: boolean;
  groupDryRun: boolean;
  targetJid: string;
  targetAliases?: readonly string[];
  targetFromMe?: boolean;
  ownJids: ReadonlySet<string>;
  adminState: GroupAdminSnapshot;
  kickVotes: number;
  keepVotes: number;
  kickRateLimiter: SlidingWindowRateLimiter;
  now?: number;
}

export type KickPollOutcomeDecision =
  | { action: 'cancel_immune'; reason: ImmunityReason }
  | {
      action: 'keep';
      reason: 'group_disabled' | 'kick_poll_disabled' | 'below_quorum' | 'keep_or_tie';
      kickVotes: number;
      keepVotes: number;
      totalVotes: number;
    }
  | {
      action: 'dry_run_kick';
      reason: 'global_audit_mode' | 'group_dry_run';
      kickVotes: number;
      keepVotes: number;
      totalVotes: number;
    }
  | {
      action: 'rate_limited';
      currentCount: number;
      limitPerHour: number;
      kickVotes: number;
      keepVotes: number;
      totalVotes: number;
    }
  | {
      action: 'kick';
      deleteOriginalVideo: boolean;
      kickVotes: number;
      keepVotes: number;
      totalVotes: number;
    };

/**
 * Pure deterministic evaluator for closed kick-poll outcomes.
 * Re-checks I2 immunity fresh before quorum/dry-run/rate-limit gates so targets
 * promoted mid-poll or unverified due to unavailable admin metadata are never kicked.
 */
export function evaluateKickPollOutcome(
  input: EvaluateKickPollOutcomeInput
): KickPollOutcomeDecision {
  const totalVotes = input.kickVotes + input.keepVotes;

  // I1 defense-in-depth: fail closed if the group or kick-poll feature was disabled mid-poll.
  if (!input.groupConfig.enabled) {
    return {
      action: 'keep',
      reason: 'group_disabled',
      kickVotes: input.kickVotes,
      keepVotes: input.keepVotes,
      totalVotes,
    };
  }
  if (!input.groupConfig.kickPoll.enabled) {
    return {
      action: 'keep',
      reason: 'kick_poll_disabled',
      kickVotes: input.kickVotes,
      keepVotes: input.keepVotes,
      totalVotes,
    };
  }

  const immunity = evaluateSenderImmunity({
    senderJid: input.targetJid,
    senderAliases: input.targetAliases,
    fromMe: input.targetFromMe ?? false,
    ownJids: input.ownJids,
    exemptSenders: input.groupConfig.exemptSenders,
    adminState: input.adminState,
  });

  if (input.adminState.status !== 'ready' || immunity.immune) {
    return {
      action: 'cancel_immune',
      reason:
        input.adminState.status !== 'ready'
          ? 'admin_metadata_unavailable'
          : (immunity.reason ?? 'admin_metadata_unavailable'),
    };
  }

  if (totalVotes < input.groupConfig.kickPoll.minTotalVotes) {
    return {
      action: 'keep',
      reason: 'below_quorum',
      kickVotes: input.kickVotes,
      keepVotes: input.keepVotes,
      totalVotes,
    };
  }

  if (input.kickVotes <= input.keepVotes) {
    return {
      action: 'keep',
      reason: 'keep_or_tie',
      kickVotes: input.kickVotes,
      keepVotes: input.keepVotes,
      totalVotes,
    };
  }

  if (input.globalAuditMode) {
    return {
      action: 'dry_run_kick',
      reason: 'global_audit_mode',
      kickVotes: input.kickVotes,
      keepVotes: input.keepVotes,
      totalVotes,
    };
  }

  if (input.groupDryRun) {
    return {
      action: 'dry_run_kick',
      reason: 'group_dry_run',
      kickVotes: input.kickVotes,
      keepVotes: input.keepVotes,
      totalVotes,
    };
  }

  const rateResult = input.kickRateLimiter.consume(
    input.groupConfig.groupJid,
    input.now ?? Date.now(),
    input.groupConfig.kickPoll.maxKicksPerHour
  );
  if (!rateResult.allowed) {
    return {
      action: 'rate_limited',
      currentCount: rateResult.count,
      limitPerHour: rateResult.limit,
      kickVotes: input.kickVotes,
      keepVotes: input.keepVotes,
      totalVotes,
    };
  }

  return {
    action: 'kick',
    deleteOriginalVideo: input.groupConfig.kickPoll.deleteVideoOnKick,
    kickVotes: input.kickVotes,
    keepVotes: input.keepVotes,
    totalVotes,
  };
}
