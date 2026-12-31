# Heimdall

WhatsApp group moderation guard bot that auto-deletes **View Once** and **prank audio/sticker** media as group admin.

> **Status:** Early bootstrap (`v0.1.0`). Moderation runtime modules will be added via small, reviewed PRs following [AGENTS.md](AGENTS.md).

## Quick Start

1. Requires **Node.js >= 22** and **pnpm 10**.
2. Copy configuration templates (never commit the real copies):
   ```bash
   cp .env.example .env
   cp config/groups.example.json config/groups.json
   ```
3. Install dependencies and verify:
   ```bash
   pnpm install
   pnpm type-check && pnpm test && pnpm build
   ```

## Safety & Governance

- [docs/INVARIANTS.md](docs/INVARIANTS.md) — Core domain & security invariants (`I1`–`I6`).
- [AGENTS.md](AGENTS.md) — Workflow, PR slicing, formal verification, and release rules.
- [CONTRIBUTING.md](CONTRIBUTING.md) — Contributor guide.
- [SECURITY.md](SECURITY.md) — Sensitive data protection and private vulnerability reporting.
- [LICENSE](LICENSE) — MIT License.
