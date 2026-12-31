import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_KICK_POLL_CONFIG, type GroupConfig } from '../src/config/groups.js';
import { ControlService } from '../src/core/control.js';
import { createDatabase, type DatabaseHandle } from '../src/db/index.js';
import { GuardRepository } from '../src/db/repository.js';

const groupConfigs: GroupConfig[] = [
  {
    id: 'group-alpha',
    groupJid: '120363000000000001@g.us',
    displayName: 'Alpha Squad',
    enabled: true,
    dryRun: true,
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
    exemptSenders: [],
    strikeThreshold: 3,
  },
];

let handle: DatabaseHandle | undefined;

afterEach(() => {
  handle?.close();
  handle = undefined;
});

describe('ControlService (!guard commands)', () => {
  it('ignores non-!guard Note-to-Self messages', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfigs[0]!);
    const control = new ControlService(repo, true, groupConfigs);

    expect(await control.handleCommand('remember to buy milk')).toBeUndefined();
    expect(await control.handleCommand('!other')).toBeUndefined();
  });

  it('supports status, groups, pause, resume, dryrun, audit, and help', async () => {
    handle = await createDatabase(':memory:');
    const repo = new GuardRepository(handle.db);
    await repo.upsertGroup(groupConfigs[0]!);
    const control = new ControlService(repo, true, groupConfigs);

    expect(await control.handleCommand('!guard help')).toContain('!guard status');
    expect(await control.handleCommand('!guard status')).toContain('Audit Mode: ON');
    expect(await control.handleCommand('!guard groups')).toContain('Alpha Squad');

    expect(await control.handleCommand('!guard pause')).toContain('paused globally');
    expect(await control.isGlobalPaused()).toBe(true);
    expect(await control.handleCommand('!guard resume')).toContain('resumed globally');
    expect(await control.isGlobalPaused()).toBe(false);

    expect(await control.handleCommand('!guard pause group-alpha')).toContain('Alpha Squad');
    expect((await repo.getGroupById('group-alpha'))?.paused).toBe(true);
    expect(await control.handleCommand('!guard resume group-alpha')).toContain('Alpha Squad');
    expect((await repo.getGroupById('group-alpha'))?.paused).toBe(false);

    expect(await control.handleCommand('!guard dryrun group-alpha off')).toContain('OFF');
    expect((await repo.getGroupById('group-alpha'))?.dryRun).toBe(false);

    expect(await control.handleCommand('!guard audit off')).toContain('OFF');
    expect(await control.isAuditMode()).toBe(false);
  });
});
