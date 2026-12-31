import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_KICK_POLL_CONFIG, type GroupConfig } from '../src/config/groups.js';
import { createDatabase, type DatabaseHandle } from '../src/db/index.js';
import { GuardRepository } from '../src/db/repository.js';

const sampleGroup: GroupConfig = {
  id: 'group-1',
  groupJid: '120363000000000001@g.us',
  displayName: 'Group One',
  enabled: true,
  dryRun: true,
  rules: {
    blockViewOnce: true,
    blockPtvVideoNote: true,
    blockAudioMessages: false,
    blockShortVideoWithAudioSec: 0,
    blockAudioStickers: true,
    auditUnknownStickers: false,
  },
  kickPoll: DEFAULT_KICK_POLL_CONFIG,
  exemptAdmins: true,
  exemptSenders: [],
  strikeThreshold: 3,
};

let handle: DatabaseHandle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

describe('GuardRepository (I3)', () => {
  it('enables PRAGMA foreign_keys = ON', async () => {
    handle = await createDatabase(':memory:');
    const result = await handle.client.execute('PRAGMA foreign_keys');
    expect(Number(result.rows[0]?.foreign_keys ?? result.rows[0]?.[0])).toBe(1);
  });

  it('upserts group while preserving live pause/dryRun overrides', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(sampleGroup, 100);
    await repo.setGroupDryRun('group-1', false, 200);
    await repo.setGroupPaused('group-1', true, 200);

    await repo.upsertGroup({ ...sampleGroup, displayName: 'Group One Renamed' }, 300);
    const row = await repo.getGroupById('group-1');
    expect(row?.displayName).toBe('Group One Renamed');
    expect(row?.dryRun).toBe(false);
    expect(row?.paused).toBe(true);
  });

  it('records moderation events idempotently and only increments strikes on deleted+applyStrike', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(sampleGroup, 100);

    const dryRunRes = await repo.recordModerationEvent({
      groupId: 'group-1',
      messageId: 'm-dry',
      senderJid: '6280000000055@s.whatsapp.net',
      ruleMatched: 'view_once',
      action: 'dry_run',
      applyStrike: true,
      payloadSummary: 'kind=view_once',
      createdAt: 101,
    });
    expect(dryRunRes).toEqual({ inserted: true });
    expect(await repo.getMemberStrike('group-1', '6280000000055@s.whatsapp.net')).toBeUndefined();

    const del1 = await repo.recordModerationEvent({
      groupId: 'group-1',
      messageId: 'm-del-1',
      senderJid: '6280000000055@s.whatsapp.net',
      ruleMatched: 'view_once',
      action: 'deleted',
      applyStrike: true,
      payloadSummary: 'kind=view_once',
      createdAt: 102,
    });
    expect(del1).toEqual({ inserted: true, strikeCount: 1 });

    // Duplicate messageId must be a no-op (no double strike).
    const dup = await repo.recordModerationEvent({
      groupId: 'group-1',
      messageId: 'm-del-1',
      senderJid: '6280000000055@s.whatsapp.net',
      ruleMatched: 'view_once',
      action: 'deleted',
      applyStrike: true,
      payloadSummary: 'kind=view_once',
      createdAt: 103,
    });
    expect(dup).toEqual({ inserted: false });
    expect((await repo.getMemberStrike('group-1', '6280000000055@s.whatsapp.net'))?.strikeCount).toBe(1);

    // Kick-poll actions must NEVER increment member_strikes (preserves I3 struck <= deleted).
    const kickEvent = await repo.recordModerationEvent({
      groupId: 'group-1',
      messageId: 'm-kick-1',
      senderJid: '6280000000055@s.whatsapp.net',
      ruleMatched: 'community_kick_poll',
      action: 'kicked',
      applyStrike: true,
      payloadSummary: 'kick=4,keep=1',
      createdAt: 104,
    });
    expect(kickEvent).toEqual({ inserted: true });
    expect((await repo.getMemberStrike('group-1', '6280000000055@s.whatsapp.net'))?.strikeCount).toBe(1);
  });

  it('supports kick_polls CRUD, secret round-trip, and active/target lookups', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(sampleGroup, 100);

    const secret = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    await repo.createKickPoll({
      id: 'poll-1',
      groupId: 'group-1',
      groupJid: sampleGroup.groupJid,
      targetJid: '6280000000077@s.whatsapp.net',
      targetAliases: ['6280000000077@s.whatsapp.net', '777777@lid'],
      targetMessageId: 'vid-msg-1',
      targetMessageParticipant: '777777@lid',
      pollMessageSecret: secret,
      kickOptionHash: 'hash-kick',
      keepOptionHash: 'hash-keep',
      expiresAt: 181_000,
      createdAt: 1_000,
    });

    const row = await repo.getKickPollById('poll-1');
    expect(row).toBeDefined();
    expect(row?.status).toBe('active');
    expect(row?.kickVotes).toBe(0);
    expect(row?.keepVotes).toBe(0);
    expect(row?.targetMessageParticipant).toBe('777777@lid');
    expect(JSON.parse(row!.targetAliasesJson)).toEqual([
      '6280000000077@s.whatsapp.net',
      '777777@lid',
    ]);

    expect(await repo.getKickPollSecret('poll-1')).toEqual(secret);
    expect(await repo.getKickPollSecret('missing-poll')).toBeUndefined();
    expect(await repo.listActiveKickPolls()).toHaveLength(1);
    expect(await repo.hasPollForTargetMessage('group-1', 'vid-msg-1')).toBe(true);
    expect(await repo.hasPollForTargetMessage('group-1', 'vid-msg-2')).toBe(false);
    expect(await repo.hasActivePollForTarget('group-1', '6280000000077@s.whatsapp.net')).toBe(true);
    // Matches LID <-> PN aliases and device suffixes (M3).
    expect(await repo.hasActivePollForTarget('group-1', '777777:2@lid')).toBe(true);
    expect(
      await repo.hasActivePollForTarget('group-1', '999999@lid', ['6280000000077:5@s.whatsapp.net'])
    ).toBe(true);
    expect(await repo.hasActivePollForTarget('group-1', '6280000000088@s.whatsapp.net')).toBe(false);

    // Normalizes targetJid and targetAliases device suffixes on insert (M3).
    await repo.createKickPoll({
      id: 'poll-norm',
      groupId: 'group-1',
      groupJid: sampleGroup.groupJid,
      targetJid: '6280000000099:4@s.whatsapp.net',
      targetAliases: ['6280000000099:4@s.whatsapp.net', '999999:1@lid', '999999:2@lid'],
      targetMessageId: 'vid-msg-norm',
      pollMessageSecret: secret,
      kickOptionHash: 'hash-kick',
      keepOptionHash: 'hash-keep',
      expiresAt: 181_000,
      createdAt: 1_000,
    });
    const normRow = await repo.getKickPollById('poll-norm');
    expect(normRow?.targetJid).toBe('6280000000099@s.whatsapp.net');
    expect(JSON.parse(normRow!.targetAliasesJson)).toEqual([
      '6280000000099@s.whatsapp.net',
      '999999@lid',
    ]);

    // Enforces UNIQUE index uq_kick_polls_group_target_msg (M3).
    await expect(
      repo.createKickPoll({
        id: 'poll-dup-msg',
        groupId: 'group-1',
        groupJid: sampleGroup.groupJid,
        targetJid: '6280000000077@s.whatsapp.net',
        targetAliases: ['6280000000077@s.whatsapp.net'],
        targetMessageId: 'vid-msg-1',
        pollMessageSecret: secret,
        kickOptionHash: 'hash-kick',
        keepOptionHash: 'hash-keep',
        expiresAt: 182_000,
        createdAt: 1_100,
      })
    ).rejects.toThrow();
  });

  it('rejects stale/non-active kick_poll_votes atomically and normalizes voterJid', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(sampleGroup, 100);
    await repo.createKickPoll({
      id: 'poll-votes',
      groupId: 'group-1',
      groupJid: sampleGroup.groupJid,
      targetJid: '6280000000077@s.whatsapp.net',
      targetAliases: ['6280000000077@s.whatsapp.net'],
      targetMessageId: 'vid-msg-votes',
      pollMessageSecret: new Uint8Array([1, 2, 3]),
      kickOptionHash: 'hash-kick',
      keepOptionHash: 'hash-keep',
      expiresAt: 200_000,
      createdAt: 1_000,
    });

    // Missing poll must be rejected safely.
    expect(
      await repo.upsertKickPollVote({
        pollId: 'poll-missing',
        voterJid: '6280000000011@s.whatsapp.net',
        choice: 'kick',
        senderTimestampMs: 2_000,
        updatedAt: 2_001,
      })
    ).toEqual({ updated: false });

    expect(
      await repo.upsertKickPollVote({
        pollId: 'poll-votes',
        voterJid: '6280000000011:3@s.whatsapp.net',
        choice: 'kick',
        senderTimestampMs: 2_000,
        updatedAt: 2_001,
      })
    ).toEqual({ updated: true });

    // Stale vote with older senderTimestampMs (even via different device suffix) must be ignored.
    expect(
      await repo.upsertKickPollVote({
        pollId: 'poll-votes',
        voterJid: '6280000000011:9@s.whatsapp.net',
        choice: 'keep',
        senderTimestampMs: 1_500,
        updatedAt: 2_500,
      })
    ).toEqual({ updated: false });

    // Newer vote updates voter choice from kick -> keep on the same normalized voter row.
    expect(
      await repo.upsertKickPollVote({
        pollId: 'poll-votes',
        voterJid: '6280000000011@s.whatsapp.net',
        choice: 'keep',
        senderTimestampMs: 3_000,
        updatedAt: 3_001,
      })
    ).toEqual({ updated: true });

    // Additional votes: one kick, one none (retracted/both).
    await repo.upsertKickPollVote({
      pollId: 'poll-votes',
      voterJid: '6280000000012@s.whatsapp.net',
      choice: 'kick',
      senderTimestampMs: 3_100,
      updatedAt: 3_101,
    });
    await repo.upsertKickPollVote({
      pollId: 'poll-votes',
      voterJid: '6280000000013@s.whatsapp.net',
      choice: 'none',
      senderTimestampMs: 3_200,
      updatedAt: 3_201,
    });

    expect(await repo.tallyKickPollVotes('poll-votes')).toEqual({
      kickVotes: 1,
      keepVotes: 1,
    });

    // Votes arriving after resolution must be rejected (M1).
    expect(
      await repo.resolveKickPoll({
        pollId: 'poll-votes',
        status: 'kept',
        kickVotes: 1,
        keepVotes: 1,
        resolvedAt: 4_000,
      })
    ).toBe(true);
    expect(
      await repo.upsertKickPollVote({
        pollId: 'poll-votes',
        voterJid: '6280000000014@s.whatsapp.net',
        choice: 'kick',
        senderTimestampMs: 5_000,
        updatedAt: 5_001,
      })
    ).toEqual({ updated: false });
    expect(await repo.tallyKickPollVotes('poll-votes')).toEqual({
      kickVotes: 1,
      keepVotes: 1,
    });
  });

  it('resolves kick polls atomically, idempotently, and clears pollMessageSecret (N1)', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(sampleGroup, 100);
    await repo.createKickPoll({
      id: 'poll-resolve',
      groupId: 'group-1',
      groupJid: sampleGroup.groupJid,
      targetJid: '6280000000077@s.whatsapp.net',
      targetAliases: ['6280000000077@s.whatsapp.net'],
      targetMessageId: 'vid-msg-resolve',
      pollMessageSecret: new Uint8Array([9, 8, 7]),
      kickOptionHash: 'hash-kick',
      keepOptionHash: 'hash-keep',
      expiresAt: 200_000,
      createdAt: 1_000,
    });

    expect(await repo.getKickPollSecret('poll-resolve')).toEqual(new Uint8Array([9, 8, 7]));

    const first = await repo.resolveKickPoll({
      pollId: 'poll-resolve',
      status: 'kicked',
      kickVotes: 4,
      keepVotes: 1,
      resolvedAt: 205_000,
    });
    expect(first).toBe(true);

    // Second resolution must be a no-op and preserve the first result.
    const second = await repo.resolveKickPoll({
      pollId: 'poll-resolve',
      status: 'kept',
      kickVotes: 0,
      keepVotes: 5,
      resolvedAt: 206_000,
    });
    expect(second).toBe(false);

    const row = await repo.getKickPollById('poll-resolve');
    expect(row?.status).toBe('kicked');
    expect(row?.kickVotes).toBe(4);
    expect(row?.keepVotes).toBe(1);
    expect(row?.pollMessageSecretB64).toBe('');
    expect(row?.resolvedAt).toBe(205_000);
    expect(await repo.getKickPollSecret('poll-resolve')).toBeUndefined();

    expect(await repo.listActiveKickPolls()).toHaveLength(0);
    expect(await repo.hasActivePollForTarget('group-1', '6280000000077@s.whatsapp.net')).toBe(false);
    expect(await repo.hasPollForTargetMessage('group-1', 'vid-msg-resolve')).toBe(true);
  });
});
