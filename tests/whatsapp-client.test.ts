import { Writable } from 'node:stream';
import type { BinaryNode, WAMessage, WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';

const baileysMocks = vi.hoisted(() => ({
  makeWASocket: vi.fn(),
  useMultiFileAuthState: vi.fn(),
  fetchLatestBaileysVersion: vi.fn(),
}));

vi.mock('@whiskeysockets/baileys', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@whiskeysockets/baileys')>();
  return {
    ...actual,
    makeWASocket: (...args: unknown[]) =>
      baileysMocks.makeWASocket.getMockImplementation()
        ? baileysMocks.makeWASocket(...args)
        : actual.makeWASocket(...(args as Parameters<typeof actual.makeWASocket>)),
    useMultiFileAuthState: (...args: unknown[]) =>
      baileysMocks.useMultiFileAuthState.getMockImplementation()
        ? baileysMocks.useMultiFileAuthState(...args)
        : actual.useMultiFileAuthState(...(args as Parameters<typeof actual.useMultiFileAuthState>)),
    fetchLatestBaileysVersion: (...args: unknown[]) =>
      baileysMocks.fetchLatestBaileysVersion.getMockImplementation()
        ? baileysMocks.fetchLatestBaileysVersion(...args)
        : actual.fetchLatestBaileysVersion(...(args as Parameters<typeof actual.fetchLatestBaileysVersion>)),
  };
});

import { createBaileysLogger, WhatsAppGroupAdapter } from '../src/channels/whatsapp/client.js';
import { BoundedFifoMap, BoundedFifoSet } from '../src/channels/whatsapp/jid.js';

const WHITELISTED_GROUP = '120363000000000001@g.us';
const OTHER_GROUP = '120363000000000099@g.us';
const OWN_PN = '6280000000000@s.whatsapp.net';

function createMockSocket() {
  return {
    user: { id: '6280000000000:1@s.whatsapp.net', lid: '111111:1@lid' },
    authState: { creds: { me: { id: '6280000000000:1@s.whatsapp.net' } } },
    sendMessage: vi.fn().mockResolvedValue({ key: { id: 'bot-sent-1' } }),
    groupParticipantsUpdate: vi.fn().mockResolvedValue([]),
    groupMetadata: vi.fn().mockResolvedValue({
      id: WHITELISTED_GROUP,
      owner: '6280000000001@s.whatsapp.net',
      participants: [
        { id: '6280000000002@s.whatsapp.net', admin: 'admin' },
        { id: '6280000000003@s.whatsapp.net', admin: null },
      ],
    }),
    signalRepository: {
      lidMapping: {
        getPNForLID: vi.fn().mockResolvedValue(null),
      },
    },
  } as unknown as WASocket & {
    sendMessage: ReturnType<typeof vi.fn>;
    groupMetadata: ReturnType<typeof vi.fn>;
    groupParticipantsUpdate: ReturnType<typeof vi.fn>;
  };
}

describe('Bounded FIFO caches (I5)', () => {
  it('evicts oldest entries in BoundedFifoSet and BoundedFifoMap', () => {
    const set = new BoundedFifoSet<string>(2);
    set.add('a');
    set.add('b');
    set.add('c');
    expect(set.size).toBe(2);
    expect(set.has('a')).toBe(false);
    expect(set.has('b')).toBe(true);
    expect(set.has('c')).toBe(true);

    const map = new BoundedFifoMap<string, number>(2);
    map.set('a', 1);
    map.set('b', 2);
    map.set('c', 3);
    expect(map.size).toBe(2);
    expect(map.has('a')).toBe(false);
    expect(map.get('c')).toBe(3);
  });
});

