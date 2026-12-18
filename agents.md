# Flight Deck Agent Guide

Keep `agents.md` and `claude.md` identical.

## Repository scope

Flight Deck is the browser client for Wingman Be Free. It owns browser UX,
Dexie-backed local state, Tower transport adapters, record translators,
background sync, workspace switching, and browser-side onboarding. Tower owns
authority semantics and its database; Autopilot owns agent/runtime lifecycle.

Before changing behavior, read the relevant material in `docs/`. Start with
`README.md`, `docs/checkout_semantics.md`, and the applicable files under
`docs/design/`. Important implementation seams are:

- `src/app.js`: main Alpine state and user-facing orchestration
- `src/db.js`: Dexie schema and persistence
- `src/api.js`: signed Tower requests
- `src/workspaces.js`: workspace normalization
- `src/worker/`: background materialization, flush, pull, and SSE behavior
- `src/translators/`: family-specific local and outbound mappings
- `src/sync-families.js`: sync-family registration
- `tests/`: unit, integration, and browser coverage

## NStack backend independence

Build Ambulando features through supported generic NStack contracts where those contracts meet the full permission, concurrency, revision and sync requirements. App domain schemas, editor/template registries and workflows belong to Ambulando. Before proposing a NStack endpoint, table or shared-contract change, read the installed `wingman-be-free-platform` skill and `references/pluggable-app-boundary.md`, identify the exact generic capability gap and propose a reusable primitive. Preserve existing typed Docs/Files/chat APIs and record identities until a separately scoped migration is validated. Do not assume app-signed database APIs are safe for end-user clients.

## Design rules

- Render persisted collections from Dexie, preferably with `liveQuery`.
- Keep transport, local-row, and rendered-UI shapes separate.
- Keep heavy sync, crypto, migration, and reconciliation work off the main thread.
- Make workspace-aware asset lookup backend-aware.
- Preserve good partial workspace metadata when remote payloads are sparse.
- Keep shared record-family payloads compatible with Tower, Yoke, and published
  schemas; coordinate contract changes across the owning repositories.
- Preserve scroll position when live chat or thread data changes unless the user
  explicitly requests a jump to the latest item.

## Local-first E1 sync requirements for Web

E1 protection must run inside the existing background sync pipeline. Use the
normal workspace switcher. Selection changes the visible workspace while all
enabled workspaces continue syncing. Never add a separate encryption UI or
worker. On any device, signing in with the same identity must let normal NStack
sync automatically discover and verify key grants without an Android transfer.

- Scope grants, keys, records, cursors and queued work to the NStack server,
  account and workspace. Use the operation's scope even after a switch.
- On pull, verify and decrypt protected records in background sync before
  writing ordinary readable application rows to the existing Dexie store.
  Web does not require SQLite. Preserve standard records and their wire format.
- Render, navigate, search and filter only from local state through the usual
  observation path. UI interactions must never wait for crypto or network sync.
- Commit each local edit and its durable outbox entry in one transaction,
  including offline. Before every protected send or retry, background sync must
  check the scoped grant, encrypt protected fields and sign the outgoing payload.
  Fail closed if keys are unavailable or verification fails. Keep affected work
  pending, never expose unverified content and never downgrade to plaintext.
- Require drift tests comparing equivalent readable local records across standard
  and E1 workspaces, checking both wire formats on initial sends and retries,
  and covering workspace switches during sync, offline edits, reconnect, missing
  keys and invalid grants. Verify interoperability against shared E1 test vectors.

## Build and release

This is a Vite project. Edit root `index.html` and source files, never generated
`dist/index.html`. The build creates `dist/` for local runtime and deployment;
generated `dist/` output is ignored and must not be committed.

After source changes:

1. Run focused tests, then `bun run test` when practical.
2. Run `bun run check:public-source`.
3. Follow `docs/release-notes.md`: use the next `.build-meta.json`
   `absoluteVersion`, add a matching `release-notes.json` entry (or an explicit
   no-user-visible-change entry), and run the release-note tests.
