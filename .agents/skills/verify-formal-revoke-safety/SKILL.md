---
name: verify-formal-revoke-safety
description: Formal TLA+ verification spec for Heimdall invariant I3 (Revoke Rate-Limit, Non-Recursion & Strike Consistency). Use when modifying src/core/policy.ts, src/core/orchestrator.ts, src/channels/whatsapp/client.ts, or src/db/repository.ts.
---

# Formal Verification: Revoke Rate-Limit, Non-Recursion & Strike Consistency (`I3`)

Checks that:
- Deletes per group within the sliding window never exceed `RateLimit`.
- Messages revoked by Heimdall (`botRevoked`) or already processed (`processed`) never trigger a second revoke or strike.
- Strikes are strictly bounded by confirmed enforced deletes (`struck \subseteq deleted`).

## Spec Files

- [spec/RevokeSafety.tla](spec/RevokeSafety.tla)
- [spec/RevokeSafety.cfg](spec/RevokeSafety.cfg)

## Bounds & Assumptions

- Finite model checking with `Messages = {m1, m2, m3}`, `RateLimit = 2`, `auditMode \in BOOLEAN`.
- SQLite transaction atomicity ensures `moderation_events` unique `(group_id, message_id)` and `member_strikes` increment commit together.

## Run TLC (requires pre-installed `tla2tools.jar`)

```bash
java -cp /path/to/tla2tools.jar tlc2.TLC \
  -config .agents/skills/verify-formal-revoke-safety/spec/RevokeSafety.cfg \
  .agents/skills/verify-formal-revoke-safety/spec/RevokeSafety.tla
```

If `tla2tools.jar` is not installed, report the check as **blocked** (do not auto-install).