describe('WhatsAppGroupAdapter (I1, I2, I3, I4)', () => {
  it('drops DMs, status@broadcast, newsletters, and non-whitelisted groups immediately (I1)', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onGroupMessage = vi.fn();
    const onSelfCommand = vi.fn();
    adapter.setHandlers({ onGroupMessage, onSelfCommand });

    const msgs: WAMessage[] = [
      { key: { remoteJid: '6280000000055@s.whatsapp.net', id: 'dm-1', fromMe: false }, message: { conversation: 'hi' } },
      { key: { remoteJid: '999999@lid', id: 'dm-2', fromMe: false }, message: { conversation: 'hi' } },
      { key: { remoteJid: 'status@broadcast', id: 'st-1', fromMe: false }, message: { conversation: 'status' } },
      { key: { remoteJid: '12345@newsletter', id: 'nl-1', fromMe: false }, message: { conversation: 'news' } },
      { key: { remoteJid: OTHER_GROUP, id: 'grp-other', fromMe: false }, message: { conversation: 'nope' } },
    ];

    for (const m of msgs) {
      await adapter.handleUpsertMessage(m);
    }

    expect(onGroupMessage).not.toHaveBeenCalled();
    expect(onSelfCommand).not.toHaveBeenCalled();
  });

  it('routes Note-to-Self !guard commands and skips bot echo messages', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onSelfCommand = vi.fn();
    adapter.setHandlers({ onSelfCommand });

    await adapter.handleUpsertMessage({
      key: { remoteJid: OWN_PN, id: 'cmd-1', fromMe: true },
      message: { conversation: '!guard status' },
    });
    expect(onSelfCommand).toHaveBeenCalledTimes(1);

    // Non-!guard personal note is ignored.
    await adapter.handleUpsertMessage({
      key: { remoteJid: OWN_PN, id: 'note-1', fromMe: true },
      message: { conversation: 'grocery list' },
    });
    expect(onSelfCommand).toHaveBeenCalledTimes(1);

    // Sent owner alert ID is tracked as botSentId and never loops back.
    await adapter.sendOwnerAlert('status ok');
    await adapter.handleUpsertMessage({
      key: { remoteJid: OWN_PN, id: 'bot-sent-1', fromMe: true },
      message: { conversation: '!guard status' },
    });
    expect(onSelfCommand).toHaveBeenCalledTimes(1);
  });

  it('decodes raw CB:message <unavailable type="view_once"/> stanzas for whitelisted groups and deduplicates', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onGroupMessage = vi.fn();
    adapter.setHandlers({ onGroupMessage });

    const voNode: BinaryNode = {
      tag: 'message',
      attrs: {
        from: WHITELISTED_GROUP,
        participant: '6280000000055@s.whatsapp.net',
        id: 'vo-stanza-1',
        t: '1700000000',
        mediatype: 'image',
      },
      content: [
        {
          tag: 'unavailable',
          attrs: { type: 'view_once' },
        },
      ],
    };

    await adapter.handleRawMessageNode(voNode);
    await adapter.handleRawMessageNode(voNode); // duplicate must be deduped

    expect(onGroupMessage).toHaveBeenCalledTimes(1);
    expect(onGroupMessage.mock.calls[0]?.[0]?.payload?.isViewOnce).toBe(true);
    expect(onGroupMessage.mock.calls[0]?.[0]?.payload?.viewOnceMedia).toBe('image');

    // Non-whitelisted group stanza must be ignored.
    await adapter.handleRawMessageNode({
      ...voNode,
      attrs: { ...voNode.attrs, from: OTHER_GROUP, id: 'vo-stanza-other' },
    });
    expect(onGroupMessage).toHaveBeenCalledTimes(1);
  });

  it('normalizes device-suffixed @lid and @s.whatsapp.net participants on raw view_once stanzas', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onGroupMessage = vi.fn();
    adapter.setHandlers({ onGroupMessage });

    const lidNode: BinaryNode = {
      tag: 'message',
      attrs: {
        from: WHITELISTED_GROUP,
        participant: '123456789:14@lid',
        id: 'vo-lid-device',
        t: '1700000000',
        mediatype: 'video',
      },
      content: [{ tag: 'unavailable', attrs: { type: 'view_once' } }],
    };

    const pnNode: BinaryNode = {
      tag: 'message',
      attrs: {
        from: WHITELISTED_GROUP,
        participant: '6281234567890:3@s.whatsapp.net',
        id: 'vo-pn-device',
        t: '1700000001',
        mediatype: 'image',
      },
      content: [{ tag: 'unavailable', attrs: { type: 'view_once' } }],
    };

    await adapter.handleRawMessageNode(lidNode);
    await adapter.handleRawMessageNode(pnNode);

    expect(onGroupMessage).toHaveBeenCalledTimes(2);
    expect(onGroupMessage.mock.calls[0]?.[0]?.deleteKey).toEqual({
      remoteJid: WHITELISTED_GROUP,
      id: 'vo-lid-device',
      fromMe: false,
      participant: '123456789@lid',
    });
    expect(onGroupMessage.mock.calls[1]?.[0]?.deleteKey).toEqual({
      remoteJid: WHITELISTED_GROUP,
      id: 'vo-pn-device',
      fromMe: false,
      participant: '6281234567890@s.whatsapp.net',
    });
  });

  it('caches group admin metadata with TTL and fails closed on error (I2)', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
      adminCacheTtlMs: 60_000,
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const first = await adapter.getGroupAdmins(WHITELISTED_GROUP, 1_000);
    const second = await adapter.getGroupAdmins(WHITELISTED_GROUP, 2_000);
    expect(first.status).toBe('ready');
    expect(second.status).toBe('ready');
    expect(sock.groupMetadata).toHaveBeenCalledTimes(1);

    adapter.invalidateGroupAdminCache(WHITELISTED_GROUP);
    sock.groupMetadata.mockRejectedValueOnce(new Error('rate-overlimit'));
    const failed = await adapter.getGroupAdmins(WHITELISTED_GROUP, 3_000);
    expect(failed.status).toBe('unavailable');
  });

  it('clears groupAdminCache and refreshes ownJids on handleConnectionOpen (I2)', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
      adminCacheTtlMs: 60_000,
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const first = await adapter.getGroupAdmins(WHITELISTED_GROUP, 1_000);
    expect(first.status).toBe('ready');
    expect(sock.groupMetadata).toHaveBeenCalledTimes(1);

    adapter.handleConnectionOpen({
      id: '6280000000000:7@s.whatsapp.net',
      lid: '222222:3@lid',
    });

    expect([...adapter.getOwnJids()]).toEqual([
      '6280000000000@s.whatsapp.net',
      '222222@lid',
    ]);

    // Within original TTL, reconnect must still trigger a fresh groupMetadata call.
    const afterReconnect = await adapter.getGroupAdmins(WHITELISTED_GROUP, 2_000);
    expect(afterReconnect.status).toBe('ready');
    expect(sock.groupMetadata).toHaveBeenCalledTimes(2);
  });

  it('records botRevokedIds before sending deleteMessage and blocks non-whitelisted deletes', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    await expect(
      adapter.deleteMessage(OTHER_GROUP, {
        remoteJid: OTHER_GROUP,
        id: 'm-other',
        fromMe: false,
      })
    ).rejects.toThrow(/whitelisted/);

    await adapter.deleteMessage(WHITELISTED_GROUP, {
      remoteJid: WHITELISTED_GROUP,
      id: 'm-offense',
      fromMe: false,
      participant: '6280000000055@s.whatsapp.net',
    });
    expect(adapter.isBotRevokedMessage('m-offense')).toBe(true);
    expect(sock.sendMessage).toHaveBeenCalledWith(WHITELISTED_GROUP, {
      delete: {
        remoteJid: WHITELISTED_GROUP,
        id: 'm-offense',
        fromMe: false,
        participant: '6280000000055@s.whatsapp.net',
      },
    });

    await adapter.deleteMessage(WHITELISTED_GROUP, {
      remoteJid: WHITELISTED_GROUP,
      id: 'm-offense-lid-device',
      fromMe: false,
      participant: '123456789:14@lid',
    });
    expect(sock.sendMessage).toHaveBeenCalledWith(WHITELISTED_GROUP, {
      delete: {
        remoteJid: WHITELISTED_GROUP,
        id: 'm-offense-lid-device',
        fromMe: false,
        participant: '123456789@lid',
      },
    });

    await adapter.deleteMessage(WHITELISTED_GROUP, {
      remoteJid: WHITELISTED_GROUP,
      id: 'm-offense-pn-device',
      fromMe: false,
      participant: '6281234567890:3@s.whatsapp.net',
    });
    expect(sock.sendMessage).toHaveBeenCalledWith(WHITELISTED_GROUP, {
      delete: {
        remoteJid: WHITELISTED_GROUP,
        id: 'm-offense-pn-device',
        fromMe: false,
        participant: '6281234567890@s.whatsapp.net',
      },
    });
  });

  it('decodes raw <unavailable type="*audio_sticker*"/> stanzas in whitelisted groups and ignores non-whitelisted/DMs', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onGroupMessage = vi.fn();
    adapter.setHandlers({ onGroupMessage });

    const audioStickerNode: BinaryNode = {
      tag: 'message',
      attrs: {
        from: WHITELISTED_GROUP,
        participant: '6280000000055@s.whatsapp.net',
        id: 'as-stanza-1',
        t: '1700000000',
      },
      content: [
        {
          tag: 'unavailable',
          attrs: { type: 'audio_sticker_fanout' },
        },
      ],
    };

    await adapter.handleRawMessageNode(audioStickerNode);
    await adapter.handleRawMessageNode(audioStickerNode); // dedup

    expect(onGroupMessage).toHaveBeenCalledTimes(1);
    const payload = onGroupMessage.mock.calls[0]?.[0]?.payload;
    expect(payload?.kind).toBe('sticker');
    expect(payload?.isSticker).toBe(true);
    expect(payload?.hasAudioStickerIndicator).toBe(true);
    expect(payload?.audioStickerReason).toBe('unavailable_audio_sticker_stanza');

    // Non-whitelisted group and DM must be dropped.
    await adapter.handleRawMessageNode({
      ...audioStickerNode,
      attrs: { ...audioStickerNode.attrs, from: OTHER_GROUP, id: 'as-other' },
    });
    await adapter.handleRawMessageNode({
      ...audioStickerNode,
      attrs: { ...audioStickerNode.attrs, from: '6280000000055@s.whatsapp.net', id: 'as-dm' },
    });
    expect(onGroupMessage).toHaveBeenCalledTimes(1);
  });

  it('logs sanitized metadata for other <unavailable> stanzas only inside whitelisted groups', async () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const logger = pino({ level: 'info' }, sink);

    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger,
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onGroupMessage = vi.fn();
    adapter.setHandlers({ onGroupMessage });

    const otherUnavailable: BinaryNode = {
      tag: 'message',
      attrs: {
        from: WHITELISTED_GROUP,
        participant: '6280000000055@s.whatsapp.net',
        id: 'unavail-1',
        mediatype: 'sticker',
      },
      content: [
        { tag: 'unavailable', attrs: { type: 'bot_unavailable_fanout' } },
        { tag: 'meta', attrs: {} },
      ],
    };

    await adapter.handleRawMessageNode(otherUnavailable);
    await adapter.handleRawMessageNode({
      ...otherUnavailable,
      attrs: { ...otherUnavailable.attrs, from: OTHER_GROUP, id: 'unavail-other' },
    });
    await adapter.handleRawMessageNode({
      ...otherUnavailable,
      attrs: { ...otherUnavailable.attrs, from: '6280000000055@s.whatsapp.net', id: 'unavail-dm' },
    });

    expect(onGroupMessage).not.toHaveBeenCalled();
    const lines = chunks.join('').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('bot_unavailable_fanout');
    expect(lines[0]).toContain('sticker');
    expect(lines[0]).toContain('meta');
    expect(lines[0]).not.toContain(WHITELISTED_GROUP);
    expect(lines[0]).not.toContain('6280000000055@s.whatsapp.net');
    expect(lines[0]).not.toContain(OTHER_GROUP);
  });

  it('creates Baileys child logger with level option set to warn', () => {
    const chunks: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(chunk.toString());
        cb();
      },
    });
    const baseLogger = pino({ level: 'debug' }, sink);
    const baileysLogger = createBaileysLogger(baseLogger);

    baileysLogger.info('should be suppressed');
    baileysLogger.warn('should be emitted');

    const lines = chunks.join('').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as { module?: string; level?: number; msg?: string };
    expect(parsed.module).toBe('baileys');
    expect(parsed.level).toBe(40);
    expect(parsed.msg).toBe('should be emitted');
  });

  it('caches ordinary video/audio messages in bounded FIFO and enriches quotedTarget', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
      dedupCacheSize: 2,
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onGroupMessage = vi.fn();
    adapter.setHandlers({ onGroupMessage });

    // Ordinary video cached with timestamp.
    await adapter.handleUpsertMessage({
      key: {
        remoteJid: WHITELISTED_GROUP,
        id: 'vid-1',
        fromMe: false,
        participant: '444444:2@lid',
        participantAlt: '6280000000055@s.whatsapp.net',
      },
      messageTimestamp: 1700000100,
      message: { videoMessage: { seconds: 10, gifPlayback: false } },
    });

    // Reply quoting cached vid-1 receives full target info and timestamp.
    await adapter.handleUpsertMessage({
      key: {
        remoteJid: WHITELISTED_GROUP,
        id: 'rep-1',
        fromMe: false,
        participant: '6280000000066@s.whatsapp.net',
      },
      messageTimestamp: 1700000110,
      message: {
        extendedTextMessage: {
          text: '@bot report',
          contextInfo: {
            stanzaId: 'vid-1',
            participant: '444444:2@lid',
            mentionedJid: [OWN_PN],
            quotedMessage: { videoMessage: { seconds: 10 } },
          },
        },
      },
    });

    const cachedReply = onGroupMessage.mock.calls[1]?.[0];
    expect(cachedReply?.quotedTarget).toEqual({
      messageId: 'vid-1',
      targetJid: '6280000000055@s.whatsapp.net',
      targetAliases: ['444444@lid', '6280000000055@s.whatsapp.net'],
      deleteKey: {
        remoteJid: WHITELISTED_GROUP,
        id: 'vid-1',
        fromMe: false,
        participant: '444444@lid',
      },
      timestamp: 1700000100 * 1000,
      kind: 'video',
      isGifPlayback: false,
      isViewOnce: false,
    });

    // Uncached reply falls back with timestamp: undefined.
    await adapter.handleUpsertMessage({
      key: {
        remoteJid: WHITELISTED_GROUP,
        id: 'rep-uncached',
        fromMe: false,
        participant: '6280000000066@s.whatsapp.net',
      },
      message: {
        extendedTextMessage: {
          text: '@bot old',
          contextInfo: {
            stanzaId: 'old-vid-999',
            participant: '6280000000077:3@s.whatsapp.net',
            mentionedJid: [OWN_PN],
            quotedMessage: { videoMessage: { seconds: 8 } },
          },
        },
      },
    });

    const uncachedReply = onGroupMessage.mock.calls[2]?.[0];
    expect(uncachedReply?.quotedTarget?.messageId).toBe('old-vid-999');
    expect(uncachedReply?.quotedTarget?.timestamp).toBeUndefined();
    expect(uncachedReply?.quotedTarget?.targetJid).toBe('6280000000077@s.whatsapp.net');
  });

  it('routes decrypted pollUpdates in whitelisted groups only and base64-encodes selectedOptions', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onPollVote = vi.fn();
    adapter.setHandlers({ onPollVote });

    const optionBytes = new Uint8Array([1, 2, 3, 4]);
    await adapter.handleMessagesUpdate([
      {
        key: { remoteJid: OTHER_GROUP, id: 'poll-other', fromMe: true },
        update: {
          pollUpdates: [
            {
              pollUpdateMessageKey: {
                remoteJid: OTHER_GROUP,
                id: 'v-other',
                fromMe: false,
                participant: '6280000000055@s.whatsapp.net',
              },
              vote: { selectedOptions: [optionBytes] },
              senderTimestampMs: 12345,
            },
          ],
        },
      },
      {
        key: { remoteJid: WHITELISTED_GROUP, id: 'poll-1', fromMe: true },
        update: {
          pollUpdates: [
            {
              pollUpdateMessageKey: {
                remoteJid: WHITELISTED_GROUP,
                id: 'v-1',
                fromMe: false,
                participant: '555555:1@lid',
                participantAlt: '6280000000088@s.whatsapp.net',
              },
              vote: { selectedOptions: [optionBytes] },
              senderTimestampMs: 1700000500000,
            },
            {
              pollUpdateMessageKey: {
                remoteJid: WHITELISTED_GROUP,
                id: 'v-self',
                fromMe: true,
              },
              vote: { selectedOptions: [] },
              senderTimestampMs: 1700000501000,
            },
          ],
        },
      },
    ]);

    expect(onPollVote).toHaveBeenCalledTimes(2);
    expect(onPollVote.mock.calls[0]?.[0]).toEqual({
      channel: 'whatsapp',
      groupJid: WHITELISTED_GROUP,
      pollMessageId: 'poll-1',
      voterJid: '6280000000088@s.whatsapp.net',
      voterAliases: ['555555@lid', '6280000000088@s.whatsapp.net'],
      fromMe: false,
      selectedOptionHashes: [Buffer.from(optionBytes).toString('base64')],
      senderTimestampMs: 1700000500000,
    });
    expect(onPollVote.mock.calls[1]?.[0]).toMatchObject({
      pollMessageId: 'poll-1',
      voterJid: OWN_PN,
      fromMe: true,
      selectedOptionHashes: [],
    });
  });

  it('enforces I1 whitelist and botSentIds tracking on sendGroupMessage and sendGroupPoll', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onGroupMessage = vi.fn();
    adapter.setHandlers({ onGroupMessage });

    await expect(adapter.sendGroupMessage(OTHER_GROUP, 'nope')).rejects.toThrow(/whitelisted/);
    await expect(
      adapter.sendGroupPoll(OTHER_GROUP, {
        name: 'nope',
        values: ['A', 'B'],
        selectableCount: 1,
        messageSecret: new Uint8Array(32),
      })
    ).rejects.toThrow(/whitelisted/);

    sock.sendMessage
      .mockResolvedValueOnce({ key: { id: 'sent-msg-1' } })
      .mockResolvedValueOnce({ key: { id: 'sent-poll-1' } });

    const msgId = await adapter.sendGroupMessage(WHITELISTED_GROUP, 'hello', {
      quotedKey: {
        remoteJid: WHITELISTED_GROUP,
        id: 'vid-1',
        fromMe: false,
        participant: '6280000000055:2@s.whatsapp.net',
      },
    });
    const pollId = await adapter.sendGroupPoll(WHITELISTED_GROUP, {
      name: 'Vote?',
      values: ['Keluarkan', 'Pertahankan'],
      selectableCount: 1,
      messageSecret: new Uint8Array(32).fill(7),
    });

    expect(msgId).toBe('sent-msg-1');
    expect(pollId).toBe('sent-poll-1');

    // Echoes of botSentIds must never re-enter onGroupMessage (I3).
    await adapter.handleUpsertMessage({
      key: { remoteJid: WHITELISTED_GROUP, id: 'sent-msg-1', fromMe: true },
      message: { conversation: 'hello' },
    });
    await adapter.handleUpsertMessage({
      key: { remoteJid: WHITELISTED_GROUP, id: 'sent-poll-1', fromMe: true },
      message: { conversation: 'poll echo' },
    });
    expect(onGroupMessage).not.toHaveBeenCalled();
  });

  it('enforces I2 defense-in-depth with LID/PN matching in removeGroupParticipant', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    sock.groupMetadata.mockResolvedValue({
      id: WHITELISTED_GROUP,
      owner: '6280000000001@s.whatsapp.net',
      ownerPn: '6280000000001@s.whatsapp.net',
      participants: [
        {
          id: '111222@lid',
          lid: '111222@lid',
          phoneNumber: '6280000000002@s.whatsapp.net',
          admin: 'admin',
        },
        {
          id: '333444@lid',
          lid: '333444@lid',
          phoneNumber: '6280000000055@s.whatsapp.net',
          admin: null,
        },
      ],
    });
    adapter.attachSocketForTest(sock, [OWN_PN]);

    // I1: non-whitelisted group rejected.
    await expect(
      adapter.removeGroupParticipant(OTHER_GROUP, '6280000000055@s.whatsapp.net')
    ).rejects.toThrow(/whitelisted/);

    // I2: bot self rejected.
    await expect(
      adapter.removeGroupParticipant(WHITELISTED_GROUP, OWN_PN)
    ).rejects.toThrow(/bot self/);

    // I2: owner rejected.
    await expect(
      adapter.removeGroupParticipant(WHITELISTED_GROUP, '6280000000001@s.whatsapp.net')
    ).rejects.toThrow(/owner or admin/);

    // I2: admin matched via phoneNumber/LID alias rejected.
    await expect(
      adapter.removeGroupParticipant(WHITELISTED_GROUP, '6280000000002@s.whatsapp.net')
    ).rejects.toThrow(/owner or admin/);
    await expect(
      adapter.removeGroupParticipant(WHITELISTED_GROUP, '111222:4@lid')
    ).rejects.toThrow(/owner or admin/);

    // Absent member returns already_left.
    expect(
      await adapter.removeGroupParticipant(WHITELISTED_GROUP, '6280000000099@s.whatsapp.net')
    ).toBe('already_left');
    expect(sock.groupParticipantsUpdate).not.toHaveBeenCalled();

    // Regular member matched by PN removes using fresh participant.id (LID).
    sock.groupParticipantsUpdate.mockResolvedValueOnce([{ jid: '333444@lid', status: '200' }]);
    expect(
      await adapter.removeGroupParticipant(WHITELISTED_GROUP, '6280000000055@s.whatsapp.net')
    ).toBe('removed');
    expect(sock.groupParticipantsUpdate).toHaveBeenCalledWith(
      WHITELISTED_GROUP,
      ['333444@lid'],
      'remove'
    );

    // Status '404' maps to already_left.
    sock.groupParticipantsUpdate.mockResolvedValueOnce([{ jid: '333444@lid', status: '404' }]);
    expect(
      await adapter.removeGroupParticipant(WHITELISTED_GROUP, '6280000000055@s.whatsapp.net')
    ).toBe('already_left');

    // Status '403' throws sanitized error without raw JID.
    sock.groupParticipantsUpdate.mockResolvedValueOnce([{ jid: '333444@lid', status: '403' }]);
    await expect(
      adapter.removeGroupParticipant(WHITELISTED_GROUP, '6280000000055@s.whatsapp.net')
    ).rejects.toThrow('Participant removal failed with status 403');
  });

  it('wires makeWASocket getMessage to getPollMessageSecret for whitelisted groups only', async () => {
    const secret = new Uint8Array(32).fill(42);
    const getPollMessageSecret = vi.fn().mockResolvedValue(secret);
    const mockSock = {
      ev: { on: vi.fn() },
      ws: { on: vi.fn() },
      end: vi.fn(),
      user: { id: OWN_PN },
      authState: { creds: { me: { id: OWN_PN } } },
    };

    baileysMocks.makeWASocket.mockReturnValue(mockSock as never);
    baileysMocks.useMultiFileAuthState.mockResolvedValue({
      state: { creds: {}, keys: {} },
      saveCreds: vi.fn(),
    } as never);
    baileysMocks.fetchLatestBaileysVersion.mockResolvedValue({
      version: [2, 3000, 1],
      isLatest: true,
    } as never);

    try {
      const adapter = new WhatsAppGroupAdapter({
        authDir: '/tmp/heimdall-test-auth-secret',
        whitelistedGroupJids: [WHITELISTED_GROUP],
        logger: pino({ level: 'silent' }),
      });
      adapter.setHandlers({ getPollMessageSecret });
      await adapter.start();

      const socketConfig = baileysMocks.makeWASocket.mock.calls[0]?.[0];
      expect(socketConfig?.getMessage).toBeDefined();

      // Missing remoteJid fails closed without calling repo.
      const missingRemoteResult = await socketConfig!.getMessage!({
        id: 'poll-1',
        fromMe: true,
      });
      expect(missingRemoteResult).toBeUndefined();
      expect(getPollMessageSecret).not.toHaveBeenCalled();

      // Non-whitelisted group returns undefined without calling repo.
      const otherResult = await socketConfig!.getMessage!({
        remoteJid: OTHER_GROUP,
        id: 'poll-1',
        fromMe: true,
      });
      expect(otherResult).toBeUndefined();
      expect(getPollMessageSecret).not.toHaveBeenCalled();

      // Whitelisted group returns messageContextInfo.messageSecret.
      const result = await socketConfig!.getMessage!({
        remoteJid: WHITELISTED_GROUP,
        id: 'poll-1',
        fromMe: true,
      });
      expect(getPollMessageSecret).toHaveBeenCalledWith('poll-1');
      expect(result).toEqual({ messageContextInfo: { messageSecret: secret } });

      await adapter.stop();
    } finally {
      baileysMocks.makeWASocket.mockReset();
      baileysMocks.useMultiFileAuthState.mockReset();
      baileysMocks.fetchLatestBaileysVersion.mockReset();
    }
  });

  it('skips malformed pollUpdate entries without aborting the batch', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const sock = createMockSocket();
    adapter.attachSocketForTest(sock, [OWN_PN]);

    const onPollVote = vi.fn();
    adapter.setHandlers({ onPollVote });

    const optionBytes = new Uint8Array([9, 8, 7]);
    await adapter.handleMessagesUpdate([
      {
        key: { remoteJid: WHITELISTED_GROUP, id: 'poll-batch', fromMe: true },
        update: {
          pollUpdates: [
            {
              pollUpdateMessageKey: {
                remoteJid: WHITELISTED_GROUP,
                id: 'v-bad',
                fromMe: false,
                participant: '6280000000081@s.whatsapp.net',
              },
              vote: { selectedOptions: 'not-an-array' as unknown as Uint8Array[] },
              senderTimestampMs: 1000,
            },
            {
              pollUpdateMessageKey: {
                remoteJid: WHITELISTED_GROUP,
                id: 'v-good',
                fromMe: false,
                participant: '6280000000082@s.whatsapp.net',
              },
              vote: { selectedOptions: [optionBytes] },
              senderTimestampMs: 1001,
            },
          ],
        },
      },
    ]);

    expect(onPollVote).toHaveBeenCalledTimes(1);
    expect(onPollVote.mock.calls[0]?.[0]?.voterJid).toBe('6280000000082@s.whatsapp.net');
  });

  it('invokes onConnectionOpen handler non-fatally when WhatsApp connects', async () => {
    const adapter = new WhatsAppGroupAdapter({
      authDir: './data/test-auth',
      whitelistedGroupJids: [WHITELISTED_GROUP],
      logger: pino({ level: 'silent' }),
    });
    const onConnectionOpen = vi.fn().mockRejectedValueOnce(new Error('boom'));
    adapter.setHandlers({ onConnectionOpen });

    expect(() =>
      adapter.handleConnectionOpen({ id: '6280000000000:1@s.whatsapp.net' })
    ).not.toThrow();
    await new Promise((r) => setTimeout(r, 10));
    expect(onConnectionOpen).toHaveBeenCalledTimes(1);
  });
});
