import type { WAMessage } from '@whiskeysockets/baileys';
import type { InspectedPayload, QuotedMediaContext, ViewOnceMediaKind } from '../types.js';
import { stripDeviceSuffix } from './jid.js';

type RawMessageContent = NonNullable<WAMessage['message']>;

const PROTOCOL_REVOKE_TYPE = 0;
const MAX_UNWRAP_DEPTH = 5;
const MAX_MENTIONED_JIDS = 20;
const AUDIO_FIELD_PATTERN = /audio|sound|voice/i;

const CONTEXT_INFO_FIELDS = [
  'extendedTextMessage',
  'imageMessage',
  'videoMessage',
  'audioMessage',
  'ptvMessage',
  'documentMessage',
  'stickerMessage',
  'stickerPackMessage',
  'contactMessage',
  'contactsArrayMessage',
  'locationMessage',
  'liveLocationMessage',
  'buttonsResponseMessage',
  'listResponseMessage',
  'templateButtonReplyMessage',
  'interactiveResponseMessage',
  'pollCreationMessage',
  'pollCreationMessageV2',
  'pollCreationMessageV3',
] as const;

interface RawContextInfo {
  stanzaId?: string | null;
  participant?: string | null;
  mentionedJid?: Array<string | null | undefined> | null;
  quotedMessage?: WAMessage['message'] | null;
}

function extractContextInfo(content?: RawMessageContent): RawContextInfo | undefined {
  if (!content || typeof content !== 'object') return undefined;
  for (const field of CONTEXT_INFO_FIELDS) {
    const sub = (content as Record<string, unknown>)[field];
    if (sub && typeof sub === 'object') {
      const ctx = (sub as { contextInfo?: RawContextInfo | null }).contextInfo;
      if (ctx && typeof ctx === 'object') {
        return ctx;
      }
    }
  }
  return undefined;
}

function extractMentionedJids(ctx?: RawContextInfo): string[] | undefined {
  if (!ctx || !Array.isArray(ctx.mentionedJid)) return undefined;
  const deduped = new Set<string>();
  for (const raw of ctx.mentionedJid) {
    if (typeof raw !== 'string') continue;
    const clean = stripDeviceSuffix(raw);
    if (clean && clean.includes('@')) {
      deduped.add(clean);
      if (deduped.size >= MAX_MENTIONED_JIDS) break;
    }
  }
  return deduped.size > 0 ? [...deduped] : undefined;
}

function extractQuotedContext(ctx?: RawContextInfo): QuotedMediaContext | undefined {
  if (!ctx || typeof ctx.stanzaId !== 'string') return undefined;
  const stanzaId = ctx.stanzaId.trim();
  if (!stanzaId) return undefined;

  const participant =
    typeof ctx.participant === 'string' && ctx.participant.trim().length > 0
      ? stripDeviceSuffix(ctx.participant)
      : undefined;

  const { content: quotedContent, isViewOnceWrapper } = unwrapMessageWithMeta(ctx.quotedMessage);
  const detectedViewOnce = detectViewOnceMedia(ctx.quotedMessage);
  const isViewOnce = Boolean(detectedViewOnce || isViewOnceWrapper);

  let kind: QuotedMediaContext['kind'] = 'other';
  let isGifPlayback = false;

  if (quotedContent?.videoMessage) {
    kind = 'video';
    isGifPlayback = Boolean(quotedContent.videoMessage.gifPlayback);
  } else if (quotedContent?.ptvMessage) {
    kind = 'video';
  } else if (quotedContent?.audioMessage) {
    kind = 'audio';
  } else if (detectedViewOnce === 'video') {
    kind = 'video';
  } else if (detectedViewOnce === 'audio') {
    kind = 'audio';
  }

  return {
    stanzaId,
    ...(participant ? { participant } : {}),
    kind,
    isGifPlayback,
    isViewOnce,
  };
}

export interface UnwrappedMessageMeta {
  content?: RawMessageContent;
  isViewOnceWrapper: boolean;
  audioStickerWrapper?: 'audioStickerMessage' | 'audioStickerPackMessage';
  isLottieStickerWrapper: boolean;
  wrapperChain: string[];
}

function toFiniteNonNegativeNumber(value: unknown): number | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === 'bigint') {
    const num = Number(value);
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  }
  if (typeof value === 'object' && typeof (value as { toNumber?: () => number }).toNumber === 'function') {
    const num = (value as { toNumber: () => number }).toNumber();
    return Number.isFinite(num) && num >= 0 ? num : undefined;
  }
  const coerced = Number(value);
  return Number.isFinite(coerced) && coerced >= 0 ? coerced : undefined;
}

