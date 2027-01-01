# Changelog

All notable changes to **Heimdall** will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] - 2027-01-01

### Changed
- Polished GitHub repository presentation and v0.1.0 documentation (`#14`, `#15`): added rounded-square Heimdall icon (`docs/assets/icon.png`), dark-slate system architecture diagram (`docs/assets/architecture.svg`), GitHub release badge, Community Kick-Poll & formal-verification summaries in bilingual `README.md` / `README.id.md`, and synced `kick_polls`/`kick_poll_votes` module tree and ERD in `docs/architecture.md`.

## [0.1.0] - 2026-12-31

### Added
- Initial repository bootstrap, TypeScript/Vitest/Drizzle tooling, Docker & Compose setup (non-root `node` user, read-only config mount, `cap_drop: [ALL]`), CI workflow, Dependabot, governance docs (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CONTRIBUTING.md`, `SECURITY.md`), and domain/security invariants (`docs/INVARIANTS.md`).
- Core WhatsApp group moderation guard (`#1`, `#2`): strict DM drop (`I1`), group whitelist gate (`config/groups.json`), Admin/Owner immunity (`I2`), sliding-window revoke rate-limiter & non-recursion guard (`I3`), View Once/PTV/prank detection, audit & dry-run modes (`I4`), `!guard` Note-to-Self commands, SQLite persistence (`@libsql/client` + Drizzle ORM), redacted Telegram owner alerts (`I6`), and bilingual documentation.
- Community kick-poll moderation Phase 1 (`#9`, `#10`, `#11`, `#12`): optional `kickPoll` config schema, `kick_polls` & `kick_poll_votes` SQLite tables with atomic stale-vote rejection and idempotent resolution, pure kick-poll policy engine (2 distinct reporters or 1 admin, 3-minute native WhatsApp poll, minimum 5 total votes and `Keluarkan > Pertahankan`, ties keep, per-group hourly kick rate limit, fresh `I2` re-check), structural `mentionedJids`/`quotedContext` extraction, bounded `recentMediaMessages` cache, restart-safe `getMessage` secret lookup (fail-closed without `remoteJid`), Baileys `messages.update` `pollUpdates` listener, defense-in-depth `removeGroupParticipant` checking per-participant status before message deletion, `onConnectionOpen` poll recovery, and updated docs/tests.

### Fixed
- Detect `audioStickerMessage`, `audioStickerPackMessage`, `lottieStickerMessage`, `spoilerMessage`, `conditionalRevealMessage`, and `stickerPackMessage` wrappers; handle `<unavailable type="*audio_sticker*"/>` stanzas and log unsupported `<unavailable>` metadata strictly after the `I1` whitelist gate; fix Pino child logger `level` option and redact `myPN`/`myLID` (`#3`, `#4`).
- Normalize participant JIDs via `cleanMessage()` after `decodeMessageNode()` and `stripDeviceSuffix` before admin revoke on raw `CB:message` View Once stanzas (`#5`, `#6`).

### Security
- Add bounded FIFO alert cooldown (`+N suppressed` summary), clear `groupAdminCache` on `connection === 'open'`, redact `!guard` catch error logs, pin CI workflow actions to 40-char commit SHAs with `permissions: { contents: read }`, harden Docker Compose (`read_only`, `tmpfs`, `mem_limit`, `pids_limit`), and override `@esbuild-kit/core-utils>esbuild` to `^0.25.12` (`#7`, `#8`).
