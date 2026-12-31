import { describe, expect, it } from 'vitest';
import type { GroupAdminSnapshot, InspectedPayload } from '../src/channels/types.js';
import { DEFAULT_KICK_POLL_CONFIG, type GroupConfig } from '../src/config/groups.js';
import {
  evaluatePolicy,
  evaluateSenderImmunity,
  matchModerationRule,
  SlidingWindowRateLimiter,
} from '../src/core/policy.js';

const groupConfig: GroupConfig = {
  id: 'group-1',
  groupJid: '120363000000000001@g.us',
  displayName: 'Test Group',
  enabled: true,
  dryRun: false,
  rules: {
    blockViewOnce: true,
    blockPtvVideoNote: true,
    blockAudioMessages: false,
    blockShortVideoWithAudioSec: 5,
    blockAudioStickers: true,
    auditUnknownStickers: true,
  },
  kickPoll: DEFAULT_KICK_POLL_CONFIG,
  exemptAdmins: true,
  exemptSenders: ['6280000000009@s.whatsapp.net'],
  strikeThreshold: 3,
};

const basePayload: InspectedPayload = {
  kind: 'text',
  hasMedia: false,
  topLevelKeys: ['conversation'],
  wrapperChain: [],
  isViewOnce: false,
  isPtvVideoNote: false,
  isAudioMessage: false,
  audioPtt: false,
  isSticker: false,
  isAnimatedSticker: false,
  isLottieSticker: false,
  isAvatarSticker: false,
  isAiSticker: false,
  hasAudioStickerIndicator: false,
  isGifPlayback: false,
  hasCaption: false,
  isProtocolRevoke: false,
};

const readyAdmins: GroupAdminSnapshot = {
  status: 'ready',
  ownerJids: new Set(['6280000000001@s.whatsapp.net']),
  adminJids: new Set(['6280000000002@s.whatsapp.net', '1234567890@lid']),
  fetchedAt: 1000,
};

describe('evaluateSenderImmunity (I2)', () => {
  it('protects bot self, exempt senders, owner, and admins with device normalization', () => {
    const ownJids = new Set(['6280000000000@s.whatsapp.net']);
    expect(
      evaluateSenderImmunity({
        senderJid: '6280000000003@s.whatsapp.net',
        fromMe: true,
        ownJids,
        exemptSenders: [],
        adminState: readyAdmins,
      })
    ).toEqual({ immune: true, reason: 'bot_self' });

    expect(
      evaluateSenderImmunity({
        senderJid: '6280000000001:4@s.whatsapp.net',
        fromMe: false,
        ownJids,
        exemptSenders: [],
        adminState: readyAdmins,
      })
    ).toEqual({ immune: true, reason: 'group_owner' });

    expect(
      evaluateSenderImmunity({
        senderJid: '6280000000002:9@s.whatsapp.net',
        fromMe: false,
        ownJids,
        exemptSenders: [],
        adminState: readyAdmins,
      })
    ).toEqual({ immune: true, reason: 'group_admin' });

    expect(
      evaluateSenderImmunity({
        senderJid: '6280000000009:2@s.whatsapp.net',
        fromMe: false,
        ownJids,
        exemptSenders: groupConfig.exemptSenders,
        adminState: readyAdmins,
      })
    ).toEqual({ immune: true, reason: 'exempt_sender' });
  });

  it('fails closed when group admin metadata is unavailable', () => {
    expect(
      evaluateSenderImmunity({
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        exemptSenders: [],
        adminState: { status: 'unavailable', reason: 'timeout' },
      })
    ).toEqual({ immune: true, reason: 'admin_metadata_unavailable' });
  });

  it('fails closed when senderJid is unknown/malformed and matches LID/PN senderAliases (I2)', () => {
    expect(
      evaluateSenderImmunity({
        senderJid: 'unknown',
        fromMe: false,
        ownJids: new Set(),
        exemptSenders: [],
        adminState: readyAdmins,
      })
    ).toEqual({ immune: true, reason: 'admin_metadata_unavailable' });

    expect(
      evaluateSenderImmunity({
        senderJid: '6280000000055@s.whatsapp.net',
        senderAliases: ['1234567890:2@lid'],
        fromMe: false,
        ownJids: new Set(),
        exemptSenders: [],
        adminState: readyAdmins,
      })
    ).toEqual({ immune: true, reason: 'group_admin' });
  });
});

