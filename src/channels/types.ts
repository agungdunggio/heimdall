export type ViewOnceMediaKind = 'image' | 'video' | 'audio' | 'unknown';

export type InspectedMediaKind =
  | 'view_once'
  | 'ptv'
  | 'video'
  | 'audio'
  | 'sticker'
  | 'image'
  | 'document'
  | 'protocol_revoke'
  | 'text'
  | 'unknown';

/**
 * Privacy-safe structural context extracted from a reply's `contextInfo`.
 * Never includes reply text, quoted captions, media keys, URLs, or buffers (I6).
 */
export interface QuotedMediaContext {
  stanzaId: string;
  participant?: string;
  kind: 'video' | 'audio' | 'other';
  isGifPlayback: boolean;
  isViewOnce: boolean;
}

/**
 * Resolved target metadata for a quoted message enriched by the channel adapter.
 */
export interface QuotedTargetInfo {
  messageId: string;
  targetJid: string;
  targetAliases: string[];
  deleteKey: GroupMessageKey;
  timestamp?: number;
  kind: 'video' | 'audio' | 'other';
  isGifPlayback: boolean;
  isViewOnce: boolean;
}

/**
 * Privacy-safe structural metadata extracted from a WhatsApp message.
 * Never includes private message text, captions, media keys, URLs, or buffers (I4, I6).
 */
export interface InspectedPayload {
  kind: InspectedMediaKind;
  hasMedia: boolean;
  topLevelKeys: string[];
  wrapperChain: string[];
  viewOnceMedia?: ViewOnceMediaKind;
  isViewOnce: boolean;
  isPtvVideoNote: boolean;
  isAudioMessage: boolean;
  audioPtt: boolean;
  isSticker: boolean;
  isAnimatedSticker: boolean;
  isLottieSticker: boolean;
  isAvatarSticker: boolean;
  isAiSticker: boolean;
  hasAudioStickerIndicator: boolean;
  audioStickerReason?: string;
  isGifPlayback: boolean;
  durationSeconds?: number;
  mimeType?: string;
  fileLengthBytes?: number;
  hasCaption: boolean;
  isProtocolRevoke: boolean;
  protocolRevokeTargetId?: string;
  mentionedJids?: string[];
  quotedContext?: QuotedMediaContext;
  malformed?: boolean;
}

export type GroupAdminSnapshot =
  | {
      status: 'ready';
      ownerJids: ReadonlySet<string>;
      adminJids: ReadonlySet<string>;
      fetchedAt: number;
    }
  | {
      status: 'unavailable';
      reason: string;
    };

export interface GroupMessageKey {
  remoteJid: string;
  id: string;
  fromMe: boolean;
  participant?: string;
}

export interface IncomingGroupMessage {
  channel: string;
  groupJid: string;
  messageId: string;
  senderJid: string;
  /** Additional normalized JID candidates (e.g. raw @lid / participantAlt PN) for I2 immunity checks. */
  senderAliases?: readonly string[];
  fromMe: boolean;
  deleteKey: GroupMessageKey;
  payload: InspectedPayload;
  quotedTarget?: QuotedTargetInfo;
  timestamp: number;
}

export interface IncomingPollVoteEvent {
  channel: string;
  groupJid: string;
  pollMessageId: string;
  voterJid: string;
  voterAliases: string[];
  fromMe: boolean;
  selectedOptionHashes: string[];
  senderTimestampMs: number;
}

export type RemoveParticipantResult = 'removed' | 'already_left';

export interface SelfCommandEvent {
  channel: string;
  chatId: string;
  messageId: string;
  text: string;
  isNoteToSelf: boolean;
}

export interface GroupChannelHandlers {
  onGroupMessage?: (msg: IncomingGroupMessage) => void | Promise<void>;
  onSelfCommand?: (event: SelfCommandEvent) => void | Promise<void>;
  onPollVote?: (event: IncomingPollVoteEvent) => void | Promise<void>;
  getPollMessageSecret?: (pollMessageId: string) => Promise<Uint8Array | undefined>;
  onConnectionOpen?: () => void | Promise<void>;
}

export interface GroupChannelAdapter {
  readonly name: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  getOwnJids(): ReadonlySet<string>;
  getGroupAdmins(groupJid: string): Promise<GroupAdminSnapshot>;
  invalidateGroupAdminCache(groupJid?: string): void;
  deleteMessage(groupJid: string, key: GroupMessageKey): Promise<void>;
  sendGroupMessage(
    groupJid: string,
    text: string,
    options?: { quotedKey?: GroupMessageKey }
  ): Promise<string | undefined>;
  sendGroupPoll(
    groupJid: string,
    input: {
      name: string;
      values: string[];
      selectableCount: number;
      messageSecret: Uint8Array;
    }
  ): Promise<string | undefined>;
  removeGroupParticipant(
    groupJid: string,
    targetJid: string,
    targetAliases?: readonly string[]
  ): Promise<RemoveParticipantResult>;
  isBotRevokedMessage(messageId: string): boolean;
  sendOwnerAlert(text: string): Promise<void>;
  setHandlers(handlers: GroupChannelHandlers): void;
}