4. Run `bun run build` and confirm `dist/version.json` contains the final build.
5. Run `bun run verify:dist` and `git diff --check`, then commit source and build
   metadata without generated `dist/` output.

Use the repository's configured Wingman development runtime. Do not start a
standalone preview, deploy, or modify adjacent services unless the user asks.

After UI changes, run the scriptable, agent-independent Playwright performance
baseline:

```bash
PLAYWRIGHT_DISABLE_VIDEO=1 bun run test:e2e:perf
```

Compare the results against `docs/playwright-performance-baseline.md` or the
latest documented baseline, and report the observed baseline numbers in the
handoff instead of just saying the command passed. Meaningful regressions in
text entry, dropped characters, long tasks during typing, or loading/navigation
slowdown are unacceptable unless the product owner explicitly accepts the
regression.

## Shared-tree safety

Assume `main` is a shared working surface and every tracked, modified, or
untracked file is intentional. Preserve concurrent work.

- Do not delete, revert, rename, reorganize, refactor, or clean up outside the
  task explicitly requested by the user.
- Do not remove apparently dead or duplicate code; it may be incomplete work
  from another session.
- Do not make drive-by fixes. Report unrelated findings instead.
- Inspect existing changes before editing overlapping files. If concurrent work
  creates an unsafe conflict, stop and ask.
- Never hide work with `git stash` or by editing `.gitignore`.
- Never rewrite history or run destructive Git cleanup. In particular, do not
  use `git revert`, destructive `git reset`, broad `git restore`/`checkout`,
  `git clean`, force-push, interactive rebase, ref deletion, or hook bypasses
  without explicit in-conversation approval.
- If dangling Git objects are discovered before an approved destructive action,
  preserve them under `refs/recovery/`; never run `git gc` or `git prune`.
- Commit coherent, tested checkpoints. In a shared integration tree, include
  all compatible non-ignored state requested for the checkpoint and explain any
  files that must remain dirty.

## Completeness and validation

Do not leave orphan scaffolding. A new persisted record family normally needs
its Dexie table, translator, worker dispatch, sync registration, UI consumer,
and tests in the same coherent change.

## Unused-code and dead-path reporting

Run `bun run unused:report` when changing module boundaries, removing features,
or noticing stale paths while working. The Knip report is intentionally
report-first and non-blocking: use it to gather evidence for unused files,
dependencies, exports, duplicate exports, and unlisted imports, but do not
silently delete broad findings without task scope and review.

Feed unused-code and suspected dead-path findings back to the managing agent in
task comments, callbacks, or handoffs. If a notable stale path is outside the
active task, flag it to the product owner or manager after the update instead
of folding cleanup into unrelated work.

Static unused-code output does not prove runtime deadness. For suspected dead
runtime paths, recommend or add focused coverage, browser-flow probes, feature
flag coverage, or production telemetry before removing behavior.

Required baseline validation:

```bash
bun run check:public-source
bun run test
bun run build
git diff --check
```

If a change affects a real browser flow, state whether a manual or Playwright
pass remains necessary. Playwright must use a local Tower by default; external
backend tests require an explicit target and exact acknowledgement as enforced
by `playwright.config.cjs`.

## Conventional Commits

- Every commit must follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/).
- Use `<type>[optional scope][!]: <description>`, with an optional body and footer(s).
- Use `feat` for new features and `fix` for bug fixes. Other suitable types include `docs`, `refactor`, `test`, `build`, `ci`, `chore`, `perf`, `style`, and `revert`.
- Mark breaking changes with `!` before `:` and/or a `BREAKING CHANGE: <description>` footer.
- Keep unrelated changes in separate commits whenever practical.

## Active session queue handling

For Autopilot work, read the installed `wingman-sessions` skill; for Flight Deck tasks or supervised dispatch also read `flight-deck-workflow` and its dispatch reference before updates/briefs. Local entrypoints: `$CODEX_HOME/skills/wingman-sessions/SKILL.md` and `$CODEX_HOME/skills/flight-deck-workflow/SKILL.md`; use the harness’s installed equivalents when available.

