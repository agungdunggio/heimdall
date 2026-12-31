import { afterEach, describe, expect, it } from 'vitest';
import type { GroupConfig } from '../src/config/groups.js';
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
  });
});
