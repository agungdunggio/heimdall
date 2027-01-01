<p align="center">
  <img src="docs/assets/icon.png" alt="Heimdall Icon" width="128" />
</p>

<h1 align="center">Heimdall</h1>

<p align="center">
  🌐 <strong>English</strong> · <a href="README.id.md">Bahasa Indonesia</a>
</p>

<p align="center">
  <a href="https://github.com/agungdunggio/heimdall/actions/workflows/ci.yml"><img src="https://github.com/agungdunggio/heimdall/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="https://github.com/agungdunggio/heimdall/releases"><img src="https://img.shields.io/github/v/release/agungdunggio/heimdall" alt="Release" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white" alt="Node" />
  <img src="https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white" alt="TypeScript" />
</p>

A WhatsApp group moderation guard bot powered by **Baileys v7** and **SQLite (`@libsql/client` + Drizzle ORM)**.  
Heimdall auto-deletes **View Once ("sekali lihat")** media, **PTV video notes**, and configurable **prank audio/sticker** payloads — and supports **community kick-poll** moderation for ordinary prank videos/audio — while staying strictly safe through DM drop, group whitelisting, admin/owner immunity, dry-run/audit mode, and per-group revoke rate limiting.

---

## Architecture Overview

![Heimdall System Architecture](docs/assets/architecture.svg)

## Key Features

- **Strict Group Whitelist & Zero DM Processing (`I1`)**: Drops all direct messages (`@s.whatsapp.net`, `@lid`), `status@broadcast`, newsletters, and non-whitelisted `@g.us` groups immediately.
- **Admin, Owner & Self Immunity (`I2`)**: Never deletes or strikes messages from the bot itself, group owner, group admins/superadmins, or `exemptSenders`. Fails closed (skips delete) if group admin metadata cannot be fetched.
- **Rate-Limit, Non-Recursion & Atomic Strikes (`I3`)**: Sliding-window per-group revoke limit (`REVOKE_RATE_LIMIT_PER_MIN`), `botRevokedIds` & `protocolMessage` non-recursion guard, and SQLite transactional idempotency ensuring strikes are recorded only on confirmed enforced deletes.
- **View Once & Linked Device Coverage (`I4`)**: Detects `viewOnceMessage`, `viewOnceMessageV2`, `viewOnceMessageV2Extension`, `ptvMessage`, inner `viewOnce` flags, and raw `CB:message` `<unavailable type="*view_once*"/>` Linked Device stanzas with bounded FIFO deduplication (`I5`).
- **Community Kick-Poll Moderation**: Members can reply to an ordinary (non-GIF, non-View Once) video or audio message and mention `@Heimdall` (**2 distinct reporters** or **1 group admin/owner**) to open a **3-minute** native single-choice WhatsApp poll (`Keluarkan` / `Pertahankan`). Removal requires **at least 5 valid votes** and strictly **`Keluarkan > Pertahankan`** (ties keep), performs a fresh `I2` admin metadata re-check, optionally deletes the offending video, recovers active timers across restarts via SQLite, and clears poll secrets on resolution.
- **Privacy-Safe Payload Audit Mode (`I4`, `I6`)**: Inspects sticker/video/audio structure (`audioMessage`, MIME type, duration, wrapper chain, top-level keys) without logging or storing private message text, captions, or media bytes.
- **Note-to-Self Remote Controls**: Manage the guard from WhatsApp **Note-to-Self** with `!guard status`, `!guard groups`, `!guard pause [group]`, `!guard resume [group]`, `!guard dryrun <group> <on|off>`, `!guard audit <on|off>`, and `!guard help`.
- **Optional Telegram Owner Alerts**: Sends sanitized moderation alerts to both WhatsApp Note-to-Self and an optional Telegram chat with token redaction (`I6`).

---

## Documentation

| Document | Description |
| :--- | :--- |
| [System Architecture](docs/architecture.md) | Component flow, sequence diagram, invariants enforcement, and SQLite ERD |
| [Configuration Guide](docs/configuration.md) | `.env` reference, `config/groups.json` schema, moderation rules, and Telegram setup |
| [Operations & Deployment](docs/operations.md) | QR pairing, `!guard` commands, safe payload audit workflow, Docker Compose, and 24/7 VPS notes |
| [Domain & Security Invariants](docs/INVARIANTS.md) | Formal invariant definitions (`I1`–`I6`) and verification matrix |

---

## Quick Start

1. Requires **Node.js >= 22** and **pnpm 10**.
2. Install dependencies:
   ```bash
   pnpm install
   ```
3. Copy local configuration templates *(gitignored — never commit real values)*:
   ```bash
   cp .env.example .env
   cp config/groups.example.json config/groups.json
   ```
4. Edit `config/groups.json` with your target `@g.us` group JID(s), keeping `dryRun: true` and `AUDIT_MODE=true` initially to verify detections safely.
5. Start Heimdall and pair via **WhatsApp → Linked Devices**:
   ```bash
   pnpm dev
   ```
   Send `!guard status` in **Note-to-Self** to confirm it is running.

---

## Running 24/7 with Docker

Stop any local `pnpm dev` process first so two instances never share `./data/auth`:

```bash
docker compose up -d --build
docker compose logs -f
```

See [docs/operations.md](docs/operations.md) for Oracle Cloud Always Free, GCP `e2-micro`, Armbian STB / Termux notes, and IP stability warnings.

---

## Verification Commands

```bash
pnpm type-check   # TypeScript check
pnpm test         # Run Vitest unit & security tests
pnpm build        # Compile to dist/
```

---

## Formal Verification

Message-revoke safety state machines are checked with bounded **TLA+ / TLC** models under `.agents/skills/`:

- `AdminImmunity.tla` — verifies `I2` (Admin/Owner/Self immunity, fail-closed on unavailable metadata).
- `RevokeSafety.tla` — verifies `I3` (per-group rate-limit, non-recursion, and `struck ⊆ deleted`).

Community kick-poll transitions are currently verified by Vitest unit and integration tests (not separate TLA+ specs).

---

## Governance

- [AGENTS.md](AGENTS.md) — Workflow (`Issue → Branch → PR`), review, formal verification, and release rules.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Contributor guidelines.
- [SECURITY.md](SECURITY.md) — Privacy protection and vulnerability reporting.
- [LICENSE](LICENSE) — MIT License.

---

## Disclaimer

Intended for authorized WhatsApp group moderation where the bot account holds group admin permission and members are informed of group rules. Use a stable IP (avoid rotating VPN/proxy IPs) and review WhatsApp's Terms of Service before running a Linked Device bot in production.
