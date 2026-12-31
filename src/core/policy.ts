import type { GroupAdminSnapshot, InspectedPayload } from '../channels/types.js';
import { BoundedFifoMap, stripDeviceSuffix } from '../channels/whatsapp/jid.js';
import type { GroupConfig, GroupRulesConfig } from '../config/groups.js';

export type ModerationRule =
  | 'view_once'
  | 'ptv_video_note'
  | 'audio_sticker'
  | 'audio_message'
  | 'short_video_with_audio';

export type ImmunityReason =
  | 'bot_self'
  | 'exempt_sender'
  | 'group_owner'
  | 'group_admin'
  | 'admin_metadata_unavailable';

export type PolicyDecision =
  | {
      action: 'ignore';
      reason: 'not_whitelisted_or_disabled' | 'paused' | 'protocol_or_bot_revoke' | 'no_rule_matched';
    }
  | {
      action: 'audit_only';
      reason: 'unknown_sticker_audit' | 'audit_mode_media' | 'audit_mode_unknown';
    }
  | {
      action: 'skip_immune';
      rule: ModerationRule;
      reason: Exclude<ImmunityReason, 'admin_metadata_unavailable'>;
    }
  | {
      action: 'skip_admin_unavailable';
      rule: ModerationRule;
      reason: 'admin_metadata_unavailable';
    }
  | {
      action: 'dry_run';
      rule: ModerationRule;
      reason: 'global_audit_mode' | 'group_dry_run';
    }
  | {
      action: 'rate_limited';
      rule: ModerationRule;
      currentCount: number;
      limitPerMin: number;
    }
  | {
      action: 'delete';
      rule: ModerationRule;
      applyStrike: true;
    };

export const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_RATE_LIMIT_GROUPS = 500;

/**
 * Per-group sliding-window rate limiter enforcing invariant I3 and bounded memory (I5).
 */
export class SlidingWindowRateLimiter {
  private readonly buckets: BoundedFifoMap<string, number[]>;

  constructor(
    private readonly limitPerWindow: number,
    private readonly windowMs = RATE_LIMIT_WINDOW_MS,
    maxGroups = MAX_RATE_LIMIT_GROUPS
  ) {
    if (!Number.isInteger(limitPerWindow) || limitPerWindow < 1) {
      throw new RangeError('SlidingWindowRateLimiter limitPerWindow must be >= 1');
    }
    this.buckets = new BoundedFifoMap(maxGroups);
  }

  private prune(groupJid: string, now: number): number[] {
    const clean = stripDeviceSuffix(groupJid);
    const cutoff = now - this.windowMs;
    const existing = this.buckets.get(clean) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length !== existing.length) {
      this.buckets.set(clean, active);
    }
    return active;
  }

  private resolveLimit(limitOverride?: number): number {
    if (limitOverride === undefined) {
      return this.limitPerWindow;
    }
    if (!Number.isInteger(limitOverride) || limitOverride < 1) {
      throw new RangeError('SlidingWindowRateLimiter limitOverride must be >= 1');
    }
    return limitOverride;
  }

  getCount(groupJid: string, now = Date.now()): number {
    return this.prune(groupJid, now).length;
  }

  canConsume(groupJid: string, now = Date.now(), limitOverride?: number): boolean {
    const limit = this.resolveLimit(limitOverride);
    return this.prune(groupJid, now).length < limit;
  }

  consume(
    groupJid: string,
    now = Date.now(),
    limitOverride?: number
  ): { allowed: boolean; count: number; limit: number } {
    const limit = this.resolveLimit(limitOverride);
    const clean = stripDeviceSuffix(groupJid);
    const active = this.prune(clean, now);
    if (active.length >= limit) {
      return { allowed: false, count: active.length, limit };
    }
    active.push(now);
    this.buckets.set(clean, active);
    return { allowed: true, count: active.length, limit };
  }

  reset(groupJid?: string): void {
    if (!groupJid) {
      this.buckets.clear();
      return;
    }
    this.buckets.delete(stripDeviceSuffix(groupJid));
  }
}

export interface EvaluateSenderImmunityInput {
  senderJid: string;
  senderAliases?: readonly string[];
  fromMe: boolean;
  ownJids: ReadonlySet<string>;
  exemptSenders: readonly string[];
  adminState: GroupAdminSnapshot;
}

export function evaluateSenderImmunity(
  input: EvaluateSenderImmunityInput
): { immune: boolean; reason?: ImmunityReason } {
  if (input.fromMe) {
    return { immune: true, reason: 'bot_self' };
  }

  const candidateSet = new Set<string>();
  const primary = stripDeviceSuffix(input.senderJid);
  if (primary && primary !== 'unknown' && primary.includes('@')) {
    candidateSet.add(primary);
  }
  for (const alias of input.senderAliases ?? []) {
    const clean = stripDeviceSuffix(alias);
    if (clean && clean !== 'unknown' && clean.includes('@')) {
      candidateSet.add(clean);
    }
  }

  // I2 fail-closed: unknown or malformed sender JID must never be deleted or struck.
  if (candidateSet.size === 0) {
    return { immune: true, reason: 'admin_metadata_unavailable' };
  }

  for (const own of input.ownJids) {
    if (candidateSet.has(stripDeviceSuffix(own))) {
      return { immune: true, reason: 'bot_self' };
    }
  }

  for (const exempt of input.exemptSenders) {
    if (candidateSet.has(stripDeviceSuffix(exempt))) {
      return { immune: true, reason: 'exempt_sender' };
    }
  }

  // I2 fail-closed: when group admin metadata is unavailable or uncertain, never delete or strike.
  if (input.adminState.status !== 'ready') {
    return { immune: true, reason: 'admin_metadata_unavailable' };
  }

  for (const owner of input.adminState.ownerJids) {
    if (candidateSet.has(stripDeviceSuffix(owner))) {
      return { immune: true, reason: 'group_owner' };
    }
  }

  for (const admin of input.adminState.adminJids) {
    if (candidateSet.has(stripDeviceSuffix(admin))) {
      return { immune: true, reason: 'group_admin' };
    }
  }

  return { immune: false };
}

