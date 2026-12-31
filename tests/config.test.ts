import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { DEFAULT_KICK_POLL_CONFIG, parseGroupsConfig } from '../src/config/groups.js';
import { createLogger, LOGGER_REDACT_PATHS } from '../src/config/logger.js';

describe('env config', () => {
  it('parses defaults with AUDIT_MODE=true', () => {
    const env = loadEnv({});
    expect(env.NODE_ENV).toBe('development');
    expect(env.LOG_LEVEL).toBe('info');
    expect(env.AUDIT_MODE).toBe(true);
    expect(env.REVOKE_RATE_LIMIT_PER_MIN).toBe(10);
    expect(env.TELEGRAM_BOT_TOKEN).toBeUndefined();
    expect(env.TELEGRAM_CHAT_ID).toBeUndefined();
  });

  it('parses false boolean env values strictly without z.coerce.boolean bug', () => {
    expect(loadEnv({ AUDIT_MODE: 'false' }).AUDIT_MODE).toBe(false);
    expect(loadEnv({ AUDIT_MODE: '0' }).AUDIT_MODE).toBe(false);
    expect(loadEnv({ AUDIT_MODE: 'no' }).AUDIT_MODE).toBe(false);
    expect(loadEnv({ AUDIT_MODE: 'TRUE' }).AUDIT_MODE).toBe(true);
    expect(loadEnv({ AUDIT_MODE: '1' }).AUDIT_MODE).toBe(true);
    expect(() => loadEnv({ AUDIT_MODE: 'maybe' })).toThrow();
  });

  it('requires TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID together', () => {
    expect(() => loadEnv({ TELEGRAM_BOT_TOKEN: '123:synthetic' })).toThrow(/TELEGRAM_CHAT_ID/);
    expect(() => loadEnv({ TELEGRAM_CHAT_ID: '999999' })).toThrow(/TELEGRAM_BOT_TOKEN/);
    const ok = loadEnv({ TELEGRAM_BOT_TOKEN: '123:synthetic', TELEGRAM_CHAT_ID: '999999' });
    expect(ok.TELEGRAM_BOT_TOKEN).toBe('123:synthetic');
    expect(ok.TELEGRAM_CHAT_ID).toBe('999999');
  });
});

describe('groups config', () => {
  const validGroup = {
    id: 'group-1',
    groupJid: '120363000000000001@g.us',
    displayName: 'Test Group',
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
    exemptAdmins: true,
    exemptSenders: ['6280000000001:3@s.whatsapp.net'],
    strikeThreshold: 3,
  };

  it('parses valid config and normalizes device suffixes', () => {
    const parsed = parseGroupsConfig([validGroup]);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.exemptSenders).toEqual(['6280000000001@s.whatsapp.net']);
  });

  it('rejects non-@g.us JIDs to enforce I1', () => {
    expect(() =>
      parseGroupsConfig([{ ...validGroup, groupJid: '6280000000001@s.whatsapp.net' }])
    ).toThrow(/groupJid/);
  });

  it('rejects exemptAdmins=false to enforce I2', () => {
    expect(() => parseGroupsConfig([{ ...validGroup, exemptAdmins: false }])).toThrow(
      /exemptAdmins/
    );
  });

  it('rejects duplicate group id or groupJid', () => {
    expect(() =>
      parseGroupsConfig([
        validGroup,
        { ...validGroup, groupJid: '120363000000000002@g.us' },
      ])
    ).toThrow(/Duplicate group id/);

    expect(() =>
      parseGroupsConfig([validGroup, { ...validGroup, id: 'group-2' }])
    ).toThrow(/Duplicate groupJid/);
  });

  it('applies DEFAULT_KICK_POLL_CONFIG when kickPoll is omitted', () => {
    const parsed = parseGroupsConfig([validGroup]);
    expect(parsed[0]!.kickPoll).toEqual(DEFAULT_KICK_POLL_CONFIG);
  });

  it('parses custom kickPoll settings and validates bounds', () => {
    const parsed = parseGroupsConfig([
      {
        ...validGroup,
        kickPoll: {
          enabled: false,
          minReporters: 3,
          adminSingleTrigger: false,
          durationSeconds: 300,
          minTotalVotes: 7,
          maxMessageAgeSeconds: 600,
          maxKicksPerHour: 2,
          reporterCooldownSeconds: 120,
          deleteVideoOnKick: false,
        },
      },
    ]);
    expect(parsed[0]!.kickPoll).toEqual({
      enabled: false,
      minReporters: 3,
      adminSingleTrigger: false,
      durationSeconds: 300,
      minTotalVotes: 7,
      maxMessageAgeSeconds: 600,
      maxKicksPerHour: 2,
      reporterCooldownSeconds: 120,
      deleteVideoOnKick: false,
    });

    expect(() =>
      parseGroupsConfig([{ ...validGroup, kickPoll: { minReporters: 0 } }])
    ).toThrow();
    expect(() =>
      parseGroupsConfig([{ ...validGroup, kickPoll: { durationSeconds: 29 } }])
    ).toThrow();
    expect(() =>
      parseGroupsConfig([{ ...validGroup, kickPoll: { minTotalVotes: 101 } }])
    ).toThrow();
    expect(() =>
      parseGroupsConfig([{ ...validGroup, kickPoll: { maxMessageAgeSeconds: 59 } }])
    ).toThrow();
    expect(() =>
      parseGroupsConfig([{ ...validGroup, kickPoll: { maxKicksPerHour: 21 } }])
    ).toThrow();
    expect(() =>
      parseGroupsConfig([{ ...validGroup, kickPoll: { reporterCooldownSeconds: -1 } }])
    ).toThrow();
  });
});

