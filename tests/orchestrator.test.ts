import { Writable } from 'node:stream';
import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GroupAdminSnapshot,
  GroupChannelAdapter,
  IncomingGroupMessage,
} from '../src/channels/types.js';
import { DEFAULT_KICK_POLL_CONFIG, type GroupConfig } from '../src/config/groups.js';
import { ControlService } from '../src/core/control.js';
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
  const channel: GroupChannelAdapter = {
    name: 'whatsapp',
    start: vi.fn(),
    stop: vi.fn(),
    getOwnJids: () => new Set(['6280000000000@s.whatsapp.net']),
    getGroupAdmins: vi.fn().mockResolvedValue(adminSnapshot),
    deleteMessage,
    isBotRevokedMessage: vi.fn().mockReturnValue(false),
    sendOwnerAlert,
    setHandlers: vi.fn(),
  };
  return { channel, deleteMessage, sendOwnerAlert };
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