export function matchModerationRule(
  payload: InspectedPayload,
  rules: GroupRulesConfig
): ModerationRule | undefined {
  if (rules.blockViewOnce && payload.isViewOnce) {
    return 'view_once';
  }
  if (rules.blockPtvVideoNote && payload.isPtvVideoNote) {
    return 'ptv_video_note';
  }
  if (rules.blockAudioStickers && payload.isSticker && payload.hasAudioStickerIndicator) {
    return 'audio_sticker';
  }
  if (rules.blockAudioMessages && payload.isAudioMessage) {
    return 'audio_message';
  }
  if (
    rules.blockShortVideoWithAudioSec > 0 &&
    payload.kind === 'video' &&
    !payload.isGifPlayback &&
    payload.durationSeconds !== undefined &&
    payload.durationSeconds > 0 &&
    payload.durationSeconds <= rules.blockShortVideoWithAudioSec
  ) {
    return 'short_video_with_audio';
  }
  return undefined;
}

export function shouldAuditPayload(
  payload: InspectedPayload,
  rules: GroupRulesConfig,
  globalAuditMode: boolean
): 'unknown_sticker_audit' | 'audit_mode_media' | 'audit_mode_unknown' | undefined {
  if (rules.auditUnknownStickers && payload.isSticker && !payload.hasAudioStickerIndicator) {
    return 'unknown_sticker_audit';
  }
  if (globalAuditMode && payload.hasMedia) {
    return 'audit_mode_media';
  }
  if (
    globalAuditMode &&
    payload.kind === 'unknown' &&
    (payload.topLevelKeys.length > 0 || payload.wrapperChain.length > 0)
  ) {
    return 'audit_mode_unknown';
  }
  return undefined;
}

export interface EvaluatePolicyInput {
  groupConfig: GroupConfig | undefined;
  groupPaused: boolean;
  globalPaused: boolean;
  globalAuditMode: boolean;
  groupDryRun: boolean;
  isBotRevoked: boolean;
  senderJid: string;
  senderAliases?: readonly string[];
  fromMe: boolean;
  ownJids: ReadonlySet<string>;
  payload: InspectedPayload;
  adminState: GroupAdminSnapshot;
  rateLimiter: SlidingWindowRateLimiter;
  now?: number;
}

/**
 * Pure deterministic policy evaluator implementing invariants I1–I4.
 */
export function evaluatePolicy(input: EvaluatePolicyInput): PolicyDecision {
  const { groupConfig, payload } = input;

  // I1: Strict group whitelist gate.
  if (!groupConfig || !groupConfig.enabled) {
    return { action: 'ignore', reason: 'not_whitelisted_or_disabled' };
  }

  // I3: Non-recursion guard for protocol revoke events and bot-revoked messages.
  if (payload.isProtocolRevoke || input.isBotRevoked) {
    return { action: 'ignore', reason: 'protocol_or_bot_revoke' };
  }

  if (input.globalPaused || input.groupPaused) {
    return { action: 'ignore', reason: 'paused' };
  }

  const matchedRule = matchModerationRule(payload, groupConfig.rules);
  if (!matchedRule) {
    const auditReason = shouldAuditPayload(payload, groupConfig.rules, input.globalAuditMode);
    if (auditReason) {
      return { action: 'audit_only', reason: auditReason };
    }
    return { action: 'ignore', reason: 'no_rule_matched' };
  }

  // I2: Admin/owner/self/exempt immunity (fail-closed when metadata unavailable or sender unknown).
  const immunity = evaluateSenderImmunity({
    senderJid: input.senderJid,
    senderAliases: input.senderAliases,
    fromMe: input.fromMe,
    ownJids: input.ownJids,
    exemptSenders: groupConfig.exemptSenders,
    adminState: input.adminState,
  });

  if (immunity.immune) {
    if (immunity.reason === 'admin_metadata_unavailable') {
      return {
        action: 'skip_admin_unavailable',
        rule: matchedRule,
        reason: 'admin_metadata_unavailable',
      };
    }
    return {
      action: 'skip_immune',
      rule: matchedRule,
      reason: immunity.reason ?? 'bot_self',
    };
  }

  // I4: Global AUDIT_MODE or per-group dryRun never deletes or applies strikes.
  if (input.globalAuditMode) {
    return { action: 'dry_run', rule: matchedRule, reason: 'global_audit_mode' };
  }
  if (input.groupDryRun) {
    return { action: 'dry_run', rule: matchedRule, reason: 'group_dry_run' };
  }

  // I3: Per-group sliding-window rate limit.
  const rateResult = input.rateLimiter.consume(groupConfig.groupJid, input.now ?? Date.now());
  if (!rateResult.allowed) {
    return {
      action: 'rate_limited',
      rule: matchedRule,
      currentCount: rateResult.count,
      limitPerMin: rateResult.limit,
    };
  }

  return {
    action: 'delete',
    rule: matchedRule,
    applyStrike: true,
  };
}
