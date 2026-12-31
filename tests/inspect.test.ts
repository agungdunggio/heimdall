import type { WAMessage } from '@whiskeysockets/baileys';
import { describe, expect, it } from 'vitest';
import {
  detectViewOnceMedia,
  extractNoteToSelfCommandText,
  formatPayloadSummary,
  inspectWhatsAppMessage,
  parseViewOnceMediaHint,
} from '../src/channels/whatsapp/inspect.js';

function makeMsg(message: WAMessage['message'], keyExtra: Partial<WAMessage['key']> = {}): WAMessage {
  return {
    key: {
      remoteJid: '120363000000000001@g.us',
      id: 'msg-1',
      fromMe: false,
      ...keyExtra,
    },
    message,
  };
}

describe('inspectWhatsAppMessage (I4, I6)', () => {
  it('detects all View Once wrapper variants and inner flags', () => {
    const v1 = inspectWhatsAppMessage(
      makeMsg({ viewOnceMessage: { message: { imageMessage: { mimetype: 'image/jpeg', caption: 'secret' } } } })
    );
    expect(v1.isViewOnce).toBe(true);
    expect(v1.viewOnceMedia).toBe('image');
    expect(v1.wrapperChain).toContain('viewOnceMessage');
    expect(JSON.stringify(v1)).not.toContain('secret');

    const v2 = inspectWhatsAppMessage(
      makeMsg({
        ephemeralMessage: {
          message: {
            viewOnceMessageV2: {
              message: { videoMessage: { mimetype: 'video/mp4', seconds: 4 } },
            },
          },
        },
      })
    );
    expect(v2.isViewOnce).toBe(true);
    expect(v2.viewOnceMedia).toBe('video');
    expect(v2.durationSeconds).toBe(4);

    const v2Ext = inspectWhatsAppMessage(
      makeMsg({
        viewOnceMessageV2Extension: {
          message: { audioMessage: { mimetype: 'audio/ogg; codecs=opus', ptt: true } },
        },
      })
    );
    expect(v2Ext.isViewOnce).toBe(true);
    expect(v2Ext.viewOnceMedia).toBe('audio');
    expect(v2Ext.audioPtt).toBe(true);

    const innerFlag = inspectWhatsAppMessage(
      makeMsg({ imageMessage: { viewOnce: true, mimetype: 'image/jpeg' } })
    );
    expect(innerFlag.isViewOnce).toBe(true);
    expect(innerFlag.viewOnceMedia).toBe('image');

    expect(detectViewOnceMedia({ ptvMessage: { viewOnce: true } })).toBe('video');
    expect(parseViewOnceMediaHint('ptt')).toBe('audio');
    expect(parseViewOnceMediaHint('ptv')).toBe('video');
    expect(parseViewOnceMediaHint('image')).toBe('image');
  });

  it('handles unavailable Linked Device View Once hints without crashing', () => {
    const payload = inspectWhatsAppMessage(makeMsg(undefined, { isViewOnce: true }), 'image');
    expect(payload.isViewOnce).toBe(true);
    expect(payload.kind).toBe('view_once');
    expect(payload.viewOnceMedia).toBe('image');
    expect(formatPayloadSummary(payload)).toContain('vo=image');
  });

  it('detects PTV video note, audio/PTT, short video, and GIF', () => {
    const ptv = inspectWhatsAppMessage(makeMsg({ ptvMessage: { seconds: 6, mimetype: 'video/mp4' } }));
    expect(ptv.kind).toBe('ptv');
    expect(ptv.isPtvVideoNote).toBe(true);

    const audio = inspectWhatsAppMessage(
      makeMsg({ audioMessage: { ptt: true, seconds: 3, mimetype: 'audio/ogg' } })
    );
    expect(audio.kind).toBe('audio');
    expect(audio.isAudioMessage).toBe(true);
    expect(audio.audioPtt).toBe(true);

    const shortVid = inspectWhatsAppMessage(
      makeMsg({ videoMessage: { seconds: 4, gifPlayback: false, caption: 'private caption' } })
    );
    expect(shortVid.kind).toBe('video');
    expect(shortVid.durationSeconds).toBe(4);
    expect(shortVid.isGifPlayback).toBe(false);
    expect(shortVid.hasCaption).toBe(true);
    expect(JSON.stringify(shortVid)).not.toContain('private caption');
  });

  it('detects sticker with embedded audioMessage or audio/video mime', () => {
    const embedded = inspectWhatsAppMessage(
      makeMsg({
        stickerMessage: {
          mimetype: 'image/webp',
          isAnimated: true,
          audioMessage: { mimetype: 'audio/ogg' },
        },
      })
    );
    expect(embedded.isSticker).toBe(true);
    expect(embedded.hasAudioStickerIndicator).toBe(true);
    expect(embedded.audioStickerReason).toBe('sticker_embedded_audio');

    const badMime = inspectWhatsAppMessage(
      makeMsg({ stickerMessage: { mimetype: 'audio/mpeg' } })
    );
    expect(badMime.hasAudioStickerIndicator).toBe(true);
    expect(badMime.audioStickerReason).toBe('sticker_non_image_mime');

    const normal = inspectWhatsAppMessage(
      makeMsg({ stickerMessage: { mimetype: 'image/webp', isAnimated: true, fileLength: 1234 } })
    );
    expect(normal.isSticker).toBe(true);
    expect(normal.hasAudioStickerIndicator).toBe(false);
    expect(normal.fileLengthBytes).toBe(1234);
  });

  it('detects protocol REVOKE messages and degrades safely on malformed inputs', () => {
    const revoke = inspectWhatsAppMessage(
      makeMsg({
        protocolMessage: {
          type: 0,
          key: { id: 'target-msg-1' },
        },
      })
    );
    expect(revoke.isProtocolRevoke).toBe(true);
    expect(revoke.protocolRevokeTargetId).toBe('target-msg-1');

    const malformed = inspectWhatsAppMessage(null);
    expect(malformed.malformed).toBe(true);
    expect(malformed.kind).toBe('unknown');
  });

  it('never leaks message text in inspected payload and only extracts text for Note-to-Self', () => {
    const msg = makeMsg({ conversation: 'super secret text' });
    const inspected = inspectWhatsAppMessage(msg);
    expect(inspected.kind).toBe('text');
    expect(JSON.stringify(inspected)).not.toContain('super secret text');
    expect(extractNoteToSelfCommandText(msg)).toBe('super secret text');
  });

  it('detects audioStickerMessage wrapper with inner stickerMessage, without audioMessage, and when empty', () => {
    const withSticker = inspectWhatsAppMessage(
      makeMsg({
        audioStickerMessage: {
          message: {
            stickerMessage: { mimetype: 'image/webp', isAnimated: true },
          },
        },
      })
    );
    expect(withSticker.kind).toBe('sticker');
    expect(withSticker.isSticker).toBe(true);
    expect(withSticker.hasMedia).toBe(true);
    expect(withSticker.isAnimatedSticker).toBe(true);
    expect(withSticker.hasAudioStickerIndicator).toBe(true);
    expect(withSticker.audioStickerReason).toBe('audio_sticker_wrapper');
    expect(withSticker.wrapperChain).toEqual(['audioStickerMessage']);

    const withEmbedded = inspectWhatsAppMessage(
      makeMsg({
        audioStickerMessage: {
          message: {
            stickerMessage: { mimetype: 'image/webp', audioMessage: { mimetype: 'audio/ogg' } },
          },
        },
      })
    );
    expect(withEmbedded.hasAudioStickerIndicator).toBe(true);
    expect(withEmbedded.audioStickerReason).toBe('audio_sticker_wrapper');

    const emptyWrapper = inspectWhatsAppMessage(
      makeMsg({ audioStickerMessage: {} })
    );
    expect(emptyWrapper.kind).toBe('sticker');
    expect(emptyWrapper.isSticker).toBe(true);
    expect(emptyWrapper.hasAudioStickerIndicator).toBe(true);
    expect(emptyWrapper.audioStickerReason).toBe('audio_sticker_wrapper');
    expect(emptyWrapper.wrapperChain).toEqual(['audioStickerMessage']);
  });

  it('detects audioStickerHint from unavailable stanza even without message content', () => {
    const hinted = inspectWhatsAppMessage(makeMsg(undefined), undefined, true);
    expect(hinted.kind).toBe('sticker');
    expect(hinted.isSticker).toBe(true);
    expect(hinted.hasMedia).toBe(true);
    expect(hinted.hasAudioStickerIndicator).toBe(true);
    expect(hinted.audioStickerReason).toBe('unavailable_audio_sticker_stanza');
  });

  it('detects audioStickerPackMessage with inner pack and when empty', () => {
    const withPack = inspectWhatsAppMessage(
      makeMsg({
        audioStickerPackMessage: {
          message: {
            stickerPackMessage: {
              name: 'private pack name',
              caption: 'private caption',
              stickers: [{ isAnimated: true }],
              fileLength: 2048,
            },
          },
        },
      })
    );
    expect(withPack.kind).toBe('sticker');
    expect(withPack.isSticker).toBe(true);
    expect(withPack.hasMedia).toBe(true);
    expect(withPack.isAnimatedSticker).toBe(true);
    expect(withPack.hasAudioStickerIndicator).toBe(true);
    expect(withPack.audioStickerReason).toBe('audio_sticker_pack_wrapper');
    expect(withPack.wrapperChain).toEqual(['audioStickerPackMessage']);
    expect(withPack.fileLengthBytes).toBe(2048);
    expect(withPack.hasCaption).toBe(true);
    expect(JSON.stringify(withPack)).not.toContain('private pack name');
    expect(JSON.stringify(withPack)).not.toContain('private caption');

    const emptyPack = inspectWhatsAppMessage(makeMsg({ audioStickerPackMessage: {} }));
    expect(emptyPack.kind).toBe('sticker');
    expect(emptyPack.isSticker).toBe(true);
    expect(emptyPack.hasAudioStickerIndicator).toBe(true);
    expect(emptyPack.audioStickerReason).toBe('audio_sticker_pack_wrapper');
  });

  it('detects lottieStickerMessage wrapper with inner stickerMessage and when empty', () => {
    const wrapped = inspectWhatsAppMessage(
      makeMsg({
        lottieStickerMessage: {
          message: {
            stickerMessage: { mimetype: 'application/was', isLottie: false },
          },
        },
      })
    );
    expect(wrapped.kind).toBe('sticker');
    expect(wrapped.isSticker).toBe(true);
    expect(wrapped.isLottieSticker).toBe(true);
    expect(wrapped.wrapperChain).toEqual(['lottieStickerMessage']);

    const emptyLottie = inspectWhatsAppMessage(makeMsg({ lottieStickerMessage: {} }));
    expect(emptyLottie.kind).toBe('sticker');
    expect(emptyLottie.isSticker).toBe(true);
    expect(emptyLottie.hasMedia).toBe(true);
    expect(emptyLottie.isLottieSticker).toBe(true);
    expect(emptyLottie.wrapperChain).toEqual(['lottieStickerMessage']);
  });

  it('unwraps spoilerMessage and handles conditionalRevealMessage safely', () => {
    const spoilerImg = inspectWhatsAppMessage(
      makeMsg({ spoilerMessage: { message: { imageMessage: { mimetype: 'image/jpeg' } } } })
    );
    expect(spoilerImg.kind).toBe('image');
    expect(spoilerImg.wrapperChain).toEqual(['spoilerMessage']);

    const spoilerVo = inspectWhatsAppMessage(
      makeMsg({
        spoilerMessage: {
          message: {
            viewOnceMessageV2: { message: { videoMessage: { mimetype: 'video/mp4', seconds: 3 } } },
          },
        },
      })
    );
    expect(spoilerVo.isViewOnce).toBe(true);
    expect(spoilerVo.viewOnceMedia).toBe('video');
    expect(spoilerVo.wrapperChain).toEqual(['spoilerMessage', 'viewOnceMessageV2']);

    const spoilerAudioSticker = inspectWhatsAppMessage(
      makeMsg({ spoilerMessage: { message: { audioStickerMessage: {} } } })
    );
    expect(spoilerAudioSticker.kind).toBe('sticker');
    expect(spoilerAudioSticker.hasAudioStickerIndicator).toBe(true);
    expect(spoilerAudioSticker.wrapperChain).toEqual(['spoilerMessage', 'audioStickerMessage']);

    const encryptedConditional = inspectWhatsAppMessage(
      makeMsg({
        conditionalRevealMessage: {
          encPayload: new Uint8Array([1, 2, 3]),
          encIv: new Uint8Array([4, 5, 6]),
          revealKeyId: 'k1',
        },
      })
    );
    expect(encryptedConditional.kind).toBe('unknown');
    expect(encryptedConditional.topLevelKeys).toEqual(['conditionalRevealMessage']);
    expect(encryptedConditional.wrapperChain).toEqual([]);

    const nestedConditional = inspectWhatsAppMessage(
      makeMsg({
        conditionalRevealMessage: {
          message: { imageMessage: { mimetype: 'image/png' } },
        } as never,
      })
    );
    expect(nestedConditional.kind).toBe('image');
    expect(nestedConditional.wrapperChain).toEqual(['conditionalRevealMessage']);
  });

  it('detects stickerPackMessage with and without embedded sticker audio and strips PII', () => {
    const plainPack = inspectWhatsAppMessage(
      makeMsg({
        stickerPackMessage: {
          name: 'secret pack',
          publisher: 'secret publisher',
          packDescription: 'secret desc',
          stickers: [{ fileName: 'a.webp', isAnimated: false, emojis: ['😀'], accessibilityLabel: 'lbl' }],
          stickerPackSize: 4096,
        },
      })
    );
    expect(plainPack.kind).toBe('sticker');
    expect(plainPack.isSticker).toBe(true);
    expect(plainPack.hasMedia).toBe(true);
    expect(plainPack.hasAudioStickerIndicator).toBe(false);
    expect(plainPack.fileLengthBytes).toBe(4096);
    expect(JSON.stringify(plainPack)).not.toContain('secret pack');
    expect(JSON.stringify(plainPack)).not.toContain('secret publisher');
    expect(JSON.stringify(plainPack)).not.toContain('secret desc');
    expect(JSON.stringify(plainPack)).not.toContain('a.webp');
    expect(JSON.stringify(plainPack)).not.toContain('lbl');

    const audioPack = inspectWhatsAppMessage(
      makeMsg({
        stickerPackMessage: {
          stickers: [{ audio: { mimetype: 'audio/ogg' }, isLottie: true }],
        },
      })
    );
    expect(audioPack.kind).toBe('sticker');
    expect(audioPack.isSticker).toBe(true);
    expect(audioPack.isLottieSticker).toBe(true);
    expect(audioPack.hasAudioStickerIndicator).toBe(true);
    expect(audioPack.audioStickerReason).toBe('sticker_pack_embedded_audio');
  });

  it('extracts normalized mentionedJids (deduped, max 20) and structural quotedContext without text/captions (I6)', () => {
    const manyMentions = Array.from({ length: 25 }, (_, i) => `6280000000${String(i).padStart(3, '0')}:2@s.whatsapp.net`);
    manyMentions.push('6280000000000:5@s.whatsapp.net'); // duplicate after stripDeviceSuffix

    const replyToVideo = inspectWhatsAppMessage(
      makeMsg({
        extendedTextMessage: {
          text: 'secret reply text @bot',
          contextInfo: {
            stanzaId: 'vid-1',
            participant: '6280000000055:4@s.whatsapp.net',
            mentionedJid: manyMentions,
            quotedMessage: {
              videoMessage: {
                caption: 'secret quoted caption',
                gifPlayback: false,
                seconds: 12,
              },
            },
          },
        },
      })
    );

    expect(replyToVideo.mentionedJids).toHaveLength(20);
    expect(replyToVideo.mentionedJids?.[0]).toBe('6280000000000@s.whatsapp.net');
    expect(replyToVideo.quotedContext).toEqual({
      stanzaId: 'vid-1',
      participant: '6280000000055@s.whatsapp.net',
      kind: 'video',
      isGifPlayback: false,
      isViewOnce: false,
    });
    expect(JSON.stringify(replyToVideo)).not.toContain('secret reply text');
    expect(JSON.stringify(replyToVideo)).not.toContain('secret quoted caption');

    const replyToGif = inspectWhatsAppMessage(
      makeMsg({
        imageMessage: {
          caption: 'private image caption',
          contextInfo: {
            stanzaId: 'gif-1',
            participant: '123456:9@lid',
            mentionedJid: ['6280000000000:1@s.whatsapp.net'],
            quotedMessage: {
              videoMessage: { gifPlayback: true },
            },
          },
        },
      })
    );
    expect(replyToGif.mentionedJids).toEqual(['6280000000000@s.whatsapp.net']);
    expect(replyToGif.quotedContext).toEqual({
      stanzaId: 'gif-1',
      participant: '123456@lid',
      kind: 'video',
      isGifPlayback: true,
      isViewOnce: false,
    });
    expect(JSON.stringify(replyToGif)).not.toContain('private image caption');

    const replyToVoAudio = inspectWhatsAppMessage(
      makeMsg({
        videoMessage: {
          caption: 'secret video caption',
          contextInfo: {
            stanzaId: 'vo-aud-1',
            quotedMessage: {
              viewOnceMessageV2: {
                message: { audioMessage: { ptt: true } },
              },
            },
          },
        },
      })
    );
    expect(replyToVoAudio.quotedContext).toEqual({
      stanzaId: 'vo-aud-1',
      kind: 'audio',
      isGifPlayback: false,
      isViewOnce: true,
    });
    expect(JSON.stringify(replyToVoAudio)).not.toContain('secret video caption');

    const replyToText = inspectWhatsAppMessage(
      makeMsg({
        extendedTextMessage: {
          text: 'reply to text',
          contextInfo: {
            stanzaId: 'txt-1',
            quotedMessage: { conversation: 'sensitive quoted text' },
          },
        },
      })
    );
    expect(replyToText.quotedContext).toEqual({
      stanzaId: 'txt-1',
      kind: 'other',
      isGifPlayback: false,
      isViewOnce: false,
    });
    expect(JSON.stringify(replyToText)).not.toContain('sensitive quoted text');
  });
});
