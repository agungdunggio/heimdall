# Domain & Security Invariants

Lightweight Formal Verification specification for **Heimdall** (`src/channels`, `src/core`, `src/detectors`, `src/db`, `src/notifications`, `src/config`).
Every change to message routing, group whitelisting, admin immunity, revoke rate-limiting, strike persistence, media inspection, or logging **must** preserve the invariants below.

---

## Invariants (`I1`–`I6`)

### I1 — Strict Group Whitelist & Drop All DMs
- Direct messages (`@s.whatsapp.net`, `@lid`), status broadcasts (`status@broadcast`), and newsletters/channels are dropped immediately before media download, detector execution, or database writes.
- Only `@g.us` group chats explicitly listed and `enabled: true` in `config/groups.json` are processed.
- Groups absent from the whitelist or disabled (`enabled: false`) never trigger revokes, strikes, or moderation alerts.

### I2 — Admin/Owner Immunity *(Formal Verification Target)*
- Messages sent by the bot itself (`fromMe`), the group owner, any current WhatsApp group admin/superadmin, or any JID listed in the group's `immuneJids` are **strictly immune** from auto-deletion and strike recording.
- Immunity checks must normalize device suffixes and LID ↔ PN mappings before comparison.
- When group metadata cannot be fetched or admin status is uncertain, fail closed for deletion (do **not** revoke and do **not** strike) and log/alert for audit visibility.

### I3 — Revoke Rate-Limit, Non-Recursion & Strike Consistency *(Formal Verification Target)*
- Auto-revokes per group are bounded by `REVOKE_RATE_LIMIT_PER_MIN` to prevent runaway deletion loops or WhatsApp account throttling.
- Revoke/protocol events emitted by Heimdall's own actions (`botRevokedIds` / `protocolMessage` type `REVOKE`) never re-enter detection or trigger recursive revokes or duplicate strikes.
- Each offending message ID is processed at most once (idempotent deduplication).
- A strike is recorded if and only if the violation is confirmed, the sender is non-immune, the message has not already been struck, and moderation is not in `AUDIT_MODE` (or dry-run strikes are explicitly separated from enforced strikes).

### I4 — View Once & Sound-Media Fail-Safe + Audit Mode
- View Once media (`viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `ptvMessage`, inner `viewOnce` flags, and Linked Device unavailable `<unavailable type="*view_once*"/>` payloads) and prank audio/sticker rules degrade safely on malformed or unavailable payloads without crashing the listener.
- When global `AUDIT_MODE=true` or a group's `auditMode: true`, Heimdall logs/alerts detections **without** sending WhatsApp revoke commands or incrementing enforced strikes.
- Detector failures fail closed (skip revoke, record sanitized error log) rather than deleting innocent messages.

### I5 — Bounded Caches & Streaming Limits
- All in-memory deduplication and JID mapping caches (`botRevokedIds`, `handledMessageIds`, `lidToPn`, group metadata caches) must use bounded FIFO/LRU eviction rather than growing unbounded.
- Any media download performed for audio/sticker fingerprinting must enforce declared `fileLength` checks and streaming byte-limit aborts before buffering into memory.

### I6 — Privacy & Secret Redaction
- Runtime secrets and private identifiers (`.env`, `config/groups.json`, `data/auth/`, `data/heimdall.db`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, real `@g.us` group JIDs, phone numbers, LIDs) are gitignored and never committed to this public repository.
- Pino logger redacts tokens, authorization headers, raw phone numbers/JIDs where appropriate, and private message bodies.
- Optional Telegram owner alerts include only sanitized moderation metadata and never leak bot tokens or full chat transcripts.

---

## Verification Matrix

> **Note:** This specification plus Vitest tests (including any property-based tests) are **not** formal proof. Never claim "formally verified" from tests alone.

| Invariant | Modules | Tests | Formal Check |
| --- | --- | --- | --- |
| I1 (Group Whitelist & Drop DMs) | `src/channels/whatsapp/client.ts`, `src/config/groups.ts`, `src/core/policy.ts` | Unit/regression tests | Tests only |
| I2 (Admin/Owner Immunity) | `src/core/policy.ts`, `src/core/orchestrator.ts`, `src/channels/whatsapp/client.ts` | Unit/regression tests | Required on changes via [.agents/skills/verify-formal-admin-immunity/SKILL.md](../.agents/skills/verify-formal-admin-immunity/SKILL.md) |
| I3 (Rate-Limit, Non-Recursion & Strikes) | `src/core/policy.ts`, `src/core/orchestrator.ts`, `src/channels/whatsapp/client.ts`, `src/db/repository.ts` | Unit/regression tests | Required on changes via [.agents/skills/verify-formal-revoke-safety/SKILL.md](../.agents/skills/verify-formal-revoke-safety/SKILL.md) |
| I4 (View Once/Sound Fail-Safe & Audit Mode) | `src/channels/whatsapp/inspect.ts`, `src/core/policy.ts`, `src/core/orchestrator.ts` | Unit/regression tests | Tests only |
| I5 (Bounded Caches & Streaming Limits) | `src/channels/whatsapp/jid.ts`, `src/channels/whatsapp/client.ts`, `src/core/policy.ts` | Unit/regression tests | Tests only |
| I6 (Privacy & Secret Redaction) | `src/config/logger.ts`, `src/channels/whatsapp/inspect.ts`, `src/notifications/telegram.ts` | Unit/regression tests | Tests only |
