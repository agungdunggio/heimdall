import pino, { type DestinationStream, type Logger } from 'pino';

export const LOGGER_REDACT_PATHS = [
  'TELEGRAM_BOT_TOKEN',
  '*.TELEGRAM_BOT_TOKEN',
  'botToken',
  '*.botToken',
  'TELEGRAM_CHAT_ID',
  '*.TELEGRAM_CHAT_ID',
  'headers.authorization',
  '*.headers.authorization',
  'text',
  '*.text',
  'caption',
  '*.caption',
  'groupId',
  '*.groupId',
  'groupJid',
  '*.groupJid',
  'senderJid',
  '*.senderJid',
  'participant',
  '*.participant',
  'ownJids',
  '*.ownJids',
  'myPN',
  '*.myPN',
  'myLID',
  '*.myLID',
] as const;

export function createLogger(
  level = 'info',
  isDev = process.env.NODE_ENV === 'development',
  destination?: DestinationStream
): Logger {
  const options: pino.LoggerOptions = {
    level,
    redact: {
      paths: [...LOGGER_REDACT_PATHS],
      censor: '[REDACTED]',
    },
    ...(!destination && isDev
      ? {
          transport: {
            target: 'pino-pretty',
            options: {
              colorize: true,
              translateTime: 'SYS:HH:MM:ss',
              ignore: 'pid,hostname',
            },
          },
        }
      : {}),
  };

  return destination ? pino(options, destination) : pino(options);
}