describe('logger redaction (I6)', () => {
  it('redacts secrets, JIDs, participants, and message text', () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });

    const logger = createLogger('info', false, sink);
    logger.info(
      {
        TELEGRAM_BOT_TOKEN: 'secret-token-1',
        botToken: 'secret-token-2',
        TELEGRAM_CHAT_ID: '123456',
        headers: { authorization: 'Bearer topsecret' },
        text: 'private chat text',
        groupId: 'group-1',
        groupJid: '120363000000000001@g.us',
        senderJid: '6280000000001@s.whatsapp.net',
        participant: '6280000000002@lid',
        ownJids: ['6280000000000@s.whatsapp.net'],
        rule: 'view_once',
      },
      'moderation event'
    );

    const output = chunks.join('');
    expect(output).not.toContain('secret-token-1');
    expect(output).not.toContain('secret-token-2');
    expect(output).not.toContain('topsecret');
    expect(output).not.toContain('private chat text');
    expect(output).not.toContain('120363000000000001@g.us');
    expect(output).not.toContain('6280000000001@s.whatsapp.net');
    expect(output).not.toContain('6280000000002@lid');
    expect(output).toContain('[REDACTED]');
    expect(output).toContain('view_once');
    expect(LOGGER_REDACT_PATHS).toContain('senderJid');
    expect(LOGGER_REDACT_PATHS).toContain('participant');
    expect(LOGGER_REDACT_PATHS).toContain('myPN');
    expect(LOGGER_REDACT_PATHS).toContain('*.myPN');
    expect(LOGGER_REDACT_PATHS).toContain('myLID');
    expect(LOGGER_REDACT_PATHS).toContain('*.myLID');
  });

  it('redacts myPN and myLID at top-level and nested paths (I6)', () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });

    const logger = createLogger('info', false, sink);
    logger.info(
      {
        myPN: '6280000000099@s.whatsapp.net',
        myLID: '987654321@lid',
        nested: {
          myPN: '6280000000088@s.whatsapp.net',
          myLID: '123456789@lid',
        },
      },
      'baileys identity log'
    );

    const output = chunks.join('');
    expect(output).not.toContain('6280000000099@s.whatsapp.net');
    expect(output).not.toContain('987654321@lid');
    expect(output).not.toContain('6280000000088@s.whatsapp.net');
    expect(output).not.toContain('123456789@lid');
    expect(output).toContain('[REDACTED]');
  });
});
