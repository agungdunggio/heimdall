import { Writable } from 'node:stream';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GroupAdminSnapshot,
  GroupChannelAdapter,
  GroupChannelHandlers,
  IncomingGroupMessage,
} from '../src/channels/types.js';
import { DEFAULT_KICK_POLL_CONFIG, type GroupConfig } from '../src/config/groups.js';
import { ControlService } from '../src/core/control.js';
import {
  computePollOptionHash,
  KICK_POLL_OPTION_KEEP,
  KICK_POLL_OPTION_KICK,
} from '../src/core/kick-poll.js';
import { KickPollService } from '../src/core/kick-poll-service.js';
import { GuardOrchestrator } from '../src/core/orchestrator.js';
import { SlidingWindowRateLimiter } from '../src/core/policy.js';
import { createDatabase, type DatabaseHandle } from '../src/db/index.js';
import { GuardRepository } from '../src/db/repository.js';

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
    blockShortVideoWithAudioSec: 0,
    blockAudioStickers: true,
    auditUnknownStickers: true,
  },
  kickPoll: DEFAULT_KICK_POLL_CONFIG,
  exemptAdmins: true,
  exemptSenders: [],
  strikeThreshold: 3,
};

function makeIncoming(overrides: Partial<IncomingGroupMessage> = {}): IncomingGroupMessage {
  return {
    channel: 'whatsapp',
    groupJid: groupConfig.groupJid,
    messageId: 'msg-vo-1',
    senderJid: '6280000000055@s.whatsapp.net',
    fromMe: false,
    deleteKey: {
      remoteJid: groupConfig.groupJid,
      id: 'msg-vo-1',
      fromMe: false,
      participant: '6280000000055@s.whatsapp.net',
    },
    payload: {
      kind: 'view_once',
      hasMedia: true,
      topLevelKeys: ['imageMessage'],
      wrapperChain: ['viewOnceMessageV2'],
      viewOnceMedia: 'image',
      isViewOnce: true,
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
    },
    timestamp: Date.now(),
    ...overrides,
  };
}

function makeMockChannel(adminSnapshot: GroupAdminSnapshot) {
  const deleteMessage = vi.fn().mockResolvedValue(undefined);
  const sendOwnerAlert = vi.fn().mockResolvedValue(undefined);
  const sendGroupMessage = vi.fn().mockResolvedValue('bot-reply-1');
  const sendGroupPoll = vi.fn().mockResolvedValue('poll-msg-1');
  const removeGroupParticipant = vi.fn().mockResolvedValue('removed' as const);
  const invalidateGroupAdminCache = vi.fn();
  const getGroupAdmins = vi.fn().mockResolvedValue(adminSnapshot);
  let capturedHandlers: GroupChannelHandlers = {};
  const setHandlers = vi.fn((handlers: GroupChannelHandlers) => {
    capturedHandlers = handlers;
  });
  const channel: GroupChannelAdapter = {
    name: 'whatsapp',
    start: vi.fn(),
    stop: vi.fn(),
    getOwnJids: () => new Set(['6280000000000@s.whatsapp.net']),
    getGroupAdmins,
    invalidateGroupAdminCache,
    deleteMessage,
    sendGroupMessage,
    sendGroupPoll,
    removeGroupParticipant,
    isBotRevokedMessage: vi.fn().mockReturnValue(false),
    sendOwnerAlert,
    setHandlers,
  };
  return {
    channel,
    deleteMessage,
    sendOwnerAlert,
    sendGroupMessage,
    sendGroupPoll,
    removeGroupParticipant,
    invalidateGroupAdminCache,
    getGroupAdmins,
    getHandlers: () => capturedHandlers,
  };
}

let handle: DatabaseHandle | undefined;
afterEach(() => {
  handle?.close();
  handle = undefined;
});