function normalizeMimeType(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed.slice(0, 128) : undefined;
}

export function unwrapMessageWithMeta(raw?: WAMessage['message'] | null): UnwrappedMessageMeta {
  let current = raw ?? undefined;
  let isViewOnceWrapper = false;
  let audioStickerWrapper: 'audioStickerMessage' | 'audioStickerPackMessage' | undefined;
  let isLottieStickerWrapper = false;
  const wrapperChain: string[] = [];

  for (let depth = 0; depth < MAX_UNWRAP_DEPTH && current && typeof current === 'object'; depth += 1) {
    if (current.viewOnceMessage) {
      isViewOnceWrapper = true;
      wrapperChain.push('viewOnceMessage');
      current = current.viewOnceMessage.message ?? undefined;
      continue;
    }
    if (current.viewOnceMessageV2) {
      isViewOnceWrapper = true;
      wrapperChain.push('viewOnceMessageV2');
      current = current.viewOnceMessageV2.message ?? undefined;
      continue;
    }
    if (current.viewOnceMessageV2Extension) {
      isViewOnceWrapper = true;
      wrapperChain.push('viewOnceMessageV2Extension');
      current = current.viewOnceMessageV2Extension.message ?? undefined;
      continue;
    }
    if (current.ephemeralMessage) {
      wrapperChain.push('ephemeralMessage');
      current = current.ephemeralMessage.message ?? undefined;
      continue;
    }
    if (current.deviceSentMessage) {
      wrapperChain.push('deviceSentMessage');
      current = current.deviceSentMessage.message ?? undefined;
      continue;
    }
    if (current.documentWithCaptionMessage) {
      wrapperChain.push('documentWithCaptionMessage');
      current = current.documentWithCaptionMessage.message ?? undefined;
      continue;
    }
    if (current.editedMessage) {
      wrapperChain.push('editedMessage');
      current = current.editedMessage.message ?? undefined;
      continue;
    }
    if (current.associatedChildMessage) {
      wrapperChain.push('associatedChildMessage');
      current = current.associatedChildMessage.message ?? undefined;
      continue;
    }
    if (current.audioStickerMessage) {
      audioStickerWrapper ??= 'audioStickerMessage';
      wrapperChain.push('audioStickerMessage');
      current = current.audioStickerMessage.message ?? undefined;
      continue;
    }
    if (current.audioStickerPackMessage) {
      audioStickerWrapper ??= 'audioStickerPackMessage';
      wrapperChain.push('audioStickerPackMessage');
      current = current.audioStickerPackMessage.message ?? undefined;
      continue;
    }
    if (current.lottieStickerMessage) {
      isLottieStickerWrapper = true;
      wrapperChain.push('lottieStickerMessage');
      current = current.lottieStickerMessage.message ?? undefined;
      continue;
    }
    if (current.spoilerMessage) {
      wrapperChain.push('spoilerMessage');
      current = current.spoilerMessage.message ?? undefined;
      continue;
    }
    if (current.conditionalRevealMessage) {
      // In protococktail, IConditionalRevealMessage is encrypted (encPayload/encIv/revealKeyId)
      // without a .message field; only unwrap if a nested message object is actually present.
      const nested = (current.conditionalRevealMessage as { message?: RawMessageContent | null }).message;
      if (nested && typeof nested === 'object') {
        wrapperChain.push('conditionalRevealMessage');
        current = nested;
        continue;
      }
    }
    break;
  }

  return { content: current, isViewOnceWrapper, audioStickerWrapper, isLottieStickerWrapper, wrapperChain };
}

/**
 * Maps WhatsApp stanza `mediatype` hints on unavailable View Once stanzas to `ViewOnceMediaKind`.
 */
export function parseViewOnceMediaHint(mediaType?: string | null): ViewOnceMediaKind | undefined {
  const normalized = mediaType?.trim().toLowerCase();
  if (!normalized) return undefined;
  if (normalized === 'image') return 'image';
  if (normalized === 'video' || normalized === 'gif' || normalized === 'ptv') return 'video';
  if (normalized === 'audio' || normalized === 'ptt') return 'audio';
  return undefined;
}

/**
 * Detects View Once media across all known Baileys v7 wrappers and inner `viewOnce` flags.
 */
