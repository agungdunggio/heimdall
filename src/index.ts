import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WhatsAppGroupAdapter } from './channels/whatsapp/client.js';
import { loadEnv } from './config/env.js';
import { loadGroupsConfig } from './config/groups.js';
import { createLogger } from './config/logger.js';
import { ControlService } from './core/control.js';
import { KickPollService } from './core/kick-poll-service.js';
import { GuardOrchestrator } from './core/orchestrator.js';
import { SlidingWindowRateLimiter } from './core/policy.js';
import { createDatabase } from './db/index.js';
import { GuardRepository } from './db/repository.js';
import {
  CompositeOwnerAlertNotifier,
  TelegramAlertNotifier,
  type AlertSink,
} from './notifications/telegram.js';

export const APP_NAME = 'heimdall';
export const APP_VERSION = '0.1.0';

export function getBootstrapBanner(): string {
  return `${APP_NAME} v${APP_VERSION} bootstrapped`;
}

export async function startHeimdall(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(env.LOG_LEVEL, env.NODE_ENV === 'development');

  const groupConfigs = await loadGroupsConfig(env.GROUPS_PATH);
  const dbHandle = await createDatabase(env.DATABASE_URL);
  const repo = new GuardRepository(dbHandle.db);

  for (const cfg of groupConfigs) {
    await repo.upsertGroup(cfg);
  }

  const whitelistedGroupJids = groupConfigs
    .filter((g) => g.enabled)
    .map((g) => g.groupJid);

  const channel = new WhatsAppGroupAdapter({
    authDir: env.WA_AUTH_DIR,
    whitelistedGroupJids,
    logger,
  });

  const alertSinks: AlertSink[] = [
    {
      name: 'whatsapp-note-to-self',
      notifier: { notify: (text) => channel.sendOwnerAlert(text) },
    },
  ];
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    alertSinks.push({
      name: 'telegram',
      notifier: new TelegramAlertNotifier({
        botToken: env.TELEGRAM_BOT_TOKEN,
        chatId: env.TELEGRAM_CHAT_ID,
        logger,
      }),
    });
    logger.info('Telegram owner alert notifier enabled');
  }
  const alertNotifier = new CompositeOwnerAlertNotifier(alertSinks, logger);

  const control = new ControlService(repo, env.AUDIT_MODE, groupConfigs);
  const rateLimiter = new SlidingWindowRateLimiter(env.REVOKE_RATE_LIMIT_PER_MIN);
  const kickPoll = new KickPollService({
    logger,
    repo,
    channel,
    control,
    groupConfigs,
    alertNotifier,
  });

  const orchestrator = new GuardOrchestrator({
    logger,
    repo,
    channel,
    control,
    rateLimiter,
    groupConfigs,
    alertNotifier,
    kickPoll,
  });

  orchestrator.register();
  await channel.start();
  await kickPoll.recoverActivePolls();

  logger.info(
    {
      version: APP_VERSION,
      auditMode: env.AUDIT_MODE,
      rateLimitPerMin: env.REVOKE_RATE_LIMIT_PER_MIN,
      enabledGroups: whitelistedGroupJids.length,
    },
    'Heimdall group guard started'
  );

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down Heimdall...');
    kickPoll.stop();
    await channel.stop();
    dbHandle.close();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  startHeimdall().catch((err) => {
    const errName = err instanceof Error ? err.name : 'Error';
    console.error(`Fatal error starting Heimdall (${errName}). Check .env and config/groups.json.`);
    process.exit(1);
  });
}