describe('SlidingWindowRateLimiter (I3)', () => {
  it('enforces per-group limit inside 60s window and recovers after expiry', () => {
    const limiter = new SlidingWindowRateLimiter(2, 60_000);
    const gid = '120363000000000001@g.us';

    expect(limiter.consume(gid, 1_000).allowed).toBe(true);
    expect(limiter.consume(gid, 2_000).allowed).toBe(true);
    expect(limiter.consume(gid, 3_000).allowed).toBe(false);
    expect(limiter.consume('120363000000000002@g.us', 3_000).allowed).toBe(true);
    expect(limiter.consume(gid, 62_000).allowed).toBe(true);
  });
});

describe('evaluatePolicy (I1-I4)', () => {
  const voPayload: InspectedPayload = { ...basePayload, kind: 'view_once', hasMedia: true, isViewOnce: true };

  it('ignores non-whitelisted, disabled, paused, and bot-revoked messages', () => {
    const limiter = new SlidingWindowRateLimiter(5);
    expect(
      evaluatePolicy({
        groupConfig: undefined,
        groupPaused: false,
        globalPaused: false,
        globalAuditMode: false,
        groupDryRun: false,
        isBotRevoked: false,
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        payload: voPayload,
        adminState: readyAdmins,
        rateLimiter: limiter,
      }).action
    ).toBe('ignore');

    expect(
      evaluatePolicy({
        groupConfig,
        groupPaused: false,
        globalPaused: true,
        globalAuditMode: false,
        groupDryRun: false,
        isBotRevoked: false,
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        payload: voPayload,
        adminState: readyAdmins,
        rateLimiter: limiter,
      }).action
    ).toBe('ignore');

    expect(
      evaluatePolicy({
        groupConfig,
        groupPaused: false,
        globalPaused: false,
        globalAuditMode: false,
        groupDryRun: false,
        isBotRevoked: true,
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        payload: voPayload,
        adminState: readyAdmins,
        rateLimiter: limiter,
      }).action
    ).toBe('ignore');
  });

  it('returns audit_only for unknown stickers when auditUnknownStickers=true', () => {
    const stickerPayload: InspectedPayload = {
      ...basePayload,
      kind: 'sticker',
      hasMedia: true,
      isSticker: true,
    };
    const decision = evaluatePolicy({
      groupConfig,
      groupPaused: false,
      globalPaused: false,
      globalAuditMode: false,
      groupDryRun: false,
      isBotRevoked: false,
      senderJid: '6280000000055@s.whatsapp.net',
      fromMe: false,
      ownJids: new Set(),
      payload: stickerPayload,
      adminState: readyAdmins,
      rateLimiter: new SlidingWindowRateLimiter(5),
    });
    expect(decision).toEqual({ action: 'audit_only', reason: 'unknown_sticker_audit' });
  });

  it('returns dry_run when globalAuditMode or groupDryRun is active', () => {
    const limiter = new SlidingWindowRateLimiter(5);
    const d1 = evaluatePolicy({
      groupConfig,
      groupPaused: false,
      globalPaused: false,
      globalAuditMode: true,
      groupDryRun: false,
      isBotRevoked: false,
      senderJid: '6280000000055@s.whatsapp.net',
      fromMe: false,
      ownJids: new Set(),
      payload: voPayload,
      adminState: readyAdmins,
      rateLimiter: limiter,
    });
    expect(d1).toEqual({ action: 'dry_run', rule: 'view_once', reason: 'global_audit_mode' });
    expect(limiter.getCount(groupConfig.groupJid)).toBe(0);
  });

  it('matches short non-GIF videos only when under threshold', () => {
    const shortVid: InspectedPayload = {
      ...basePayload,
      kind: 'video',
      hasMedia: true,
      durationSeconds: 3,
      isGifPlayback: false,
    };
    expect(matchModerationRule(shortVid, groupConfig.rules)).toBe('short_video_with_audio');
    expect(
      matchModerationRule({ ...shortVid, isGifPlayback: true }, groupConfig.rules)
    ).toBeUndefined();
    expect(
      matchModerationRule({ ...shortVid, durationSeconds: 10 }, groupConfig.rules)
    ).toBeUndefined();
  });

  it('returns delete for violating non-immune member and respects rate limit', () => {
    const limiter = new SlidingWindowRateLimiter(1);
    const first = evaluatePolicy({
      groupConfig,
      groupPaused: false,
      globalPaused: false,
      globalAuditMode: false,
      groupDryRun: false,
      isBotRevoked: false,
      senderJid: '6280000000055@s.whatsapp.net',
      fromMe: false,
      ownJids: new Set(),
      payload: voPayload,
      adminState: readyAdmins,
      rateLimiter: limiter,
      now: 1000,
    });
    expect(first).toEqual({ action: 'delete', rule: 'view_once', applyStrike: true });

    const second = evaluatePolicy({
      groupConfig,
      groupPaused: false,
      globalPaused: false,
      globalAuditMode: false,
      groupDryRun: false,
      isBotRevoked: false,
      senderJid: '6280000000055@s.whatsapp.net',
      fromMe: false,
      ownJids: new Set(),
      payload: voPayload,
      adminState: readyAdmins,
      rateLimiter: limiter,
      now: 2000,
    });
    expect(second.action).toBe('rate_limited');
  });

  it('audits unknown payloads with keys or wrapperChain in AUDIT_MODE and ignores text/protocol_revoke', () => {
    const limiter = new SlidingWindowRateLimiter(5);
    const unknownWithKeys: InspectedPayload = {
      ...basePayload,
      kind: 'unknown',
      hasMedia: false,
      topLevelKeys: ['conditionalRevealMessage'],
      wrapperChain: [],
    };
    const unknownWithWrap: InspectedPayload = {
      ...basePayload,
      kind: 'unknown',
      hasMedia: false,
      topLevelKeys: [],
      wrapperChain: ['spoilerMessage'],
    };
    const emptyUnknown: InspectedPayload = {
      ...basePayload,
      kind: 'unknown',
      hasMedia: false,
      topLevelKeys: [],
      wrapperChain: [],
    };

    expect(
      evaluatePolicy({
        groupConfig,
        groupPaused: false,
        globalPaused: false,
        globalAuditMode: true,
        groupDryRun: false,
        isBotRevoked: false,
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        payload: unknownWithKeys,
        adminState: readyAdmins,
        rateLimiter: limiter,
      })
    ).toEqual({ action: 'audit_only', reason: 'audit_mode_unknown' });

    expect(
      evaluatePolicy({
        groupConfig,
        groupPaused: false,
        globalPaused: false,
        globalAuditMode: true,
        groupDryRun: false,
        isBotRevoked: false,
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        payload: unknownWithWrap,
        adminState: readyAdmins,
        rateLimiter: limiter,
      })
    ).toEqual({ action: 'audit_only', reason: 'audit_mode_unknown' });

    // Disabled when globalAuditMode is false or when no structural keys/wrappers exist.
    expect(
      evaluatePolicy({
        groupConfig,
        groupPaused: false,
        globalPaused: false,
        globalAuditMode: false,
        groupDryRun: false,
        isBotRevoked: false,
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        payload: unknownWithKeys,
        adminState: readyAdmins,
        rateLimiter: limiter,
      }).action
    ).toBe('ignore');

    expect(
      evaluatePolicy({
        groupConfig,
        groupPaused: false,
        globalPaused: false,
        globalAuditMode: true,
        groupDryRun: false,
        isBotRevoked: false,
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        payload: emptyUnknown,
        adminState: readyAdmins,
        rateLimiter: limiter,
      }).action
    ).toBe('ignore');

    // Text and protocol_revoke remain ignored even in AUDIT_MODE.
    expect(
      evaluatePolicy({
        groupConfig,
        groupPaused: false,
        globalPaused: false,
        globalAuditMode: true,
        groupDryRun: false,
        isBotRevoked: false,
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        payload: basePayload,
        adminState: readyAdmins,
        rateLimiter: limiter,
      }).action
    ).toBe('ignore');

    expect(
      evaluatePolicy({
        groupConfig,
        groupPaused: false,
        globalPaused: false,
        globalAuditMode: true,
        groupDryRun: false,
        isBotRevoked: false,
        senderJid: '6280000000055@s.whatsapp.net',
        fromMe: false,
        ownJids: new Set(),
        payload: { ...basePayload, kind: 'protocol_revoke', isProtocolRevoke: true },
        adminState: readyAdmins,
        rateLimiter: limiter,
      }).action
    ).toBe('ignore');
  });

  it('matches audio_sticker rule for wrapped or hinted audio sticker payloads', () => {
    const audioStickerPayload: InspectedPayload = {
      ...basePayload,
      kind: 'sticker',
      hasMedia: true,
      isSticker: true,
      hasAudioStickerIndicator: true,
      audioStickerReason: 'audio_sticker_wrapper',
    };
    expect(matchModerationRule(audioStickerPayload, groupConfig.rules)).toBe('audio_sticker');
  });
});
