import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { GroupAdminSnapshot } from '../src/channels/types.js';
import { DEFAULT_KICK_POLL_CONFIG, type GroupConfig } from '../src/config/groups.js';
import {
  classifyPollVote,
  computePollOptionHash,
  evaluateKickPollOutcome,
  evaluateKickPollTrigger,
  isReporterAdminOrOwner,
  KICK_POLL_OPTION_KEEP,
  KICK_POLL_OPTION_KICK,
  KICK_RATE_LIMIT_WINDOW_MS,
  type EvaluateKickPollTriggerInput,
} from '../src/core/kick-poll.js';
import { SlidingWindowRateLimiter } from '../src/core/policy.js';

const BOT_PN = '6280000000000@s.whatsapp.net';
const OWNER_PN = '6280000000001@s.whatsapp.net';
const ADMIN_PN = '6280000000002@s.whatsapp.net';
const EXEMPT_PN = '6280000000009@s.whatsapp.net';
const REPORTER_1 = '6280000000011@s.whatsapp.net';
const REPORTER_2 = '6280000000012@s.whatsapp.net';
const TARGET_PN = '6280000000055@s.whatsapp.net';
const TARGET_LID = '555555@lid';

const ownJids = new Set([BOT_PN]);

const readyAdmins: GroupAdminSnapshot = {
  status: 'ready',
  ownerJids: new Set([OWNER_PN]),
  adminJids: new Set([ADMIN_PN]),
  fetchedAt: 100_000,
};

const unavailableAdmins: GroupAdminSnapshot = {
  status: 'unavailable',
  reason: 'network_error',
};

const baseGroup: GroupConfig = {
  id: 'group-1',
  groupJid: '120363000000000001@g.us',
  displayName: 'Test Group',
  enabled: true,
  dryRun: false,
  rules: {
    blockViewOnce: true,
    blockPtvVideoNote: true,
    blockAudioMessages: false,
    blockShortVideoWithAudioSec: 0,
    blockAudioStickers: true,
    auditUnknownStickers: false,
  },
  kickPoll: { ...DEFAULT_KICK_POLL_CONFIG },
  exemptAdmins: true,
  exemptSenders: [EXEMPT_PN],
  strikeThreshold: 3,
};

const NOW = 1_000_000;

function makeTriggerInput(
  overrides: Partial<EvaluateKickPollTriggerInput> = {}
): EvaluateKickPollTriggerInput {
  return {
    groupConfig: baseGroup,
    globalPaused: false,
    groupPaused: false,
    ownJids,
    mentionedJids: [BOT_PN],
    quotedTarget: {
      targetJid: TARGET_PN,
      targetAliases: [TARGET_LID],
      fromMe: false,
      messageId: 'vid-1',
      timestamp: NOW - 60_000,
      payload: {
        kind: 'video',
        isViewOnce: false,
        isGifPlayback: false,
      },
    },
    reporterJid: REPORTER_1,
    reporterFromMe: false,
    adminState: readyAdmins,
    hasPollForTargetMessage: false,
    hasActivePollForTarget: false,
    existingReporters: new Set(),
    now: NOW,
    ...overrides,
  };
}

