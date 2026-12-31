import { Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { createLogger } from '../src/config/logger.js';
import {
  CompositeOwnerAlertNotifier,
  sanitizeBotToken,
  TelegramAlertNotifier,
  truncateTelegramText,
} from '../src/notifications/telegram.js';

describe('TelegramAlertNotifier & CompositeOwnerAlertNotifier (I6)', () => {
  const token = '123456:SYNTHETIC_SECRET_TOKEN';

  it('sanitizes bot tokens and truncates long messages', () => {
    expect(sanitizeBotToken(`https://api.telegram.org/bot${token}/sendMessage`, token)).toBe(
      'https://api.telegram.org/bot[REDACTED]/sendMessage'
    );
    const long = 'a'.repeat(5000);
    const truncated = truncateTelegramText(long);
    expect(truncated.length).toBe(4096);
    expect(truncated.endsWith('...')).toBe(true);
  });

  it('redacts bot token on HTTP error and network error without throwing', async () => {
    const logs: string[] = [];
    const sink = new Writable({
      write(chunk, _enc, cb) {
        logs.push(chunk.toString());
        cb();
      },
    });
    const logger = createLogger('warn', false, sink);

    const failFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(`error touching ${token}`, { status: 500 })
      )
      .mockRejectedValueOnce(new Error(`network fail with ${token}`));

    const notifier = new TelegramAlertNotifier({
      botToken: token,
      chatId: '999999',
      logger,
      fetchFn: failFetch,
    });

    await expect(notifier.notify('alert 1')).resolves.toBeUndefined();
    await expect(notifier.notify('alert 2')).resolves.toBeUndefined();

    const output = logs.join('');
    expect(output).not.toContain(token);
    expect(output).toContain('[REDACTED]');
  });

  it('isolates failing sinks in CompositeOwnerAlertNotifier', async () => {
    const logger = createLogger('silent', false);
    const okSink = { notify: vi.fn().mockResolvedValue(undefined) };
    const badSink = { notify: vi.fn().mockRejectedValue(new Error('boom')) };

    const composite = new CompositeOwnerAlertNotifier(
      [
        { name: 'bad', notifier: badSink },
        { name: 'ok', notifier: okSink },
      ],
      logger
    );

    await expect(composite.notify('hello')).resolves.toBeUndefined();
    expect(badSink.notify).toHaveBeenCalledWith('hello');
    expect(okSink.notify).toHaveBeenCalledWith('hello');
  });
});
