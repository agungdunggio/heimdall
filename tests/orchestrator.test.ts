import pino from 'pino';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  GroupAdminSnapshot,
  GroupChannelAdapter,
  IncomingGroupMessage,
} from '../src/channels/types.js';
import type { GroupConfig } from '../src/config/groups.js';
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
});