describe('GuardOrchestrator', () => {
  const readyAdmins: GroupAdminSnapshot = {
    status: 'ready',
    ownerJids: new Set(['6280000000001@s.whatsapp.net']),
    adminJids: new Set(['6280000000002@s.whatsapp.net']),
    fetchedAt: Date.now(),
  };

  it('deletes offending message, increments strike atomically, and notifies owner', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const { channel } = makeMockChannel(readyAdmins);
    const notify = vi.fn().mockResolvedValue(undefined);
    const orchestrator = new GuardOrchestrator({
      logger: pino({ level: 'silent' }),
      repo,
      channel,
      control,
      rateLimiter: new SlidingWindowRateLimiter(5),
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
    });

    await orchestrator.handleGroupMessage(makeIncoming());
    // Duplicate replay should be skipped idempotently.
    await orchestrator.handleGroupMessage(makeIncoming());

    expect(channel.deleteMessage).toHaveBeenCalledTimes(1);
    expect(
      (await repo.getMemberStrike('group-1', '6280000000055@s.whatsapp.net'))?.strikeCount
    ).toBe(1);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('[Heimdall DELETED]'));
  });

  it('does NOT apply a strike when deleteMessage throws', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const { channel, deleteMessage } = makeMockChannel(readyAdmins);
    deleteMessage.mockRejectedValueOnce(new Error('not-admin'));
    const notify = vi.fn().mockResolvedValue(undefined);

    const orchestrator = new GuardOrchestrator({
      logger: pino({ level: 'silent' }),
      repo,
      channel,
      control,
      rateLimiter: new SlidingWindowRateLimiter(5),
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
    });

    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-fail' }));
    expect(
      await repo.getMemberStrike('group-1', '6280000000055@s.whatsapp.net')
    ).toBeUndefined();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('[Heimdall DELETE FAILED]'));
  });

  it('fails closed when admin metadata is unavailable (I2)', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const { channel } = makeMockChannel({ status: 'unavailable', reason: 'network' });
    const notify = vi.fn().mockResolvedValue(undefined);

    const orchestrator = new GuardOrchestrator({
      logger: pino({ level: 'silent' }),
      repo,
      channel,
      control,
      rateLimiter: new SlidingWindowRateLimiter(5),
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
    });

    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-unavail' }));
    expect(channel.deleteMessage).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('[Heimdall SKIPPED]'));
  });

  it('does not delete or strike when global audit mode is active (I4)', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, true, [groupConfig]);
    const { channel } = makeMockChannel(readyAdmins);
    const notify = vi.fn().mockResolvedValue(undefined);

    const orchestrator = new GuardOrchestrator({
      logger: pino({ level: 'silent' }),
      repo,
      channel,
      control,
      rateLimiter: new SlidingWindowRateLimiter(5),
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
    });

    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-audit' }));
    expect(channel.deleteMessage).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('[Heimdall DRY-RUN]'));
  });

  it('suppresses duplicate rate_limited alerts during cooldown and reports suppressed count after expiry', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const { channel } = makeMockChannel(readyAdmins);
    const notify = vi.fn().mockResolvedValue(undefined);
    const rateLimiter = new SlidingWindowRateLimiter(1, 120_000);

    const orchestrator = new GuardOrchestrator({
      logger: pino({ level: 'silent' }),
      repo,
      channel,
      control,
      rateLimiter,
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
      alertCooldownMs: 15_000,
      rateLimitAlertCooldownMs: 60_000,
    });

    const t0 = 1_000_000;
    // Consume the single allowed revoke slot.
    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-rl-0' }), t0);
    // First rate-limited message sends alert.
    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-rl-1' }), t0 + 1_000);
    // Two duplicates within 60s cooldown are suppressed.
    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-rl-2' }), t0 + 20_000);
    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-rl-3' }), t0 + 59_000);

    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[1]?.[0]).toContain('[Heimdall RATE-LIMIT]');
    expect(notify.mock.calls[1]?.[0]).not.toContain('suppressed');

    // After 60s cooldown expires, alert is emitted with (+2 suppressed).
    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-rl-4' }), t0 + 61_000);
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify.mock.calls[2]?.[0]).toContain('[Heimdall RATE-LIMIT]');
    expect(notify.mock.calls[2]?.[0]).toContain('(+2 suppressed)');
  });

  it('suppresses burst deleted alerts per rule while still deleting and incrementing every strike', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const { channel } = makeMockChannel(readyAdmins);
    const notify = vi.fn().mockResolvedValue(undefined);

    const orchestrator = new GuardOrchestrator({
      logger: pino({ level: 'silent' }),
      repo,
      channel,
      control,
      rateLimiter: new SlidingWindowRateLimiter(10),
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
      alertCooldownMs: 15_000,
      rateLimitAlertCooldownMs: 60_000,
    });

    const t0 = 2_000_000;
    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-vo-a' }), t0);
    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-vo-b' }), t0 + 2_000);
    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-vo-c' }), t0 + 5_000);

    // Different rule alerts independently inside the same cooldown window.
    await orchestrator.handleGroupMessage(
      makeIncoming({
        messageId: 'msg-ptv-1',
        payload: {
          ...makeIncoming().payload,
          kind: 'ptv_video_note',
          isViewOnce: false,
          viewOnceMedia: undefined,
          isPtvVideoNote: true,
          topLevelKeys: ['ptvMessage'],
          wrapperChain: [],
        },
      }),
      t0 + 6_000
    );

    // Every offending message is still deleted and struck.
    expect(channel.deleteMessage).toHaveBeenCalledTimes(4);
    expect(
      (await repo.getMemberStrike('group-1', '6280000000055@s.whatsapp.net'))?.strikeCount
    ).toBe(4);
    // Only 1 view_once alert + 1 ptv_video_note alert emitted so far.
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0]?.[0]).toContain('Rule: view_once');
    expect(notify.mock.calls[1]?.[0]).toContain('Rule: ptv_video_note');

    // After 15s cooldown expires for view_once, emit alert with (+2 suppressed).
    await orchestrator.handleGroupMessage(makeIncoming({ messageId: 'msg-vo-d' }), t0 + 15_000);
    expect(channel.deleteMessage).toHaveBeenCalledTimes(5);
    expect(
      (await repo.getMemberStrike('group-1', '6280000000055@s.whatsapp.net'))?.strikeCount
    ).toBe(5);
    expect(notify).toHaveBeenCalledTimes(3);
    expect(notify.mock.calls[2]?.[0]).toContain('Rule: view_once');
    expect(notify.mock.calls[2]?.[0]).toContain('(+2 suppressed)');
  });

  it('logs only errName and sends generic error alert when handleSelfCommand throws', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const secretMessage = 'super-secret-token-value-12345';
    vi.spyOn(control, 'handleCommand').mockRejectedValueOnce(new TypeError(secretMessage));

    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const logger = pino({ level: 'error' }, sink);
    const { channel, sendOwnerAlert } = makeMockChannel(readyAdmins);

    const orchestrator = new GuardOrchestrator({
      logger,
      repo,
      channel,
      control,
      rateLimiter: new SlidingWindowRateLimiter(5),
      groupConfigs: [groupConfig],
      alertNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
    });

    await orchestrator.handleSelfCommand({
      channel: 'whatsapp',
      chatId: '6280000000000@s.whatsapp.net',
      messageId: 'self-cmd-1',
      text: '!guard status',
      isNoteToSelf: true,
    });

    expect(sendOwnerAlert).toHaveBeenCalledWith(
      'Heimdall encountered an internal error while processing that command.'
    );
    const rawLog = chunks.join('');
    expect(rawLog).toContain('TypeError');
    expect(rawLog).not.toContain(secretMessage);
    expect(rawLog).not.toContain('stack');
    const parsed = JSON.parse(rawLog.trim()) as Record<string, unknown>;
    expect(parsed.errName).toBe('TypeError');
    expect(parsed.err).toBeUndefined();
  });
});