export function detectViewOnceMedia(raw?: WAMessage['message'] | null): ViewOnceMediaKind | undefined {
  const { content, isViewOnceWrapper } = unwrapMessageWithMeta(raw);

  if (content?.imageMessage && (isViewOnceWrapper || Boolean(content.imageMessage.viewOnce))) {
    return 'image';
  }
  if (content?.videoMessage && (isViewOnceWrapper || Boolean(content.videoMessage.viewOnce))) {
    return 'video';
  }
  if (content?.ptvMessage && (isViewOnceWrapper || Boolean(content.ptvMessage.viewOnce))) {
    return 'video';
  }
  if (content?.audioMessage && (isViewOnceWrapper || Boolean(content.audioMessage.viewOnce))) {
    return 'audio';
  }
  if (isViewOnceWrapper) {
    return 'unknown';
  }
  return undefined;
}

function emptyPayload(wrapperChain: string[] = [], malformed = false): InspectedPayload {
  return {
    kind: 'unknown',
    hasMedia: false,
    topLevelKeys: [],
    wrapperChain,
    isViewOnce: false,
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
    ...(malformed ? { malformed: true } : {}),
  };
}

/**
 * Inspects a WhatsApp message into strictly structural metadata.
 * Crash-safe on malformed payloads (I4) and never retains private message text or media bytes (I6).
 */
