# Configuration Guide

Heimdall reads runtime settings from `.env` (validated by `src/config/env.ts`) and per-group moderation rules from `config/groups.json` (validated by `src/config/groups.ts`). Never commit `.env`, `config/groups.json`, or `data/`.

## Environment Variables (`.env`)

Copy the template:

```bash
cp .env.example .env
```

| Variable | Default | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | `development` | `development`, `production`, or `test`. Pretty logs are enabled in `development`. |
| `LOG_LEVEL` | `info` | `fatal`, `error`, `warn`, `info`, `debug`, `trace`, or `silent`. |
| `WA_AUTH_DIR` | `./data/auth` | Directory storing Baileys multi-file WhatsApp session credentials. |
| `GROUPS_PATH` | `./config/groups.json` | Path to the group whitelist JSON config. |
| `DATABASE_URL` | `file:./data/heimdall.db` | libSQL/SQLite URL. |
| `AUDIT_MODE` | `true` | Global safety mode. `true` logs/alerts detections without deleting messages or incrementing strikes. Strict boolean parser (`true`/`false`/`1`/`0`/`yes`/`no`). |
| `REVOKE_RATE_LIMIT_PER_MIN` | `10` | Maximum auto-deletes per group per 60-second sliding window (`1`–`120`). |
| `TELEGRAM_BOT_TOKEN` | *(unset)* | Optional Telegram Bot API token. Must be paired with `TELEGRAM_CHAT_ID`. |
| `TELEGRAM_CHAT_ID` | *(unset)* | Optional Telegram chat ID receiving owner alerts. Must be paired with `TELEGRAM_BOT_TOKEN`. |

## Group Whitelist (`config/groups.json`)

Copy the template:

```bash
cp config/groups.example.json config/groups.json
```

Each entry must be a unique group object:

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `id` | `string` | *(required)* | Unique short identifier used by `!guard` commands (e.g. `group-1`). |
| `groupJid` | `string` | *(required)* | Exact WhatsApp group JID matching `/^[0-9-]+@g\.us$/`. |
| `displayName` | `string` | *(required)* | Friendly label shown in alerts and `!guard groups`. |
| `enabled` | `boolean` | `true` | Disabled groups are dropped immediately (`I1`). |
| `dryRun` | `boolean` | `false` | Per-group dry-run override. Logs/alerts matches without deleting or striking. |
| `rules` | `object` | see below | Per-group rule toggles. |
| `exemptAdmins` | `boolean` | `true` | **Locked to `true`.** Schema rejects `false` to preserve Admin/Owner Immunity (`I2`). |
| `exemptSenders` | `string[]` | `[]` | Extra JIDs (`@s.whatsapp.net` or `@lid`) exempt from deletion/strikes. |
| `strikeThreshold` | `number` | `3` | Strike display threshold used in owner alerts (`1`–`100`). |

### Rule Keys (`rules`)

| Key | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `blockViewOnce` | `boolean` | `true` | Blocks all View Once photos, videos, audio, PTV, and Linked Device `<unavailable type="*view_once*"/>` payloads. |
| `blockPtvVideoNote` | `boolean` | `true` | Blocks circular WhatsApp video notes (`ptvMessage`). |
| `blockAudioMessages` | `boolean` | `false` | Blocks regular audio/voice note messages (`audioMessage`). |
| `blockShortVideoWithAudioSec` | `number` | `0` | When `> 0` (max `60`), blocks non-GIF videos with duration `<= N` seconds. |
| `blockAudioStickers` | `boolean` | `true` | Blocks stickers containing embedded `audioMessage`, `audio/*`/`video/*` MIME, or audio-like fields. |
| `auditUnknownStickers` | `boolean` | `false` | Logs privacy-safe structural metadata for normal/unknown stickers without deleting them. |

## Telegram Alerts (Optional)

1. Create a bot via `@BotFather` and copy the token.
2. Send any message to your bot, then fetch your numeric chat ID via `getUpdates`.
3. Set **both** `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in `.env`.
4. All outbound HTTP errors and timeouts redact the bot token before logging (`I6`).
