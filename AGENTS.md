# AGENTS.md

Instructions for AI coding agents and contributors working in **Heimdall** (`agungdunggio/heimdall`).

## Repository Map

- `src/channels/` — Channel adapter contract and WhatsApp adapter (`@whiskeysockets/baileys`, strict DM drop, group whitelist gate, message revoke).
- `src/core/` — Moderation orchestrator, admin/owner immunity guard, revoke rate-limiter, non-recursion guard, and strike handling.
- `src/detectors/` — View Once media detector and prank audio/sticker media detectors.
- `src/db/` — SQLite connection via `@libsql/client`, Drizzle schema, and moderation/strike repository.
- `src/notifications/` — Optional Telegram Bot owner alert notifier.
- `src/config/` — Zod env loader, group whitelist loader (`config/groups.json`), and redacted Pino logger.
- `docs/` — Domain/security invariants (`INVARIANTS.md`) and future architecture/operations docs.
- `.agents/skills/` — Project-scoped agent skills tracked in Git (e.g., future `verify-formal-<property>/`).

## Hard Safety Rules

1. **Never push directly to `main` or force-push `main`/`dev`**: Work flows from `<type>/<id>-<slug>` → PR → `dev` → release PR → `main`.
2. **Public repository privacy**: Never commit, stage, or print `.env`, `config/groups.json`, `data/`, `docs-dev/`, Telegram bot tokens, real `@g.us` group JIDs, real phone numbers, WhatsApp LIDs, or private chat excerpts.
3. **Never weaken core moderation guards**: Never bypass or weaken DM drop (`I1`), strict group whitelist (`config/groups.json`), or Admin/Owner immunity (`I2`).
4. **Never auto-merge PRs**: Always stop after opening a PR and wait for CI (`verify`), code/security review, and explicit approval from `@agungdunggio` before merging into `dev` or `main`. Never run `gh pr merge` without explicit user confirmation for that PR.

## One Workflow for All Agents

Every agent, subagent, skill, and plugin workflow follows the same flow: **Issue → Branch → PR → code review → explicit user approval → merge**. Where a skill's or plugin's own git/PR defaults differ (e.g. local merge, direct commit to `dev`, auto-merge), this file takes precedence. Whoever delegates work must pass these rules on to the subagent.

## Issue → Branch → PR Workflow (1 Problem = 1 Issue = 1 PR)

For every new task, bugfix, or feature (skip only for pure Q&A, read-only exploration, or review follow-ups on an already-open PR):

1. Check open issues: `gh issue list`.
2. If no issue exists for the task, create **1 GitHub Issue** (`gh issue create` or via `.github/ISSUE_TEMPLATE/`) with a clear problem description, goal, and acceptance criteria. Record the issue number `#<id>`.
3. Create a branch from up-to-date `dev` using `<type>/<id>-<short-slug>` (e.g. `feat/12-view-once-detector`, `fix/15-admin-immunity`, `docs/18-update-readme`).
4. Implement changes, add or update Vitest unit/regression tests where applicable, audit `git diff` / `git diff --cached` for secrets and PII, and run all verification commands below.
5. Open **1 Pull Request** targeting `dev` (or `main` from `dev` for releases) using `.github/pull_request_template.md`:
   - **Summary**: smallest clear visual (Mermaid, diff-sketch, call/file tree).
   - **Evidence**: before/after (concrete command/test output or screenshot).
   - **Merge Danger**: `Door` (`one-way` | `two-way`) and `Blast Radius` (one-word scope).
   - Include `Closes #<id>`.
6. **Pre-merge security & code self-review**: Before handing off the PR, inspect the full diff line-by-line for privacy/secret leaks, DM/whitelist bypasses, admin immunity gaps, revoke recursion or rate-limit bypasses, strike inconsistencies, unbounded caches/media, missing input validation, flaky tests, and invariant (`I1`–`I6`) regressions; document any residual risks in `Merge Danger`.
7. **Independent code review**: A separate review pass or agent, not the one that authored the change, reviews the diff. Self-review (step 6) does not replace it. Report its findings in the hand-off; if no independent review ran, say so.
8. **Stop & wait for review**: Do **not** merge the PR automatically. In your hand-off reply to the user, always include: (a) the PR link, (b) verification & test output, (c) an explicit **Code & Security Self-Review** summary (list findings or confirm `0 Critical/High/Medium findings`), (d) independent review status/findings, and (e) formal verification status if triggered. Merge only after CI (`verify`) passes and `@agungdunggio` explicitly approves.

## PR Slicing