describe('KickPollService end-to-end via GuardOrchestrator', () => {
  const ownJid = '6280000000000@s.whatsapp.net';
  const targetJid = '6280000000055@s.whatsapp.net';
  const targetLid = '555555@lid';
  const readyAdmins: GroupAdminSnapshot = {
    status: 'ready',
    ownerJids: new Set(['6280000000001@s.whatsapp.net']),
    adminJids: new Set(['6280000000002@s.whatsapp.net']),
    fetchedAt: 1_000_000,
  };

  function makeReportMessage(
    messageId: string,
    reporterJid: string,
    targetMessageId: string,
    timestamp: number,
    options?: { mentionBot?: boolean; targetTimestamp?: number; targetKind?: 'video' | 'audio' | 'other' }
  ): IncomingGroupMessage {
    const mentionBot = options?.mentionBot ?? true;
    const targetKind = options?.targetKind ?? 'video';
    return makeIncoming({
      messageId,
      senderJid: reporterJid,
      senderAliases: [reporterJid],
      deleteKey: {
        remoteJid: groupConfig.groupJid,
        id: messageId,
        fromMe: false,
        participant: reporterJid,
      },
      timestamp,
      payload: {
        ...makeIncoming().payload,
        kind: 'text',
        hasMedia: false,
        topLevelKeys: ['extendedTextMessage'],
        wrapperChain: [],
        isViewOnce: false,
        viewOnceMedia: undefined,
        mentionedJids: mentionBot ? [ownJid] : ['6280000000099@s.whatsapp.net'],
        quotedContext: {
          stanzaId: targetMessageId,
          participant: targetLid,
          kind: targetKind,
          isGifPlayback: false,
          isViewOnce: false,
        },
      },
      quotedTarget: {
        messageId: targetMessageId,
        targetJid,
        targetAliases: [targetLid, targetJid],
        deleteKey: {
          remoteJid: groupConfig.groupJid,
          id: targetMessageId,
          fromMe: false,
          participant: targetLid,
        },
        timestamp: options?.targetTimestamp ?? timestamp - 10_000,
        kind: targetKind,
        isGifPlayback: false,
        isViewOnce: false,
      },
    });
  }

  const kickHash = computePollOptionHash(KICK_POLL_OPTION_KICK);
  const keepHash = computePollOptionHash(KICK_POLL_OPTION_KEEP);

  it('skips getGroupAdmins on normal replies that do not mention the bot', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const mock = makeMockChannel(readyAdmins);
    const kickPoll = new KickPollService({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      groupConfigs: [groupConfig],
      alertNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
    });
    const orchestrator = new GuardOrchestrator({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      rateLimiter: new SlidingWindowRateLimiter(5),
      groupConfigs: [groupConfig],
      alertNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
      kickPoll,
    });

    await orchestrator.handleGroupMessage(
      makeReportMessage('rep-nomention', '6280000000010@s.whatsapp.net', 'vid-1', 1_000_000, {
        mentionBot: false,
      }),
      1_000_000
    );

    expect(mock.getGroupAdmins).not.toHaveBeenCalled();
    expect(mock.sendGroupPoll).not.toHaveBeenCalled();
    kickPoll.stop();
  });

  it('opens poll after 2 reporters, ignores target self-vote, deletes video & kicks on 3v2 without strike', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const mock = makeMockChannel(readyAdmins);
    const notify = vi.fn().mockResolvedValue(undefined);
    const t0 = 1_000_000;

    const kickPoll = new KickPollService({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
      now: () => t0,
    });
    const orchestrator = new GuardOrchestrator({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      rateLimiter: new SlidingWindowRateLimiter(5),
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
      kickPoll,
    });
    orchestrator.register();

    // First report -> 1/2 reply.
    await orchestrator.handleGroupMessage(
      makeReportMessage('r-1', '6280000000010@s.whatsapp.net', 'vid-offense', t0),
      t0
    );
    expect(mock.sendGroupPoll).not.toHaveBeenCalled();
    expect(mock.sendGroupMessage).toHaveBeenCalledWith(
      groupConfig.groupJid,
      expect.stringContaining('1/2'),
      expect.anything()
    );

    // Concurrent duplicate 2/2 reports -> serialized, only 1 poll created.
    await Promise.all([
      orchestrator.handleGroupMessage(
        makeReportMessage('r-2a', '6280000000011@s.whatsapp.net', 'vid-offense', t0 + 1000),
        t0 + 1000
      ),
      orchestrator.handleGroupMessage(
        makeReportMessage('r-2b', '6280000000012@s.whatsapp.net', 'vid-offense', t0 + 1000),
        t0 + 1000
      ),
    ]);
    expect(mock.sendGroupPoll).toHaveBeenCalledTimes(1);

    // Verify getMessage secret lookup works while active.
    const secret = await mock.getHandlers().getPollMessageSecret?.('poll-msg-1');
    expect(secret).toBeInstanceOf(Uint8Array);
    expect(secret?.length).toBe(32);

    // Votes: 3 kick, 2 keep, plus target self-vote (via LID alias!) ignored.
    const voters = [
      { id: '6280000000021@s.whatsapp.net', hashes: [kickHash] },
      { id: '6280000000022@s.whatsapp.net', hashes: [kickHash] },
      { id: '6280000000023@s.whatsapp.net', hashes: [kickHash] },
      { id: '6280000000024@s.whatsapp.net', hashes: [keepHash] },
      { id: '6280000000025@s.whatsapp.net', hashes: [keepHash] },
      { id: targetLid, hashes: [keepHash] }, // target self-vote via LID must be ignored
    ];
    for (let i = 0; i < voters.length; i += 1) {
      await kickPoll.handlePollVote(
        {
          channel: 'whatsapp',
          groupJid: groupConfig.groupJid,
          pollMessageId: 'poll-msg-1',
          voterJid: voters[i]!.id,
          voterAliases: [voters[i]!.id],
          fromMe: false,
          selectedOptionHashes: voters[i]!.hashes,
          senderTimestampMs: t0 + 2000 + i,
        },
        t0 + 2000 + i
      );
    }

    await kickPoll.resolvePoll('poll-msg-1', t0 + 181_000);
    // Double resolve is a no-op.
    await kickPoll.resolvePoll('poll-msg-1', t0 + 182_000);

    expect(mock.invalidateGroupAdminCache).toHaveBeenCalledWith(groupConfig.groupJid);
    expect(mock.deleteMessage).toHaveBeenCalledWith(groupConfig.groupJid, {
      remoteJid: groupConfig.groupJid,
      id: 'vid-offense',
      fromMe: false,
      participant: targetLid,
    });
    expect(mock.removeGroupParticipant).toHaveBeenCalledWith(
      groupConfig.groupJid,
      targetJid,
      [targetLid, targetJid]
    );
    expect(mock.removeGroupParticipant).toHaveBeenCalledTimes(1);

    // I3: kick-poll events never apply strikes.
    expect(await repo.getMemberStrike(groupConfig.id, targetJid)).toBeUndefined();
    // I6: poll secret cleared after resolution.
    expect(await repo.getKickPollSecret('poll-msg-1')).toBeUndefined();
    // I6: no raw target phone/JID/LID leaks in group announcements or Telegram alerts.
    const allTexts = [
      ...mock.sendGroupMessage.mock.calls.map((c) => String(c[1])),
      ...notify.mock.calls.map((c) => String(c[0])),
    ].join('\n');
    expect(allTexts).not.toContain(targetJid);
    expect(allTexts).not.toContain(targetLid);
    expect(allTexts).not.toContain(groupConfig.groupJid);
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('[Heimdall KICKED]'));
    kickPoll.stop();
  });

  it('keeps member on 3v3 tie and on under-quorum 4v0', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const mock = makeMockChannel(readyAdmins);
    const t0 = 2_000_000;

    const kickPoll = new KickPollService({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      groupConfigs: [groupConfig],
      alertNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
      now: () => t0,
    });

    // Seed tie poll (3v3).
    await repo.createKickPoll({
      id: 'poll-tie',
      groupId: groupConfig.id,
      groupJid: groupConfig.groupJid,
      targetJid,
      targetAliases: [targetLid, targetJid],
      targetMessageId: 'vid-tie',
      targetMessageParticipant: targetLid,
      pollMessageSecret: new Uint8Array(32).fill(1),
      kickOptionHash: kickHash,
      keepOptionHash: keepHash,
      expiresAt: t0 + 180_000,
      createdAt: t0,
    });
    for (let i = 0; i < 6; i += 1) {
      await repo.upsertKickPollVote({
        pollId: 'poll-tie',
        voterJid: `628000000003${i}@s.whatsapp.net`,
        choice: i < 3 ? 'kick' : 'keep',
        senderTimestampMs: t0 + i,
      });
    }
    await kickPoll.resolvePoll('poll-tie', t0 + 181_000);
    expect((await repo.getKickPollById('poll-tie'))?.status).toBe('kept');

    // Seed under-quorum poll (4v0, minTotalVotes = 5).
    await repo.createKickPoll({
      id: 'poll-low',
      groupId: groupConfig.id,
      groupJid: groupConfig.groupJid,
      targetJid,
      targetAliases: [targetLid, targetJid],
      targetMessageId: 'vid-low',
      targetMessageParticipant: targetLid,
      pollMessageSecret: new Uint8Array(32).fill(2),
      kickOptionHash: kickHash,
      keepOptionHash: keepHash,
      expiresAt: t0 + 180_000,
      createdAt: t0,
    });
    for (let i = 0; i < 4; i += 1) {
      await repo.upsertKickPollVote({
        pollId: 'poll-low',
        voterJid: `628000000004${i}@s.whatsapp.net`,
        choice: 'kick',
        senderTimestampMs: t0 + i,
      });
    }
    await kickPoll.resolvePoll('poll-low', t0 + 181_000);
    expect((await repo.getKickPollById('poll-low'))?.status).toBe('kept');

    expect(mock.deleteMessage).not.toHaveBeenCalled();
    expect(mock.removeGroupParticipant).not.toHaveBeenCalled();
    kickPoll.stop();
  });

  it('cancels fail-closed when target is promoted to admin mid-poll (I2)', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const mock = makeMockChannel({
      status: 'ready',
      ownerJids: new Set(['6280000000001@s.whatsapp.net']),
      adminJids: new Set([targetJid]), // promoted mid-poll!
      fetchedAt: 3_000_000,
    });
    const notify = vi.fn().mockResolvedValue(undefined);
    const t0 = 3_000_000;

    const kickPoll = new KickPollService({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
      now: () => t0,
    });

    await repo.createKickPoll({
      id: 'poll-promoted',
      groupId: groupConfig.id,
      groupJid: groupConfig.groupJid,
      targetJid,
      targetAliases: [targetLid, targetJid],
      targetMessageId: 'vid-promoted',
      targetMessageParticipant: targetLid,
      pollMessageSecret: new Uint8Array(32).fill(3),
      kickOptionHash: kickHash,
      keepOptionHash: keepHash,
      expiresAt: t0 + 180_000,
      createdAt: t0,
    });
    for (let i = 0; i < 5; i += 1) {
      await repo.upsertKickPollVote({
        pollId: 'poll-promoted',
        voterJid: `628000000005${i}@s.whatsapp.net`,
        choice: 'kick',
        senderTimestampMs: t0 + i,
      });
    }

    await kickPoll.resolvePoll('poll-promoted', t0 + 181_000);
    expect((await repo.getKickPollById('poll-promoted'))?.status).toBe('cancelled_immune');
    expect(mock.deleteMessage).not.toHaveBeenCalled();
    expect(mock.removeGroupParticipant).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('[Heimdall POLL CANCELLED]'));
    kickPoll.stop();
  });

  it('never deletes or kicks in dry-run/audit mode and recovers expired polls on startup', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, true, [groupConfig]); // global AUDIT_MODE=true
    const mock = makeMockChannel(readyAdmins);
    const notify = vi.fn().mockResolvedValue(undefined);
    const t0 = 4_000_000;

    const kickPoll = new KickPollService({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
      now: () => t0 + 200_000,
    });

    await repo.createKickPoll({
      id: 'poll-recover-expired',
      groupId: groupConfig.id,
      groupJid: groupConfig.groupJid,
      targetJid,
      targetAliases: [targetLid, targetJid],
      targetMessageId: 'vid-recover',
      targetMessageParticipant: targetLid,
      pollMessageSecret: new Uint8Array(32).fill(4),
      kickOptionHash: kickHash,
      keepOptionHash: keepHash,
      expiresAt: t0 + 180_000, // already expired at recovery time
      createdAt: t0,
    });
    for (let i = 0; i < 5; i += 1) {
      await repo.upsertKickPollVote({
        pollId: 'poll-recover-expired',
        voterJid: `628000000006${i}@s.whatsapp.net`,
        choice: 'kick',
        senderTimestampMs: t0 + i,
      });
    }

    await kickPoll.recoverActivePolls(t0 + 200_000);
    expect((await repo.getKickPollById('poll-recover-expired'))?.status).toBe('dry_run_kick');
    expect(mock.deleteMessage).not.toHaveBeenCalled();
    expect(mock.removeGroupParticipant).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('[Heimdall POLL DRY-RUN]'));
    kickPoll.stop();
  });

  it('does not consume kick rate limiter for an already-resolved poll', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const mock = makeMockChannel(readyAdmins);
    const kickRateLimiter = new SlidingWindowRateLimiter(1, 3_600_000);
    const t0 = 5_000_000;

    const kickPoll = new KickPollService({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      groupConfigs: [groupConfig],
      alertNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
      kickRateLimiter,
      now: () => t0,
    });

    await repo.createKickPoll({
      id: 'poll-already-done',
      groupId: groupConfig.id,
      groupJid: groupConfig.groupJid,
      targetJid,
      targetAliases: [targetLid, targetJid],
      targetMessageId: 'vid-done',
      targetMessageParticipant: targetLid,
      pollMessageSecret: new Uint8Array(32).fill(5),
      kickOptionHash: kickHash,
      keepOptionHash: keepHash,
      expiresAt: t0 + 180_000,
      createdAt: t0,
    });
    await repo.resolveKickPoll({
      pollId: 'poll-already-done',
      status: 'kept',
      kickVotes: 0,
      keepVotes: 0,
      resolvedAt: t0 + 180_000,
    });

    await kickPoll.resolvePoll('poll-already-done', t0 + 181_000);
    expect(kickRateLimiter.getCount(groupConfig.groupJid, t0 + 181_000)).toBe(0);
    kickPoll.stop();
  });

  it('marks poll error and skips video deletion when removeGroupParticipant throws (M2, Low #4)', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const mock = makeMockChannel(readyAdmins);
    mock.removeGroupParticipant.mockRejectedValueOnce(new Error('Participant removal failed with status 403'));
    const notify = vi.fn().mockResolvedValue(undefined);
    const t0 = 6_000_000;

    const kickPoll = new KickPollService({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      groupConfigs: [groupConfig],
      alertNotifier: { notify },
      now: () => t0,
    });

    await repo.createKickPoll({
      id: 'poll-remove-fail',
      groupId: groupConfig.id,
      groupJid: groupConfig.groupJid,
      targetJid,
      targetAliases: [targetLid, targetJid],
      targetMessageId: 'vid-remove-fail',
      targetMessageParticipant: targetLid,
      pollMessageSecret: new Uint8Array(32).fill(6),
      kickOptionHash: kickHash,
      keepOptionHash: keepHash,
      expiresAt: t0 + 180_000,
      createdAt: t0,
    });
    for (let i = 0; i < 5; i += 1) {
      await repo.upsertKickPollVote({
        pollId: 'poll-remove-fail',
        voterJid: `628000000007${i}@s.whatsapp.net`,
        choice: 'kick',
        senderTimestampMs: t0 + i,
      });
    }

    await kickPoll.resolvePoll('poll-remove-fail', t0 + 181_000);

    expect(mock.removeGroupParticipant).toHaveBeenCalledTimes(1);
    expect(mock.deleteMessage).not.toHaveBeenCalled();
    expect((await repo.getKickPollById('poll-remove-fail'))?.status).toBe('error');
    expect(await repo.getKickPollSecret('poll-remove-fail')).toBeUndefined();
    const events = await repo.getRecentEvents(5);
    expect(events.find((e) => e.messageId === 'kick_poll:poll-remove-fail')?.action).toBe(
      'kick_poll_failed'
    );
    expect(await repo.getMemberStrike(groupConfig.id, targetJid)).toBeUndefined();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('[Heimdall KICK FAILED]'));
    kickPoll.stop();
  });

  it('wires onConnectionOpen to idempotent recoverActivePolls and guards resolvePoll after stop (Low #6, #8)', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfig);
    const control = new ControlService(repo, false, [groupConfig]);
    const mock = makeMockChannel(readyAdmins);
    const t0 = 7_000_000;

    const kickPoll = new KickPollService({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      groupConfigs: [groupConfig],
      alertNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
      now: () => t0,
    });
    const orchestrator = new GuardOrchestrator({
      logger: pino({ level: 'silent' }),
      repo,
      channel: mock.channel,
      control,
      rateLimiter: new SlidingWindowRateLimiter(5),
      groupConfigs: [groupConfig],
      alertNotifier: { notify: vi.fn().mockResolvedValue(undefined) },
      kickPoll,
    });
    orchestrator.register();

    await repo.createKickPoll({
      id: 'poll-future',
      groupId: groupConfig.id,
      groupJid: groupConfig.groupJid,
      targetJid,
      targetAliases: [targetLid, targetJid],
      targetMessageId: 'vid-future',
      targetMessageParticipant: targetLid,
      pollMessageSecret: new Uint8Array(32).fill(7),
      kickOptionHash: kickHash,
      keepOptionHash: keepHash,
      expiresAt: t0 + 60_000,
      createdAt: t0,
    });

    // Calling onConnectionOpen twice keeps recovery idempotent.
    await mock.getHandlers().onConnectionOpen?.();
    await mock.getHandlers().onConnectionOpen?.();
    expect((await repo.getKickPollById('poll-future'))?.status).toBe('active');

    // After stop(), resolvePoll is a no-op.
    kickPoll.stop();
    await kickPoll.resolvePoll('poll-future', t0 + 61_000);
    expect((await repo.getKickPollById('poll-future'))?.status).toBe('active');
    expect(mock.removeGroupParticipant).not.toHaveBeenCalled();
  });
});
