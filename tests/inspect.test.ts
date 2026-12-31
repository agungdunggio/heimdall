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
});
