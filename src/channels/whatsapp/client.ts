import { mkdirSync } from 'node:fs';
import {
  cleanMessage,
  decodeMessageNode,
  DisconnectReason,
  fetchLatestBaileysVersion,
  getBinaryNodeChild,
  makeWASocket,
  useMultiFileAuthState,
  type BinaryNode,
  type GroupMetadata,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';
import type { Logger } from 'pino';
import qrcode from 'qrcode-terminal';
import type {
  GroupAdminSnapshot,
  GroupChannelAdapter,
  GroupChannelHandlers,
  GroupMessageKey,
  ViewOnceMediaKind,
} from '../types.js';
import {
  extractNoteToSelfCommandText,
  inspectWhatsAppMessage,
  parseViewOnceMediaHint,
} from './inspect.js';
import {
  BoundedFifoMap,
  BoundedFifoSet,
  isGroupJid,
  isIgnoredBroadcastOrChannel,
  isLidJid,
  resolveCanonicalJid,
  stripDeviceSuffix,
} from './jid.js';

export const DEFAULT_DEDUP_CACHE_SIZE = 500;
export const DEFAULT_GROUP_CACHE_SIZE = 100;
export const DEFAULT_ADMIN_CACHE_TTL_MS = 5 * 60_000;

/**
 * Creates a Baileys child logger with Pino's level passed in the options argument (not as a log field).
 */
export function createBaileysLogger(logger: Logger): Logger {
  return logger.child({ module: 'baileys' }, { level: 'warn' });
}

interface CachedAdminSnapshot {
  ownerJids: ReadonlySet<string>;
  adminJids: ReadonlySet<string>;
  fetchedAt: number;
}

export interface WhatsAppGroupAdapterOptions {
  authDir: string;
  whitelistedGroupJids: string[];
  logger: Logger;
  dedupCacheSize?: number;
  adminCacheSize?: number;
  adminCacheTtlMs?: number;
}

export class WhatsAppGroupAdapter implements GroupChannelAdapter {
  readonly name = 'whatsapp';

  private sock: WASocket | null = null;
  private handlers: GroupChannelHandlers = {};
  private stopped = false;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private ownJids = new Set<string>();

  private readonly whitelistedGroupJidSet: Set<string>;
  private readonly botSentIds: BoundedFifoSet<string>;
  private readonly botRevokedIds: BoundedFifoSet<string>;
  private readonly handledMessageIds: BoundedFifoSet<string>;
  private readonly lidToPn = new Map<string, string>();
  private readonly groupAdminCache: BoundedFifoMap<string, CachedAdminSnapshot>;
  private readonly adminCacheTtlMs: number;
  private readonly maxLidCacheSize: number;

  constructor(private readonly options: WhatsAppGroupAdapterOptions) {
    const dedupSize = options.dedupCacheSize ?? DEFAULT_DEDUP_CACHE_SIZE;
    const adminCacheSize = options.adminCacheSize ?? DEFAULT_GROUP_CACHE_SIZE;
    this.adminCacheTtlMs = options.adminCacheTtlMs ?? DEFAULT_ADMIN_CACHE_TTL_MS;
    this.maxLidCacheSize = dedupSize;

    this.whitelistedGroupJidSet = new Set(
      options.whitelistedGroupJids.map(stripDeviceSuffix).filter(isGroupJid)
    );
    this.botSentIds = new BoundedFifoSet(dedupSize);
    this.botRevokedIds = new BoundedFifoSet(dedupSize);
    this.handledMessageIds = new BoundedFifoSet(dedupSize);
    this.groupAdminCache = new BoundedFifoMap(adminCacheSize);
  }

  setHandlers(handlers: GroupChannelHandlers): void {
    this.handlers = handlers;
  }

  getOwnJids(): ReadonlySet<string> {
    return this.ownJids;
  }

  isBotRevokedMessage(messageId: string): boolean {
    return this.botRevokedIds.has(messageId);
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sock) {
      this.sock.end(undefined);
      this.sock = null;
    }
  }

  /**
   * Test hook to inject a mock socket and own JIDs without opening a live WhatsApp connection.
   */
  attachSocketForTest(sock: WASocket | null, ownJids: string[] = []): void {
    this.sock = sock;
    this.ownJids = new Set(ownJids.map(stripDeviceSuffix));
  }

  invalidateGroupAdminCache(groupJid?: string): void {
    if (!groupJid) {
      this.groupAdminCache.clear();
      return;
    }
    this.groupAdminCache.delete(stripDeviceSuffix(groupJid));
  }

  handleConnectionOpen(user?: { id?: string; lid?: string }): void {
    this.reconnectAttempts = 0;
    this.invalidateGroupAdminCache();
    this.ownJids = new Set<string>();
    if (user?.id) {
      this.ownJids.add(stripDeviceSuffix(user.id));
    }
    if (user?.lid) {
      this.ownJids.add(stripDeviceSuffix(user.lid));
    }
    this.options.logger.info(
      { whitelistedGroups: this.whitelistedGroupJidSet.size, ownJids: [...this.ownJids] },
      'WhatsApp connected; Heimdall group guard active.'
    );
  }

  async getGroupAdmins(groupJid: string, now = Date.now()): Promise<GroupAdminSnapshot> {
    const cleanGroupJid = stripDeviceSuffix(groupJid);
    if (!isGroupJid(cleanGroupJid) || !this.whitelistedGroupJidSet.has(cleanGroupJid)) {
      return { status: 'unavailable', reason: 'group_not_whitelisted' };
    }

    const cached = this.groupAdminCache.get(cleanGroupJid);
    if (cached && now - cached.fetchedAt < this.adminCacheTtlMs) {
      return {
        status: 'ready',
        ownerJids: cached.ownerJids,
        adminJids: cached.adminJids,
        fetchedAt: cached.fetchedAt,
      };
    }

    if (!this.sock) {
      return { status: 'unavailable', reason: 'socket_disconnected' };
    }

    try {
      const metadata: GroupMetadata = await this.sock.groupMetadata(cleanGroupJid);
      const ownerJids = new Set<string>();
      const adminJids = new Set<string>();

      const addNormalized = async (target: Set<string>, raw?: string | null) => {
        if (!raw) return;
        const clean = stripDeviceSuffix(raw);
        target.add(clean);
        if (isLidJid(clean)) {
          const resolved = await this.resolveJid(this.sock!, clean);
          target.add(resolved);
        }
      };

      await addNormalized(ownerJids, metadata.owner);
      await addNormalized(ownerJids, metadata.ownerPn);

      for (const participant of metadata.participants ?? []) {
        const isAdmin =
          participant.admin === 'admin' ||
          participant.admin === 'superadmin' ||
          participant.isAdmin === true ||
          participant.isSuperAdmin === true;
        if (!isAdmin) continue;

        await addNormalized(adminJids, participant.id);
        await addNormalized(adminJids, participant.lid);
        await addNormalized(adminJids, participant.phoneNumber);
      }

      const snapshot: CachedAdminSnapshot = {
        ownerJids,
        adminJids,
        fetchedAt: now,
      };
      this.groupAdminCache.set(cleanGroupJid, snapshot);

      return {
        status: 'ready',
        ownerJids: snapshot.ownerJids,
        adminJids: snapshot.adminJids,
        fetchedAt: snapshot.fetchedAt,
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message.slice(0, 120) : 'group_metadata_error';
      this.options.logger.warn({ reason }, 'Failed to fetch group metadata; failing closed (I2)');
      return { status: 'unavailable', reason };
    }
  }

  async deleteMessage(groupJid: string, key: GroupMessageKey): Promise<void> {
    const cleanGroupJid = stripDeviceSuffix(groupJid);
    if (!this.sock) {
      throw new Error('WhatsApp socket is not connected');
    }
    if (!isGroupJid(cleanGroupJid) || !this.whitelistedGroupJidSet.has(cleanGroupJid)) {
      throw new Error('Refusing to delete message outside whitelisted @g.us group (I1)');
    }

    // Record before sending so any echoed protocol revoke event never re-enters detection (I3).
    this.botRevokedIds.add(key.id);

    const cleanParticipant = key.participant ? stripDeviceSuffix(key.participant) : undefined;
    const sent = await this.sock.sendMessage(cleanGroupJid, {
      delete: {
        remoteJid: cleanGroupJid,
        id: key.id,
        fromMe: key.fromMe,
        ...(cleanParticipant ? { participant: cleanParticipant } : {}),
      },
    });
    const sentId = sent?.key?.id;
    if (sentId) {
      this.botSentIds.add(sentId);
    }
  }

  async sendOwnerAlert(text: string): Promise<void> {
    if (!this.sock) {
      this.options.logger.warn('WhatsApp socket unavailable; cannot send Note-to-Self alert');
      return;
    }
    const ownerJid = this.getPrimaryOwnerJid();
    if (!ownerJid) {
      this.options.logger.warn('Owner JID unavailable; cannot send Note-to-Self alert');
      return;
    }
    const sent = await this.sock.sendMessage(ownerJid, { text });
    const id = sent?.key?.id;
    if (id) {
      this.botSentIds.add(id);
    }
  }

  private getPrimaryOwnerJid(): string | undefined {
    for (const jid of this.ownJids) {
      if (jid.endsWith('@s.whatsapp.net')) return jid;
    }
    return this.ownJids.values().next().value;
  }

  private async resolveJid(
    sock: WASocket,
    rawJid: string,
    altJid?: string | null
  ): Promise<string> {
    return resolveCanonicalJid({
      rawJid,
      altJid,
      lidToPnCache: this.lidToPn,
      lidLookup: sock.signalRepository?.lidMapping,
      maxCacheSize: this.maxLidCacheSize,
    });
  }

  private async connect(): Promise<void> {
    mkdirSync(this.options.authDir, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(this.options.authDir);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
      version,
      auth: state,
      logger: createBaileysLogger(this.options.logger) as never,
      markOnlineOnConnect: false,
      syncFullHistory: false,
    });

    this.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        this.options.logger.info('Scan QR code below via WhatsApp -> Linked Devices:');
        qrcode.generate(qr, { small: true });
      }

      if (connection === 'open') {
        this.handleConnectionOpen(sock.user);
      }

      if (connection === 'close') {
        const statusCode = (
          lastDisconnect?.error as { output?: { statusCode?: number } } | undefined
        )?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (this.stopped || loggedOut) {
          this.options.logger.warn(
            { loggedOut, statusCode },
            loggedOut
              ? 'WhatsApp logged out. Delete data/auth and re-pair via QR.'
              : 'WhatsApp connection stopped.'
          );
          return;
        }

        const delayMs = Math.min(30_000, 1000 * 2 ** this.reconnectAttempts);
        this.reconnectAttempts += 1;
        this.options.logger.warn({ statusCode, delayMs }, 'WhatsApp disconnected; reconnecting...');
        this.scheduleReconnect(delayMs);
      }
    });

    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const msg of messages) {
        await this.handleUpsertMessage(msg);
      }
    });

    sock.ev.on('group-participants.update', ({ id }) => {
      if (id) this.invalidateGroupAdminCache(id);
    });

    sock.ev.on('groups.update', (updates) => {
      for (const update of updates) {
        if (update.id) this.invalidateGroupAdminCache(update.id);
      }
    });

    sock.ws?.on?.('CB:message', (node: BinaryNode) => {
      void this.handleRawMessageNode(node).catch((err) => {
        const errName = err instanceof Error ? err.name : 'Error';
        this.options.logger.debug(
          { errName },
          'Error inspecting raw WhatsApp stanza for view-once'
        );
      });
    });
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.stopped) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
    }
    this.reconnectTimer = setTimeout(() => {
      void this.connect().catch((err) => {
        const errName = err instanceof Error ? err.name : 'Error';
        const nextDelayMs = Math.min(30_000, 1000 * 2 ** this.reconnectAttempts);
        this.reconnectAttempts += 1;
        this.options.logger.warn(
          { errName, delayMs: nextDelayMs },
          'WhatsApp reconnect attempt failed; retrying...'
        );
        this.scheduleReconnect(nextDelayMs);
      });
    }, delayMs);
  }

  /**
   * Handles raw `CB:message` binary stanzas for Linked Device `<unavailable>` notifications
   * in whitelisted `@g.us` groups (I1, I4, I5, I6).
   */
  async handleRawMessageNode(node: BinaryNode): Promise<void> {
    if (!this.sock || !node?.attrs || node.attrs.offline) return;

    const from = node.attrs.from;
    if (!from || isIgnoredBroadcastOrChannel(from) || !isGroupJid(from)) {
      return;
    }

    const cleanGroupJid = stripDeviceSuffix(from);
    if (!this.whitelistedGroupJidSet.has(cleanGroupJid)) {
      return;
    }

    const unavailableNode = getBinaryNodeChild(node, 'unavailable');
    if (!unavailableNode) {
      return;
    }

    const rawUnavailableType = unavailableNode.attrs?.type;
    const unavailableType =
      typeof rawUnavailableType === 'string'
        ? rawUnavailableType.trim().toLowerCase().slice(0, 64)
        : undefined;
    const isViewOnceUnavailable = Boolean(unavailableType && unavailableType.includes('view_once'));
    const isAudioStickerUnavailable = Boolean(
      unavailableType && unavailableType.includes('audio_sticker')
    );

    if (!isViewOnceUnavailable && !isAudioStickerUnavailable) {
      const rawMediaType = node.attrs.mediatype ?? unavailableNode.attrs?.mediatype;
      const mediaType =
        typeof rawMediaType === 'string' && rawMediaType.trim().length > 0
          ? rawMediaType.trim().toLowerCase().slice(0, 64)
          : undefined;
      const childTags = Array.isArray(node.content)
        ? node.content
            .map((child) => child?.tag)
            .filter((tag): tag is string => typeof tag === 'string' && tag.length > 0)
            .slice(0, 16)
        : [];
      this.options.logger.info(
        {
          unavailableType: unavailableType || 'unknown',
          ...(mediaType ? { mediaType } : {}),
          childTags,
        },
        'Observed unsupported unavailable stanza in whitelisted group'
      );
      return;
    }

    if (getBinaryNodeChild(node, 'enc') || getBinaryNodeChild(node, 'plaintext')) {
      return;
    }

    const meId = this.sock.user?.id ?? this.sock.authState?.creds?.me?.id ?? '';
    const meLid = this.sock.user?.lid ?? this.sock.authState?.creds?.me?.lid ?? '';
    const { fullMessage } = decodeMessageNode(node, meId, meLid);
    cleanMessage(fullMessage, meId, meLid);

    if (isViewOnceUnavailable) {
      (fullMessage.key as { isViewOnce?: boolean }).isViewOnce = true;
      const viewOnceHint = parseViewOnceMediaHint(
        node.attrs.mediatype ?? unavailableNode.attrs?.mediatype
      );
      await this.handleUpsertMessage(fullMessage, viewOnceHint);
      return;
    }

    await this.handleUpsertMessage(fullMessage, undefined, true);
  }

  async handleUpsertMessage(
    msg: WAMessage,
    viewOnceHint?: ViewOnceMediaKind,
    audioStickerHint?: boolean
  ): Promise<void> {
    if (!this.sock) return;

    const rawRemoteJid = msg.key?.remoteJid;
    const messageId = msg.key?.id;
    if (!rawRemoteJid || !messageId || isIgnoredBroadcastOrChannel(rawRemoteJid)) {
      return;
    }

    const cleanRemoteJid = stripDeviceSuffix(rawRemoteJid);
    const isFromMe = Boolean(msg.key.fromMe);

    // Note-to-Self control commands (`!guard ...`) are the only non-group messages allowed through.
    if (!isGroupJid(cleanRemoteJid)) {
      if (!isFromMe || this.botSentIds.has(messageId)) {
        return;
      }
      const resolvedChatId = await this.resolveJid(
        this.sock,
        rawRemoteJid,
        msg.key.remoteJidAlt
      );
      const isNoteToSelf =
        this.ownJids.has(cleanRemoteJid) || this.ownJids.has(resolvedChatId);
      if (!isNoteToSelf) {
        return;
      }
      const text = extractNoteToSelfCommandText(msg);
      if (!text.toLowerCase().startsWith('!guard')) {
        return;
      }
      await this.handlers.onSelfCommand?.({
        channel: this.name,
        chatId: resolvedChatId,
        messageId,
        text,
        isNoteToSelf: true,
      });
      return;
    }

    // I1: Strict group whitelist gate — drop non-whitelisted groups immediately.
    if (!this.whitelistedGroupJidSet.has(cleanRemoteJid)) {
      return;
    }

    // Skip echoes from bot's own outgoing messages or bot-initiated revokes (I3).
    if (this.botSentIds.has(messageId) || this.botRevokedIds.has(messageId)) {
      return;
    }

    // Bounded FIFO deduplication (I3, I5).
    const dedupKey = `${cleanRemoteJid}:${messageId}`;
    if (this.handledMessageIds.has(dedupKey)) {
      return;
    }
    this.handledMessageIds.add(dedupKey);

    const payload = inspectWhatsAppMessage(msg, viewOnceHint, audioStickerHint);
    if (payload.isProtocolRevoke) {
      return;
    }

    const rawParticipant = msg.key.participant || msg.participant || undefined;
    const rawParticipantAlt = msg.key.participantAlt ?? undefined;
    const senderJid = isFromMe
      ? this.getPrimaryOwnerJid() ?? (rawParticipant ? stripDeviceSuffix(rawParticipant) : 'self')
      : rawParticipant
        ? await this.resolveJid(this.sock, rawParticipant, rawParticipantAlt)
        : 'unknown';

    const aliasSet = new Set<string>();
    if (rawParticipant) aliasSet.add(stripDeviceSuffix(rawParticipant));
    if (rawParticipantAlt) aliasSet.add(stripDeviceSuffix(rawParticipantAlt));
    const senderAliases = [...aliasSet];

    const tsRaw = msg.messageTimestamp;
    const tsSec = typeof tsRaw === 'number' ? tsRaw : Number(tsRaw ?? 0);
    const timestamp = Number.isFinite(tsSec) && tsSec > 0 ? tsSec * 1000 : Date.now();

    const cleanParticipant = rawParticipant ? stripDeviceSuffix(rawParticipant) : undefined;
    const deleteKey: GroupMessageKey = {
      remoteJid: cleanRemoteJid,
      id: messageId,
      fromMe: isFromMe,
      ...(cleanParticipant ? { participant: cleanParticipant } : {}),
    };

    await this.handlers.onGroupMessage?.({
      channel: this.name,
      groupJid: cleanRemoteJid,
      messageId,
      senderJid,
      senderAliases,
      fromMe: isFromMe,
      deleteKey,
      payload,
      timestamp,
    });
  }
}