Check your own queue before starting, at milestones/decisions, validation and handoff: `bun $AUTOPILOT_REPO/clis/wingman.ts session queue list`. Read complete items and referenced authoritative records. Immediately consume only exact revisions incorporated into context/plan with `session queue consume <id> --revision <read-revision> --reason <incorporation-reason>`. Consumption is not completion: retain unfinished obligations on the task/plan; leave unrelated/unincorporated/newer items pending. If consume is denied, use the skill’s verified alias-compatible acknowledge fallback and report the gap. Preserve conflict and uncertain-delivery safeguards; never clear blindly or consume merely to suppress turns.

Every worker brief includes manager session ID, Autopilot location/connection, exact supported communication command and task/report destination. Workers ask questions; managers retain worker IDs, check their own queue and worker progress, and answer the exact worker. Use authorized `bun <autopilot-checkout>/clis/sessions.ts send <target-session-id> "<worker session/task; decision; recommendation; blocking status>" --bot-crypto --json`; queue-add only when specifically authorized. Sending may queue while busy; no immediate interrupt guarantee. Continue independent work while awaiting answers and pause dependent decisions.

Own queue management never authorizes consuming another session’s queue. Callback inboxes remain separate: review evidence and follow up, then acknowledge/close only reviewed callbacks. No runtime injection, scope bypass or background polling is implied; recheck before handoff.

<!-- post-work-cleanup:v1 -->
## Build, simulator and test cleanup

Before declaring build/test work complete, remove the disposable outputs created by the task: temporary build trees, test results, simulator clones, emulator snapshots and scratch downloads. Shut down task-owned test devices and processes when finished. Preserve source, signing material, release deliverables, required evidence, installed user data and anything used by concurrent work. Check ownership and active processes before deleting shared caches or devices; use supported simulator/emulator tooling. Measure disk space before and after cleanup and report what was reclaimed, what remains and why. Cleanup is part of completion; workers must include it in their handoff. Retain large caches or test environments only with an explicit reason and a cleanup owner/time.
<!-- /post-work-cleanup:v1 -->

## Ambulando project skill

Before designing, implementing or reviewing changes to Ambulando, read the installed `building-on-ambulando` skill (`SKILL.md`) and its affected-client references. It owns the shared local-first responsiveness rules, system boundaries and evolving-design guidance. If unavailable locally, read the canonical source at https://github.com/OtherStuffAI/wm-skills/blob/main/building-on-ambulando/SKILL.md and its linked references; do not silently skip it. Repository-specific instructions still apply.


<!-- worktree-lifecycle:v1 -->
## Agent worktrees

- Create temporary Git worktrees under `~/.worktrees/<project>/<repo>-<task-id>/` with a unique task ID. For Ambulando use `~/.worktrees/ambulando/`. Keep `~/code/ambulando/` limited to the primary `android`, `native-ip` and `sol` repositories. Keep temporary clones and checkouts outside the project tree.
- At task completion, automatically remove the task's linked checkout with `git worktree remove` once its changes are merged into the intended integration branch. Check for staged, unstaged, untracked and ignored files first. Preserve deliverables, handoffs and local configuration. Never delete a branch as part of checkout cleanup.
- During housekeeping, inventory linked checkouts with `git worktree list --porcelain`. Remove abandoned worktrees older than seven days (168 hours from checkout creation, not commit age). Verify the creation time from the linked checkout's Git metadata. Exclude primary repositories, locked worktrees and live builds, processes or sessions. Flag uncertain age or ownership for review.
- Flag outstanding edits or unmerged commits for owner review. Before retiring an abandoned checkout, preserve its HEAD in a durable local recovery ref and verify a private recovery archive outside the project containing the index, local changes and any unique files. If recovery or inactivity cannot be verified, leave it in place. Report removals, retained paths, ages and recovery locations.
<!-- /worktree-lifecycle:v1 -->