export function inspectWhatsAppMessage(
  msg: Partial<WAMessage> | null | undefined,
  viewOnceHint?: ViewOnceMediaKind,
  audioStickerHint?: boolean
): InspectedPayload {
  try {
    if (!msg || typeof msg !== 'object') {
      return emptyPayload([], true);
    }

    const {
      content,
      isViewOnceWrapper,
      audioStickerWrapper,
      isLottieStickerWrapper,
      wrapperChain,
    } = unwrapMessageWithMeta(msg.message);
    const isKeyViewOnce = Boolean((msg.key as { isViewOnce?: boolean } | undefined)?.isViewOnce);
    const detectedViewOnce = detectViewOnceMedia(msg.message);
    const viewOnceMedia =
      detectedViewOnce ??
      viewOnceHint ??
      (isKeyViewOnce || isViewOnceWrapper ? 'unknown' : undefined);

    const wrapperAudioStickerReason =
      audioStickerWrapper === 'audioStickerMessage'
        ? 'audio_sticker_wrapper'
        : audioStickerWrapper === 'audioStickerPackMessage'
          ? 'audio_sticker_pack_wrapper'
          : audioStickerHint
            ? 'unavailable_audio_sticker_stanza'
            : undefined;

    const topLevelKeys =
      content && typeof content === 'object'
        ? Object.keys(content)
            .filter((k) => {
              const v = (content as Record<string, unknown>)[k];
              return v !== null && v !== undefined;
            })
            .sort()
        : [];

    const contextInfo = extractContextInfo(content);
    const mentionedJids = extractMentionedJids(contextInfo);
    const quotedContext = extractQuotedContext(contextInfo);

    const base: InspectedPayload = {
      ...emptyPayload(wrapperChain),
      topLevelKeys,
      viewOnceMedia,
      isViewOnce: Boolean(viewOnceMedia),
      ...(mentionedJids ? { mentionedJids } : {}),
      ...(quotedContext ? { quotedContext } : {}),
    };

    if (content?.protocolMessage) {
      const protoType = content.protocolMessage.type;
      const isRevoke = protoType === PROTOCOL_REVOKE_TYPE || protoType === ('REVOKE' as never);
      if (isRevoke) {
        return {
          ...base,
          kind: 'protocol_revoke',
          isProtocolRevoke: true,
          protocolRevokeTargetId: content.protocolMessage.key?.id ?? undefined,
          mentionedJids: undefined,
          quotedContext: undefined,
        };
      }
    }

    if (viewOnceMedia) {
      const mimeSource =
        content?.imageMessage?.mimetype ??
        content?.videoMessage?.mimetype ??
        content?.ptvMessage?.mimetype ??
        content?.audioMessage?.mimetype;
      const durationSource =
        content?.videoMessage?.seconds ??
        content?.ptvMessage?.seconds ??
        content?.audioMessage?.seconds;
      const lengthSource =
        content?.imageMessage?.fileLength ??
        content?.videoMessage?.fileLength ??
        content?.ptvMessage?.fileLength ??
        content?.audioMessage?.fileLength;
      const hasCaption = Boolean(
        content?.imageMessage?.caption?.trim() ||
          content?.videoMessage?.caption?.trim() ||
          content?.audioMessage?.caption?.trim()
      );

      return {
        ...base,
        kind: 'view_once',
        hasMedia: true,
        isViewOnce: true,
        isPtvVideoNote: Boolean(content?.ptvMessage),
        isAudioMessage: Boolean(content?.audioMessage),
        audioPtt: Boolean(content?.audioMessage?.ptt),
        isGifPlayback: Boolean(content?.videoMessage?.gifPlayback),
        mimeType: normalizeMimeType(mimeSource),
        durationSeconds: toFiniteNonNegativeNumber(durationSource),
        fileLengthBytes: toFiniteNonNegativeNumber(lengthSource),
        hasCaption,
      };
    }

    if (content?.stickerMessage) {
      const sticker = content.stickerMessage;
      const mimeType = normalizeMimeType(sticker.mimetype);
      const hasEmbeddedAudio = Boolean(sticker.audioMessage);
      const hasNonImageMime = Boolean(
        mimeType && (mimeType.startsWith('audio/') || mimeType.startsWith('video/'))
      );

      const unknownAudioKeys = Object.keys(sticker).filter((key) => {
        if (key === 'audioMessage') return false;
        if (!AUDIO_FIELD_PATTERN.test(key)) return false;
        const val = (sticker as Record<string, unknown>)[key];
        return val !== null && val !== undefined && val !== false && val !== '';
      });

      let audioStickerReason = wrapperAudioStickerReason;
      if (!audioStickerReason) {
        if (hasEmbeddedAudio) {
          audioStickerReason = 'sticker_embedded_audio';
        } else if (hasNonImageMime) {
          audioStickerReason = 'sticker_non_image_mime';
        } else if (unknownAudioKeys.length > 0) {
          audioStickerReason = `sticker_audio_field:${unknownAudioKeys[0]}`;
        }
      }

      return {
        ...base,
        kind: 'sticker',
        hasMedia: true,
        isSticker: true,
        isAnimatedSticker: Boolean(sticker.isAnimated),
        isLottieSticker: Boolean(sticker.isLottie) || isLottieStickerWrapper,
        isAvatarSticker: Boolean(sticker.isAvatar),
        isAiSticker: Boolean(sticker.isAiSticker),
        hasAudioStickerIndicator: Boolean(audioStickerReason),
        audioStickerReason,
        mimeType,
        fileLengthBytes: toFiniteNonNegativeNumber(sticker.fileLength),
      };
    }

    if (content?.stickerPackMessage) {
      const pack = content.stickerPackMessage;
      const stickers = Array.isArray(pack.stickers) ? pack.stickers : [];
      const hasPackAudio = stickers.some((s) => Boolean(s && typeof s === 'object' && s.audio));
      const hasPackNonImageMime = stickers.some((s) => {
        const m = normalizeMimeType(s?.mimetype);
        return Boolean(m && (m.startsWith('audio/') || m.startsWith('video/')));
      });
      const audioStickerReason =
        wrapperAudioStickerReason ??
        (hasPackAudio
          ? 'sticker_pack_embedded_audio'
          : hasPackNonImageMime
            ? 'sticker_pack_non_image_mime'
            : undefined);

      return {
        ...base,
        kind: 'sticker',
        hasMedia: true,
        isSticker: true,
        isAnimatedSticker: stickers.some((s) => Boolean(s?.isAnimated)),
        isLottieSticker: isLottieStickerWrapper || stickers.some((s) => Boolean(s?.isLottie)),
        hasAudioStickerIndicator: Boolean(audioStickerReason),
        audioStickerReason,
        fileLengthBytes: toFiniteNonNegativeNumber(pack.fileLength ?? pack.stickerPackSize),
        hasCaption: Boolean(pack.caption?.trim()),
      };
    }

    if (wrapperAudioStickerReason) {
      return {
        ...base,
        kind: 'sticker',
        hasMedia: true,
        isSticker: true,
        isLottieSticker: isLottieStickerWrapper,
        hasAudioStickerIndicator: true,
        audioStickerReason: wrapperAudioStickerReason,
        isAudioMessage: Boolean(content?.audioMessage),
        audioPtt: Boolean(content?.audioMessage?.ptt),
        mimeType: normalizeMimeType(content?.audioMessage?.mimetype),
        durationSeconds: toFiniteNonNegativeNumber(content?.audioMessage?.seconds),
        fileLengthBytes: toFiniteNonNegativeNumber(content?.audioMessage?.fileLength),
      };
    }

    if (isLottieStickerWrapper && (!content || topLevelKeys.length === 0)) {
      return {
        ...base,
        kind: 'sticker',
        hasMedia: true,
        isSticker: true,
        isLottieSticker: true,
      };
    }

    if (!content) {
      return base;
    }

    if (content.ptvMessage) {
      return {
        ...base,
        kind: 'ptv',
        hasMedia: true,
        isPtvVideoNote: true,
        mimeType: normalizeMimeType(content.ptvMessage.mimetype),
        durationSeconds: toFiniteNonNegativeNumber(content.ptvMessage.seconds),
        fileLengthBytes: toFiniteNonNegativeNumber(content.ptvMessage.fileLength),
        hasCaption: Boolean(content.ptvMessage.caption?.trim()),
      };
    }

    if (content.audioMessage) {
      return {
        ...base,
        kind: 'audio',
        hasMedia: true,
        isAudioMessage: true,
        audioPtt: Boolean(content.audioMessage.ptt),
        mimeType: normalizeMimeType(content.audioMessage.mimetype),
        durationSeconds: toFiniteNonNegativeNumber(content.audioMessage.seconds),
        fileLengthBytes: toFiniteNonNegativeNumber(content.audioMessage.fileLength),
        hasCaption: Boolean(content.audioMessage.caption?.trim()),
      };
    }

    if (content.videoMessage) {
      return {
        ...base,
        kind: 'video',
        hasMedia: true,
        isGifPlayback: Boolean(content.videoMessage.gifPlayback),
        mimeType: normalizeMimeType(content.videoMessage.mimetype),
        durationSeconds: toFiniteNonNegativeNumber(content.videoMessage.seconds),
        fileLengthBytes: toFiniteNonNegativeNumber(content.videoMessage.fileLength),
        hasCaption: Boolean(content.videoMessage.caption?.trim()),
      };
    }

    if (content.imageMessage) {
      return {
        ...base,
        kind: 'image',
        hasMedia: true,
        mimeType: normalizeMimeType(content.imageMessage.mimetype),
        fileLengthBytes: toFiniteNonNegativeNumber(content.imageMessage.fileLength),
        hasCaption: Boolean(content.imageMessage.caption?.trim()),
      };
    }

    if (content.documentMessage) {
      return {
        ...base,
        kind: 'document',
        hasMedia: true,
        mimeType: normalizeMimeType(content.documentMessage.mimetype),
        fileLengthBytes: toFiniteNonNegativeNumber(content.documentMessage.fileLength),
        hasCaption: Boolean(content.documentMessage.caption?.trim()),
      };
    }

    if (content.conversation || content.extendedTextMessage) {
      return {
        ...base,
        kind: 'text',
      };
    }

    return base;
  } catch {
    return emptyPayload([], true);
  }
}