- Slice work into small PRs that can each be reviewed on their own: **one concern per PR**, with its tests. Each slice has its own issue.
- Guideline: about **400 changed lines**, excluding lockfiles and generated files. If larger, split it or justify why in `Summary`.
- Order dependent slices as [Stacked PRs](#stacked-prs-sequential--dependent-work).

## Stacked PRs (Sequential / Dependent Work)

When a large feature is best split into ordered, dependent changes (e.g. `#18` → `#19` → `#20`):

1. Branch the child PR from the parent PR's branch (not `dev`).
2. Set the child PR base to the parent branch: `gh pr create --base <parent-branch>`.
3. Add label `stacked` (if available) and put the chain at the top of `Summary`: `Stack: #18 → #19 (this PR) → #20`.
4. After the parent PR merges into `dev`, retarget the child PR base to `dev`, rebase onto `origin/dev`, and push with `git push --force-with-lease` (**only** on feature branches, never on `dev` or `main`).

## Parallel Work (Independent / Concurrent Tasks)

When working on 2+ independent issues at the same time:

1. Use a separate **Git worktree** per issue (`git worktree add ../heimdall-wt-<id> -b <type>/<id>-<slug> dev`) or an isolated subagent workspace. **Never** mix two issues in one working tree.
2. Each worktree follows **1 Issue = 1 Branch = 1 PR** targeting `dev`.
3. If two tasks touch shared files (`src/core/moderator.ts`, `src/db/schema.ts`, `docs/INVARIANTS.md`), merge the shared change first as a base PR and stack on top.

## Conventional Commits

Use clear, atomic Conventional Commit messages:
- `feat: ...` — New feature
- `fix: ...` — Bug fix
- `docs: ...` — Documentation only
- `refactor: ...` — Code refactoring without behavior change
- `test: ...` — Adding or updating tests
- `chore: ...` — Tooling, CI, governance, or maintenance

## Verification Commands

```bash
pnpm type-check   # Must pass with 0 TypeScript errors
pnpm test         # Must pass all Vitest unit tests
pnpm build        # Must compile cleanly to dist/
```

Always preserve the domain & security invariants in [docs/INVARIANTS.md](docs/INVARIANTS.md).

## Formal Verification

- [docs/INVARIANTS.md](docs/INVARIANTS.md) plus tests (including property-based tests) are **not** formal proof. Never claim "formally verified" from tests alone.
- A formal check is required **only** for changes to the high-risk safety state machines:
  1. Admin/Owner Immunity (`I2`: `src/core/admin-guard.ts`, `src/core/moderator.ts`, `src/channels/whatsapp/client.ts`).
  2. Revoke Rate-Limit, Non-Recursion & Strike Consistency (`I3`: `src/core/rate-limiter.ts`, `src/core/moderator.ts`, `src/db/repository.ts`).
  Other changes (detectors, config parsing, logging, notifications, docs) need unit/regression tests, not a formal check.
- Keep one project skill per property under `.agents/skills/verify-formal-<property>/` (tracked in Git; `.claude/` is gitignored). Create the skill if it does not exist yet when touching a covered state machine.
- State what the check covered, including its bounds, assumptions, and binding/replay checks.
- If the verifier (e.g., `tla2tools.jar` / Java) is not installed, report the check as **blocked** (in the PR and hand-off). Do not auto-install it.

## Releases & Tagging

Every release PR from `dev` to `main` MUST determine and bump the Semantic Version (`MAJOR.MINOR.PATCH`) in `package.json` and add a dated section in `CHANGELOG.md` before merging:

- **MAJOR** (`X.0.0`): breaking changes (`feat!:` / `BREAKING CHANGE`) or stability milestone.
- **MINOR** (`0.X.0`): backward-compatible new features (`feat:`).
- **PATCH** (`0.0.X`): bug fixes (`fix:`) or maintenance/docs-only release updates (`chore:`, `docs:`, `refactor:`, `perf:`).

Release rules:
1. Release PRs (`dev → main`) MUST include `Closes #<id>` for every resolved issue included in that release so GitHub auto-closes them on merge into `main`.
2. Release PRs require a full security + code review pass, green CI (`verify`), and explicit approval from `@agungdunggio`.
3. Merge `dev → main` ONLY with **Create a merge commit** (`--merge`, **NEVER** Squash & Merge, **NEVER** `--delete-branch`).
4. Immediately after merging `dev → main`:
   - Pull `origin/main`, create and push annotated tag `vX.Y.Z` on `main`.
   - Publish GitHub Release `Heimdall vX.Y.Z` via `gh release create vX.Y.Z`.
   - Fast-forward `dev` to `origin/main` and push `dev` so `dev` and `main` stay synchronized.
