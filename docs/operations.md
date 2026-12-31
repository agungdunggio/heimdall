# Operations & Deployment Guide

## 1. Initial Pairing (Local Dev)

1. Make sure the bot WhatsApp account is a **group admin** in every whitelisted group you want Heimdall to moderate.
2. Start Heimdall:
   ```bash
   pnpm dev
   ```
3. Scan the terminal QR code via **WhatsApp → Linked Devices → Link a Device**.
4. Open **Note-to-Self** on WhatsApp and send `!guard status`.

## 2. Note-to-Self Commands

Only `fromMe` messages sent in **Note-to-Self** starting with `!guard` are processed. All other personal notes are ignored.

| Command | Description |
| :--- | :--- |
| `!guard status` | Shows global active/paused state, audit mode, group counts, and event totals. |
| `!guard groups` | Lists every whitelisted group with `enabled/disabled`, `active/paused`, `dry-run/enforce`, and active rules. |
| `!guard pause` | Pauses moderation globally. |
| `!guard pause <group>` | Pauses moderation for one group (by `id` or unique name). |
| `!guard resume` | Resumes moderation globally. |
| `!guard resume <group>` | Resumes moderation for one group. |
| `!guard dryrun <group> <on\|off>` | Toggles per-group dry-run mode (persisted in SQLite across restarts). |
| `!guard audit <on\|off>` | Toggles global audit mode live (persisted in SQLite across restarts). |
| `!guard help` | Prints the command list. |

## 3. Safe Payload Audit Workflow

When enabling Heimdall in a new group or investigating new prank audio/sticker formats:

1. Start with `AUDIT_MODE=true` in `.env` and `auditUnknownStickers: true` in `config/groups.json`.
2. Let Heimdall observe traffic. Check logs for sanitized structural summaries:
   ```text
   Audit payload observed (no delete/strike)
   payloadSummary: "kind=sticker anim=true mime=image/webp bytes=12480 keys=stickerMessage"
   ```
   No message text, captions, or media bytes are stored or logged (`I6`).
3. Confirm View Once and prank media detections match expectations via `dry_run` alerts.
4. Disable audit mode when ready: `!guard audit off` (and `!guard dryrun <group> off`).

## 4. Community Kick-Poll (Prank Video/Audio)

Members can trigger a moderated community vote on an ordinary (non-GIF, non-View Once) video or audio message:

1. **Report:** Reply to the offending video/audio message and mention `@Heimdall` (the bot account).
2. **Threshold:** By default, **2 distinct non-admin reporters** or **1 group admin/owner** immediately opens a native single-choice WhatsApp poll (`Keluarkan` / `Pertahankan`).
3. **Voting window:** The poll stays open for **3 minutes** (`180` seconds). Bot votes, `fromMe`, and target self-votes are ignored.
4. **Outcome:** Removal requires **at least 5 total votes** (`minTotalVotes`) and strictly **`Keluarkan > Pertahankan`**. Ties or under-quorum polls keep the member in the group.
5. **Enforcement:** When a poll passes (and neither global `AUDIT_MODE` nor group `dryRun` is active), Heimdall optionally deletes the offending video (`deleteVideoOnKick`), re-verifies fresh group admin metadata (`I2`), removes the participant, records a `kicked` moderation event (`applyStrike: false`), and sends a sanitized owner alert. Active polls persist in SQLite and recover timers automatically across restarts; `poll_message_secret_b64` is cleared on resolution.

### `kickPoll` Configuration Options (`config/groups.json`)

| Key | Default | Range | Description |
| :--- | :--- | :--- | :--- |
| `enabled` | `true` | boolean | Enables/disables kick-poll triggers and execution for the group. |
| `minReporters` | `2` | `1`–`10` | Distinct reporters needed to open a poll. |
| `adminSingleTrigger` | `true` | boolean | Allows a single group admin/owner mention to open a poll immediately. |
| `durationSeconds` | `180` | `30`–`1800` | Voting window duration in seconds. |
| `minTotalVotes` | `5` | `1`–`100` | Minimum valid votes required before removal can occur. |
| `maxMessageAgeSeconds` | `900` | `60`–`86400` | Maximum age of a cached target video/audio eligible for reporting. |
| `maxKicksPerHour` | `3` | `1`–`20` | Hourly per-group kick rate limit (`I3`). |
| `reporterCooldownSeconds` | `900` | `0`–`86400` | Cooldown between non-admin reports per group. |
| `deleteVideoOnKick` | `true` | boolean | Attempts to delete the reported video/audio when a kick poll passes. |

## 5. Running 24/7 with Docker Compose

Stop any local `pnpm dev` instance first so two processes never share `./data/auth`:

```bash
docker compose up -d --build
docker compose logs -f
```

`docker-compose.yml` mounts:
- `./data:/app/data` (WhatsApp session auth + SQLite database)
- `./config:/app/config:ro` (read-only group whitelist)

Hardening flags enabled: `restart: unless-stopped`, `no-new-privileges:true`, `cap_drop: [ALL]`, `read_only: true`, `tmpfs: [/tmp:noexec,nosuid,size=32m]`, `mem_limit: 256m`, `pids_limit: 64`, non-root `node` user.

Restrict host permissions on runtime secrets, session auth, and the database before starting:

```bash
chmod 600 .env config/groups.json data/heimdall.db
chmod 700 data data/auth
```

For 24/7 production, keep `REVOKE_RATE_LIMIT_PER_MIN` within a conservative range (`10`–`40`) to prevent runaway revoke loops or WhatsApp throttling (`I3`).

## 6. 24/7 Hosting Options

Because Heimdall only runs a lightweight Node.js 22 Baileys socket and local SQLite (no headless browser, no GPU), it fits comfortably inside **512 MB RAM**:

- **Oracle Cloud Always Free (ARM Ampere / AMD Micro)**: Strongest free 24/7 option with persistent disk and static public IP. Deploy with Docker Compose.
- **GCP `e2-micro` (Always Free tier)**: Works well for 1–5 small/medium groups with a swap file (e.g. 512 MB–1 GB) and Docker Compose.
- **Local Armbian STB / Android Termux**: Low-cost home option using your residential ISP IP. Keep power/network stable and avoid aggressive OS battery killers on Termux.

> [!WARNING]
> **Avoid rotating VPN or residential/datacenter proxy IPs.** Frequently changing source IPs on a Linked Device session triggers WhatsApp security disconnects, forced re-pairing, or account bans. Use one stable IP (home ISP or a single static VPS IP).

## 7. Backups & Troubleshooting

- **Back up safely:** Copy `data/auth/`, `data/heimdall.db`, `.env`, and `config/groups.json` to encrypted private storage. Never push backups to Git.
- **Logged out (`DisconnectReason.loggedOut`):** Stop the process, remove `data/auth/`, start Heimdall again, and re-scan the QR code.
- **Messages skipped with `admin_metadata_unavailable`:** Confirm the WhatsApp connection is healthy and the bot account is still a member/admin of the group. Heimdall intentionally fails closed (`I2`) rather than risking deleting an admin's message.
- **Delete failed (`delete_failed`):** Verify the bot WhatsApp account has **Group Admin** permission in that group. No strike is recorded on failed revokes (`I3`).