describe('kick-poll constants and helpers', () => {
  it('computes SHA-256 base64 option hashes matching WhatsApp poll hashing', () => {
    expect(KICK_POLL_OPTION_KICK).toBe('Keluarkan');
    expect(KICK_POLL_OPTION_KEEP).toBe('Pertahankan');
    expect(KICK_RATE_LIMIT_WINDOW_MS).toBe(3_600_000);

    const expectedKick = createHash('sha256').update('Keluarkan').digest('base64');
    const expectedKeep = createHash('sha256').update('Pertahankan').digest('base64');
    expect(computePollOptionHash(KICK_POLL_OPTION_KICK)).toBe(expectedKick);
    expect(computePollOptionHash(KICK_POLL_OPTION_KEEP)).toBe(expectedKeep);
    expect(expectedKick).not.toBe(expectedKeep);
  });

  it('checks isReporterAdminOrOwner strictly when admin metadata is ready', () => {
    expect(
      isReporterAdminOrOwner(OWNER_PN, undefined, false, ownJids, readyAdmins)
    ).toBe(true);
    expect(
      isReporterAdminOrOwner('6280000000002:4@s.whatsapp.net', undefined, false, ownJids, readyAdmins)
    ).toBe(true);
    expect(
      isReporterAdminOrOwner('999@lid', [ADMIN_PN], false, ownJids, readyAdmins)
    ).toBe(true);
    expect(
      isReporterAdminOrOwner(BOT_PN, undefined, false, ownJids, readyAdmins)
    ).toBe(true);
    expect(
      isReporterAdminOrOwner(REPORTER_1, undefined, true, ownJids, readyAdmins)
    ).toBe(true);

    // Exempt sender is NOT an admin/owner.
    expect(
      isReporterAdminOrOwner(EXEMPT_PN, undefined, false, ownJids, readyAdmins)
    ).toBe(false);
    expect(
      isReporterAdminOrOwner(REPORTER_1, undefined, false, ownJids, readyAdmins)
    ).toBe(false);

    // Fail closed when admin metadata is unavailable (even for owner/admin/bot).
    expect(
      isReporterAdminOrOwner(OWNER_PN, undefined, false, ownJids, unavailableAdmins)
    ).toBe(false);
    expect(
      isReporterAdminOrOwner(ADMIN_PN, undefined, true, ownJids, unavailableAdmins)
    ).toBe(false);
  });
});

