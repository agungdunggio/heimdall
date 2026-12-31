# Heimdall System Architecture

Heimdall is a deterministic, fail-closed WhatsApp group moderation guard designed around six domain & security invariants (`I1`–`I6` in [INVARIANTS.md](INVARIANTS.md)).

## Module Layout

```text
src/
├── config/
│   ├── env.ts           # Zod environment loader (strict boolean parsing, paired Telegram check)
│   ├── groups.ts        # Zod whitelist schema for config/groups.json (enforces exemptAdmins=true)
│   └── logger.ts        # Pino logger with secret, JID, and message text redaction
├── db/
│   ├── schema.ts        # Drizzle SQLite tables (groups, moderation_events, member_strikes, guard_state)
│   ├── index.ts         # @libsql/client init with PRAGMA foreign_keys = ON
│   └── repository.ts    # Atomic idempotent moderation event & strike persistence
├── channels/
│   ├── types.ts         # Channel contract & privacy-safe InspectedPayload types
│   └── whatsapp/
│       ├── jid.ts       # JID normalization, LID↔PN resolver, BoundedFifoSet / BoundedFifoMap
│       ├── inspect.ts   # Crash-safe View Once, PTV, sticker, audio & video structural inspector
│       └── client.ts    # Baileys v7 adapter (I1 gate, CB:message View Once, admin cache, revoke)
├── core/
│   ├── policy.ts        # Pure deterministic policy engine (I1–I4) + SlidingWindowRateLimiter
│   ├── control.ts       # Note-to-Self !guard command handler
│   └── orchestrator.ts  # Coordinates inspection, policy, delete, DB logging, and owner alerts
├── notifications/
│   └── telegram.ts      # Token-redacted TelegramAlertNotifier + CompositeOwnerAlertNotifier
└── index.ts             # App wiring & graceful SIGINT/SIGTERM shutdown
```

## Message Moderation Flow

```mermaid
sequenceDiagram
    participant WA as WhatsApp (Baileys v7)
    participant Adapter as WhatsAppGroupAdapter
    participant Inspect as inspectWhatsAppMessage
    participant Orch as GuardOrchestrator
    participant Policy as evaluatePolicy
    participant DB as GuardRepository (SQLite)
    participant Alert as CompositeOwnerAlertNotifier

    WA->>Adapter: messages.upsert / CB:message stanza
    Adapter->>Adapter: Drop DMs, broadcasts, newsletters, non-whitelisted groups (I1)
    Adapter->>Adapter: Check botSentIds, botRevokedIds & bounded FIFO dedup (I3, I5)
    Adapter->>Inspect: Extract structural metadata only (no text/media buffers) (I4, I6)
    Inspect-->>Adapter: InspectedPayload
    Adapter->>Orch: onGroupMessage(msg)
    Orch->>DB: Check idempotency & load group flags (paused, dryRun)
    Orch->>Adapter: getGroupAdmins(groupJid) (TTL cache, fail-closed on error) (I2)
    Orch->>Policy: evaluatePolicy(...)
    alt delete
        Orch->>Adapter: deleteMessage(groupJid, deleteKey) (tracks botRevokedIds first)
        Orch->>DB: Transaction: insert moderation_events + increment member_strikes (I3)
        Orch->>Alert: Notify Note-to-Self + optional Telegram (sanitized)
    else dry_run / audit_only / skip_immune / skip_admin_unavailable / rate_limited
        Orch->>DB: Record moderation_events (applyStrike = false)
        Orch->>Alert: Notify when actionable (dry_run, unavailable, rate_limited)
    end
```

## View Once & Prank Sticker Detection

- **View Once (`I4`)**: Unwraps nested `ephemeralMessage`, `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `deviceSentMessage`, `documentWithCaptionMessage`, `editedMessage`, and `associatedChildMessage` wrappers (max depth 5), checks inner `viewOnce` flags on `imageMessage`, `videoMessage`, `ptvMessage`, and `audioMessage`, and listens to raw `CB:message` binary stanzas for Linked Device `<unavailable type="*view_once*"/>` payloads (when `<enc>` and `<plaintext>` children are absent).
- **Audio / Prank Stickers**: Checks `stickerMessage.audioMessage` (protobuf embedded audio), non-image sticker MIME types (`audio/*`, `video/*`), and unexpected audio-related keys. When `auditUnknownStickers: true`, unrecognized stickers are logged structurally (`kind=sticker`, `mime`, `anim`, `lottie`, `bytes`, `keys`) with no message content so you can verify new prank formats before enforcing deletion.

## Database Schema (SQLite)

```mermaid
erDiagram
    groups ||--o{ moderation_events : "has"
    groups ||--o{ member_strikes : "tracks"

    groups {
        text id PK
        text group_jid UK
        text display_name
        integer enabled
        integer dry_run
        integer paused
        integer created_at
        integer updated_at
    }

    moderation_events {
        integer id PK
        text group_id FK
        text message_id
        text sender_jid
        text rule_matched
        text action
        integer strike_applied
        text payload_summary
        integer created_at
    }

    member_strikes {
        integer id PK
        text group_id FK
        text sender_jid
        integer strike_count
        text last_rule
        text last_message_id
        integer updated_at
    }

    guard_state {
        text key PK
        text value
        integer updated_at
    }
```

## Bounded Memory (`I5`)

- `botSentIds`, `botRevokedIds`, `handledMessageIds`: `BoundedFifoSet` (default 500 entries).
- `lidToPn` cache: bounded `Map` (default 500 entries).
- `groupAdminCache`: `BoundedFifoMap` (default 100 groups, 5-minute TTL, invalidated on `group-participants.update` and `groups.update`).
- `SlidingWindowRateLimiter`: bounded `BoundedFifoMap` (max 500 groups, 60-second sliding window).
