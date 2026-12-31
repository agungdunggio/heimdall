---
name: verify-formal-admin-immunity
description: Formal TLA+ verification spec for Heimdall invariant I2 (Admin/Owner Immunity). Use when modifying src/core/policy.ts, src/core/orchestrator.ts, or src/channels/whatsapp/client.ts admin immunity logic.
---

# Formal Verification: Admin/Owner Immunity (`I2`)

Checks that Heimdall **never** deletes a message or records a strike against:
- the bot itself (`fromMe` / `ownJids`),
- an exempt sender (`exemptSenders`),
- a group owner (`ownerJids`),
- a group admin/superadmin (`adminJids`), or
- any sender when group admin metadata is `unavailable` (fail-closed).

## Spec Files

- [spec/AdminImmunity.tla](spec/AdminImmunity.tla)
- [spec/AdminImmunity.cfg](spec/AdminImmunity.cfg)

## Bounds & Assumptions

- Finite model checking over 3 senders (`{bot, owner, admin, exempt, member}`), 1 group, metadata status `{"ready", "unavailable"}`.
- Device suffixes and LID ↔ PN normalization are assumed canonicalized by `stripDeviceSuffix` / `resolveCanonicalJid` prior to comparison.
- `exemptAdmins` is enforced `true` by `src/config/groups.ts`.

## Run TLC (requires pre-installed `tla2tools.jar`)

```bash
java -cp /path/to/tla2tools.jar tlc2.TLC \
  -config .agents/skills/verify-formal-admin-immunity/spec/AdminImmunity.cfg \
  .agents/skills/verify-formal-admin-immunity/spec/AdminImmunity.tla
```

If `tla2tools.jar` is not installed, report the check as **blocked** (do not auto-install).