describe('evaluateKickPollTrigger (Lapis A & I2)', () => {
  it('rejects disabled group, disabled kickPoll, and paused states', () => {
    expect(evaluateKickPollTrigger(makeTriggerInput({ groupConfig: undefined }))).toEqual({
      action: 'reject',
      reason: 'group_not_whitelisted_or_disabled',
    });
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({ groupConfig: { ...baseGroup, enabled: false } })
      )
    ).toEqual({ action: 'reject', reason: 'group_not_whitelisted_or_disabled' });
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          groupConfig: { ...baseGroup, kickPoll: { ...baseGroup.kickPoll, enabled: false } },
        })
      )
    ).toEqual({ action: 'reject', reason: 'kick_poll_disabled' });
    expect(evaluateKickPollTrigger(makeTriggerInput({ globalPaused: true }))).toEqual({
      action: 'reject',
      reason: 'paused',
    });
    expect(evaluateKickPollTrigger(makeTriggerInput({ groupPaused: true }))).toEqual({
      action: 'reject',
      reason: 'paused',
    });
  });

  it('rejects when bot is not mentioned and accepts device-suffixed mention', () => {
    expect(evaluateKickPollTrigger(makeTriggerInput({ mentionedJids: [REPORTER_2] }))).toEqual({
      action: 'reject',
      reason: 'bot_not_mentioned',
    });
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({ mentionedJids: ['6280000000000:7@s.whatsapp.net'] })
      )
    ).toMatchObject({ action: 'record_report', currentReporters: 1, requiredReporters: 2 });
  });

  it('rejects missing quoted target, view once, gif, and non video/audio kinds', () => {
    expect(evaluateKickPollTrigger(makeTriggerInput({ quotedTarget: undefined }))).toEqual({
      action: 'reject',
      reason: 'no_quoted_target',
    });

    const baseTarget = makeTriggerInput().quotedTarget!;
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          quotedTarget: {
            ...baseTarget,
            payload: { kind: 'video', isViewOnce: true, isGifPlayback: false },
          },
        })
      )
    ).toEqual({ action: 'reject', reason: 'unsupported_media_kind' });

    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          quotedTarget: {
            ...baseTarget,
            payload: { kind: 'video', isViewOnce: false, isGifPlayback: true },
          },
        })
      )
    ).toEqual({ action: 'reject', reason: 'unsupported_media_kind' });

    for (const kind of ['text', 'image', 'sticker', 'ptv', 'document', 'unknown'] as const) {
      expect(
        evaluateKickPollTrigger(
          makeTriggerInput({
            quotedTarget: {
              ...baseTarget,
              payload: { kind, isViewOnce: false, isGifPlayback: false },
            },
          })
        )
      ).toEqual({ action: 'reject', reason: 'unsupported_media_kind' });
    }

    // Audio is supported.
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          quotedTarget: {
            ...baseTarget,
            payload: { kind: 'audio', isViewOnce: false, isGifPlayback: false },
          },
        })
      )
    ).toMatchObject({ action: 'record_report', currentReporters: 1 });
  });

  it('rejects unknown or too-old target message timestamp', () => {
    const baseTarget = makeTriggerInput().quotedTarget!;
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({ quotedTarget: { ...baseTarget, timestamp: undefined } })
      )
    ).toEqual({ action: 'reject', reason: 'message_too_old_or_unknown' });

    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          quotedTarget: {
            ...baseTarget,
            timestamp: NOW - baseGroup.kickPoll.maxMessageAgeSeconds * 1000 - 1,
          },
        })
      )
    ).toEqual({ action: 'reject', reason: 'message_too_old_or_unknown' });
  });

  it('rejects self-report via primary JID or alias', () => {
    expect(evaluateKickPollTrigger(makeTriggerInput({ reporterJid: TARGET_PN }))).toEqual({
      action: 'reject',
      reason: 'self_report',
    });
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({ reporterJid: '999@lid', reporterAliases: ['555555:2@lid'] })
      )
    ).toEqual({ action: 'reject', reason: 'self_report' });
  });

  it('enforces strict I2 immunity on trigger (owner, admin, bot, exempt, unavailable)', () => {
    const baseTarget = makeTriggerInput().quotedTarget!;

    expect(
      evaluateKickPollTrigger(makeTriggerInput({ adminState: unavailableAdmins }))
    ).toEqual({
      action: 'reject_admin_unavailable',
      reason: 'admin_metadata_unavailable',
    });

    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({ quotedTarget: { ...baseTarget, targetJid: OWNER_PN, targetAliases: [] } })
      )
    ).toEqual({ action: 'reject_target_immune', reason: 'group_owner' });

    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({ quotedTarget: { ...baseTarget, targetJid: ADMIN_PN, targetAliases: [] } })
      )
    ).toEqual({ action: 'reject_target_immune', reason: 'group_admin' });

    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          quotedTarget: { ...baseTarget, targetJid: BOT_PN, targetAliases: [], fromMe: true },
        })
      )
    ).toEqual({ action: 'reject_target_immune', reason: 'bot_self' });

    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({ quotedTarget: { ...baseTarget, targetJid: EXEMPT_PN, targetAliases: [] } })
      )
    ).toEqual({ action: 'reject_target_immune', reason: 'exempt_sender' });
  });

  it('rejects duplicate poll for same message or active poll for same target', () => {
    expect(
      evaluateKickPollTrigger(makeTriggerInput({ hasPollForTargetMessage: true }))
    ).toEqual({
      action: 'reject_duplicate_poll',
      reason: 'target_message_already_polled',
    });
    expect(
      evaluateKickPollTrigger(makeTriggerInput({ hasActivePollForTarget: true }))
    ).toEqual({
      action: 'reject_duplicate_poll',
      reason: 'target_already_has_active_poll',
    });
  });

  it('enforces reporter cooldown for non-admins and exempts admins', () => {
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          reporterJid: REPORTER_1,
          reporterLastTriggeredAt: NOW - 10_000,
        })
      )
    ).toEqual({
      action: 'reject_reporter_cooldown',
      reason: 'reporter_on_cooldown',
    });

    // After cooldown window expires, reporter is allowed again.
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          reporterJid: REPORTER_1,
          reporterLastTriggeredAt: NOW - baseGroup.kickPoll.reporterCooldownSeconds * 1000,
        })
      )
    ).toMatchObject({ action: 'record_report', currentReporters: 1 });

    // Admin is exempt from cooldown.
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          reporterJid: ADMIN_PN,
          reporterLastTriggeredAt: NOW - 1_000,
        })
      )
    ).toEqual({
      action: 'open_poll',
      trigger: 'admin_single_trigger',
      currentReporters: 1,
      requiredReporters: 2,
      isReporterAdmin: true,
    });
  });

  it('supports 1/2 -> 2/2 reporter flow without double-counting same reporter', () => {
    const first = evaluateKickPollTrigger(makeTriggerInput({ reporterJid: REPORTER_1 }));
    expect(first).toEqual({
      action: 'record_report',
      currentReporters: 1,
      requiredReporters: 2,
      isReporterAdmin: false,
    });

    const repeat = evaluateKickPollTrigger(
      makeTriggerInput({
        reporterJid: '6280000000011:3@s.whatsapp.net',
        existingReporters: new Set([REPORTER_1]),
      })
    );
    expect(repeat).toEqual({
      action: 'record_report',
      currentReporters: 1,
      requiredReporters: 2,
      isReporterAdmin: false,
    });

    const second = evaluateKickPollTrigger(
      makeTriggerInput({
        reporterJid: REPORTER_2,
        existingReporters: new Set([REPORTER_1]),
      })
    );
    expect(second).toEqual({
      action: 'open_poll',
      trigger: 'reporter_threshold',
      currentReporters: 2,
      requiredReporters: 2,
      isReporterAdmin: false,
    });
  });

  it('respects adminSingleTrigger flag', () => {
    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          reporterJid: ADMIN_PN,
          groupConfig: {
            ...baseGroup,
            kickPoll: { ...baseGroup.kickPoll, adminSingleTrigger: true },
          },
        })
      )
    ).toEqual({
      action: 'open_poll',
      trigger: 'admin_single_trigger',
      currentReporters: 1,
      requiredReporters: 2,
      isReporterAdmin: true,
    });

    expect(
      evaluateKickPollTrigger(
        makeTriggerInput({
          reporterJid: ADMIN_PN,
          groupConfig: {
            ...baseGroup,
            kickPoll: { ...baseGroup.kickPoll, adminSingleTrigger: false },
          },
        })
      )
    ).toEqual({
      action: 'record_report',
      currentReporters: 1,
      requiredReporters: 2,
      isReporterAdmin: true,
    });
  });
});

