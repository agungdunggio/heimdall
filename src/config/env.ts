import 'dotenv/config';
import { z } from 'zod';

const optionalNonEmptyString = z.preprocess(
  (v) => {
    if (typeof v !== 'string') return v;
    const trimmed = v.trim();
    return trimmed === '' ? undefined : trimmed;
  },
  z.string().min(1).optional()
);

/**
 * Strict boolean env parser. Avoids `z.coerce.boolean()` where `Boolean("false") === true`.
 */
const booleanFromEnv = z.preprocess((v) => {
  if (v === undefined || v === '') return undefined;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    const normalized = v.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return true;
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return false;
  }
  return v;
}, z.boolean());

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    WA_AUTH_DIR: z.string().trim().min(1).default('./data/auth'),
    GROUPS_PATH: z.string().trim().min(1).default('./config/groups.json'),
    DATABASE_URL: z.string().trim().min(1).default('file:./data/heimdall.db'),

    AUDIT_MODE: booleanFromEnv.default(true),
    REVOKE_RATE_LIMIT_PER_MIN: z.coerce.number().int().min(1).max(120).default(10),

    TELEGRAM_BOT_TOKEN: optionalNonEmptyString,
    TELEGRAM_CHAT_ID: optionalNonEmptyString,
  })
  .superRefine((val, ctx) => {
    const hasTgToken = Boolean(val.TELEGRAM_BOT_TOKEN);
    const hasTgChatId = Boolean(val.TELEGRAM_CHAT_ID);
    if (hasTgToken !== hasTgChatId) {
      ctx.addIssue({
        code: 'custom',
        path: [hasTgToken ? 'TELEGRAM_CHAT_ID' : 'TELEGRAM_BOT_TOKEN'],
        message:
          'TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must both be set together to enable Telegram alerts',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  return envSchema.parse(source);
}
