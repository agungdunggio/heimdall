import type { BinaryNode, WAMessage, WASocket } from '@whiskeysockets/baileys';
import pino from 'pino';
import { describe, expect, it, vi } from 'vitest';
import { WhatsAppGroupAdapter } from '../src/channels/whatsapp/client.js';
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
  });
});