/**
 * Formats a compact, privacy-safe summary of an `InspectedPayload` for logs, SQLite, and alerts.
 */
export function formatPayloadSummary(payload: InspectedPayload): string {
  const parts: string[] = [`kind=${payload.kind}`];
  if (payload.viewOnceMedia) parts.push(`vo=${payload.viewOnceMedia}`);
  if (payload.isPtvVideoNote) parts.push('ptv=true');
  if (payload.isAudioMessage) parts.push(`ptt=${payload.audioPtt}`);
  if (payload.isSticker) {
    parts.push(`anim=${payload.isAnimatedSticker}`);
    if (payload.isLottieSticker) parts.push('lottie=true');
    if (payload.hasAudioStickerIndicator && payload.audioStickerReason) {
      parts.push(`audioSticker=${payload.audioStickerReason}`);
    }
  }
  if (payload.isGifPlayback) parts.push('gif=true');
  if (payload.durationSeconds !== undefined) parts.push(`sec=${payload.durationSeconds}`);
  if (payload.mimeType) parts.push(`mime=${payload.mimeType}`);
  if (payload.fileLengthBytes !== undefined) parts.push(`bytes=${payload.fileLengthBytes}`);
  if (payload.wrapperChain.length > 0) parts.push(`wrap=${payload.wrapperChain.join('>')}`);
  if (payload.topLevelKeys.length > 0) parts.push(`keys=${payload.topLevelKeys.join(',')}`);
  if (payload.malformed) parts.push('malformed=true');
  return parts.join(' ');
}

/**
 * Extracts text strictly for Note-to-Self `fromMe` control commands (`!guard ...`).
 */
export function extractNoteToSelfCommandText(msg: WAMessage): string {
  const { content } = unwrapMessageWithMeta(msg.message);
  if (!content) return '';
  return (content.conversation ?? content.extendedTextMessage?.text ?? '').trim();
}
