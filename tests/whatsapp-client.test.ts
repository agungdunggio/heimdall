import { Writable } from 'node:stream';
import type { BinaryNode, WAMessage, WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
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
});
