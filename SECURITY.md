# Security Policy

## Protecting Sensitive Local Data

**Heimdall** handles WhatsApp multi-device sessions, group identifiers, and optional Telegram alert tokens. Keep these files strictly local and **never** commit them:

- `.env` (contains `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, and local paths)
- `data/auth/` (contains WhatsApp multi-device session credentials)
- `data/heimdall.db` (moderation audit logs and strike records)
- `config/groups.json` (real `@g.us` group JIDs and immune member lists)
- Any real phone numbers, WhatsApp LIDs, or private chat excerpts

## Reporting a Vulnerability

If you discover a security or privacy issue in this repository:

1. **Do not** open a public GitHub Issue with exploit details or sensitive data.
2. Report it privately via **GitHub Security Advisories** (`Security → Advisories → Report a vulnerability`) on `agungdunggio/heimdall`.
3. Include steps to reproduce and potential impact so it can be patched promptly.