describe('classifyPollVote', () => {
  const kickHash = computePollOptionHash(KICK_POLL_OPTION_KICK);
  const keepHash = computePollOptionHash(KICK_POLL_OPTION_KEEP);

  it('classifies single option votes and maps empty/dual/unknown to none', () => {
    expect(classifyPollVote([kickHash], kickHash, keepHash)).toBe('kick');
    expect(classifyPollVote([keepHash], kickHash, keepHash)).toBe('keep');
    expect(classifyPollVote([], kickHash, keepHash)).toBe('none');
    expect(classifyPollVote([kickHash, keepHash], kickHash, keepHash)).toBe('none');
    expect(classifyPollVote(['unknown-hash'], kickHash, keepHash)).toBe('none');
  });
});

describe('evaluateKickPollOutcome (I2, quorum, dry-run, rate-limit)', () => {
  it('cancels if target became immune mid-poll or admin metadata is unavailable', () => {
    const limiter = new SlidingWindowRateLimiter(3, KICK_RATE_LIMIT_WINDOW_MS);

    expect(
      evaluateKickPollOutcome({
        groupConfig: baseGroup,
        globalAuditMode: false,
        groupDryRun: false,
        targetJid: TARGET_PN,
        ownJids,
        adminState: {
          status: 'ready',
          ownerJids: new Set([OWNER_PN]),
          adminJids: new Set([ADMIN_PN, TARGET_PN]),
          fetchedAt: NOW,
        },
        kickVotes: 5,
        keepVotes: 0,
        kickRateLimiter: limiter,
        now: NOW,
      })
    ).toEqual({ action: 'cancel_immune', reason: 'group_admin' });

    expect(
      evaluateKickPollOutcome({
        groupConfig: baseGroup,
        globalAuditMode: false,
        groupDryRun: false,
        targetJid: TARGET_PN,
        ownJids,
        adminState: unavailableAdmins,
        kickVotes: 5,
        keepVotes: 0,
        kickRateLimiter: limiter,
        now: NOW,
      })
    ).toEqual({ action: 'cancel_immune', reason: 'admin_metadata_unavailable' });

    // Immune/unavailable cancellations must not consume rate-limit budget.
    expect(limiter.getCount(baseGroup.groupJid, NOW)).toBe(0);
  });

  it('evaluates vote outcome matrix (3v2 kick, 2v3 keep, 3v3 tie, 4v0 under-quorum, 5v0 kick)', () => {
    const limiter = new SlidingWindowRateLimiter(3, KICK_RATE_LIMIT_WINDOW_MS);
    const common = {
      groupConfig: baseGroup,
      globalAuditMode: false,
      groupDryRun: false,
      targetJid: TARGET_PN,
      ownJids,
      adminState: readyAdmins,
      kickRateLimiter: limiter,
      now: NOW,
    };

    expect(evaluateKickPollOutcome({ ...common, kickVotes: 3, keepVotes: 2 })).toEqual({
      action: 'kick',
      deleteOriginalVideo: true,
      kickVotes: 3,
      keepVotes: 2,
      totalVotes: 5,
    });

    expect(evaluateKickPollOutcome({ ...common, kickVotes: 2, keepVotes: 3 })).toEqual({
      action: 'keep',
      reason: 'keep_or_tie',
      kickVotes: 2,
      keepVotes: 3,
      totalVotes: 5,
    });

    expect(evaluateKickPollOutcome({ ...common, kickVotes: 3, keepVotes: 3 })).toEqual({
      action: 'keep',
      reason: 'keep_or_tie',
      kickVotes: 3,
      keepVotes: 3,
      totalVotes: 6,
    });

    expect(evaluateKickPollOutcome({ ...common, kickVotes: 4, keepVotes: 0 })).toEqual({
      action: 'keep',
      reason: 'below_quorum',
      kickVotes: 4,
      keepVotes: 0,
      totalVotes: 4,
    });

    expect(
      evaluateKickPollOutcome({
        ...common,
        groupConfig: {
          ...baseGroup,
          kickPoll: { ...baseGroup.kickPoll, deleteVideoOnKick: false },
        },
        kickVotes: 5,
        keepVotes: 0,
      })
    ).toEqual({
      action: 'kick',
      deleteOriginalVideo: false,
      kickVotes: 5,
      keepVotes: 0,
      totalVotes: 5,
    });
  });

  it('returns dry_run_kick on global audit mode or group dry-run without consuming rate limit', () => {
    const limiter = new SlidingWindowRateLimiter(3, KICK_RATE_LIMIT_WINDOW_MS);

    expect(
      evaluateKickPollOutcome({
        groupConfig: baseGroup,
        globalAuditMode: true,
        groupDryRun: false,
        targetJid: TARGET_PN,
        ownJids,
        adminState: readyAdmins,
        kickVotes: 5,
        keepVotes: 0,
        kickRateLimiter: limiter,
        now: NOW,
      })
    ).toEqual({
      action: 'dry_run_kick',
      reason: 'global_audit_mode',
      kickVotes: 5,
      keepVotes: 0,
      totalVotes: 5,
    });

    expect(
      evaluateKickPollOutcome({
        groupConfig: baseGroup,
        globalAuditMode: false,
        groupDryRun: true,
        targetJid: TARGET_PN,
        ownJids,
        adminState: readyAdmins,
        kickVotes: 5,
        keepVotes: 0,
        kickRateLimiter: limiter,
        now: NOW,
      })
    ).toEqual({
      action: 'dry_run_kick',
      reason: 'group_dry_run',
      kickVotes: 5,
      keepVotes: 0,
      totalVotes: 5,
    });

    expect(limiter.getCount(baseGroup.groupJid, NOW)).toBe(0);
  });

  it('enforces per-group maxKicksPerHour override on a shared rate limiter and recovers after window (M2)', () => {
    // Shared limiter has default limit 10, while group config sets maxKicksPerHour = 2.
    const sharedLimiter = new SlidingWindowRateLimiter(10, KICK_RATE_LIMIT_WINDOW_MS);
    const otherGroup: GroupConfig = {
      ...baseGroup,
      id: 'group-2',
      groupJid: '120363000000000002@g.us',
      kickPoll: { ...baseGroup.kickPoll, maxKicksPerHour: 1 },
    };
    const common = {
      groupConfig: { ...baseGroup, kickPoll: { ...baseGroup.kickPoll, maxKicksPerHour: 2 } },
      globalAuditMode: false,
      groupDryRun: false,
      targetJid: TARGET_PN,
      ownJids,
      adminState: readyAdmins,
      kickVotes: 5,
      keepVotes: 0,
      kickRateLimiter: sharedLimiter,
    };

    expect(evaluateKickPollOutcome({ ...common, now: NOW }).action).toBe('kick');
    expect(evaluateKickPollOutcome({ ...common, now: NOW + 1_000 }).action).toBe('kick');
    expect(evaluateKickPollOutcome({ ...common, now: NOW + 2_000 })).toEqual({
      action: 'rate_limited',
      currentCount: 2,
      limitPerHour: 2,
      kickVotes: 5,
      keepVotes: 0,
      totalVotes: 5,
    });

    // Separate group enforces its own limitOverride = 1 independently.
    expect(
      evaluateKickPollOutcome({ ...common, groupConfig: otherGroup, now: NOW + 2_000 }).action
    ).toBe('kick');
    expect(
      evaluateKickPollOutcome({ ...common, groupConfig: otherGroup, now: NOW + 2_500 })
    ).toEqual({
      action: 'rate_limited',
      currentCount: 1,
      limitPerHour: 1,
      kickVotes: 5,
      keepVotes: 0,
      totalVotes: 5,
    });

    // Invalid limitOverride fails fast.
    expect(() => sharedLimiter.canConsume(baseGroup.groupJid, NOW, 0)).toThrow(RangeError);
    expect(() => sharedLimiter.consume(baseGroup.groupJid, NOW, 1.5)).toThrow(RangeError);

    // After 1 hour window passes, kicks are allowed again.
    expect(
      evaluateKickPollOutcome({ ...common, now: NOW + KICK_RATE_LIMIT_WINDOW_MS + 1 }).action
    ).toBe('kick');
  });

  it('fails closed (returns keep) when group or kickPoll is disabled mid-poll (L2)', () => {
    const limiter = new SlidingWindowRateLimiter(3, KICK_RATE_LIMIT_WINDOW_MS);

    expect(
      evaluateKickPollOutcome({
        groupConfig: { ...baseGroup, enabled: false },
        globalAuditMode: false,
        groupDryRun: false,
        targetJid: TARGET_PN,
        ownJids,
        adminState: readyAdmins,
        kickVotes: 5,
        keepVotes: 0,
        kickRateLimiter: limiter,
        now: NOW,
      })
    ).toEqual({
      action: 'keep',
      reason: 'group_disabled',
      kickVotes: 5,
      keepVotes: 0,
      totalVotes: 5,
    });

    expect(
      evaluateKickPollOutcome({
        groupConfig: {
          ...baseGroup,
          kickPoll: { ...baseGroup.kickPoll, enabled: false },
        },
        globalAuditMode: false,
        groupDryRun: false,
        targetJid: TARGET_PN,
        ownJids,
        adminState: readyAdmins,
        kickVotes: 5,
        keepVotes: 0,
        kickRateLimiter: limiter,
        now: NOW,
      })
    ).toEqual({
      action: 'keep',
      reason: 'kick_poll_disabled',
      kickVotes: 5,
      keepVotes: 0,
      totalVotes: 5,
    });

    expect(limiter.getCount(baseGroup.groupJid, NOW)).toBe(0);
  });
});
