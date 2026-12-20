# Ambulando Agents remote configuration (storage 7)

From any client, the workspace owner or a Chief of Staff the owner explicitly delegated drafts an agent, chooses an
eligible machine and model, and that machine builds and configures the agent locally. Purpose, personality,
`AGENTS.md`, memory, files, keys and credentials never leave the machine. This document is the shared wire contract
for the Mac host, Android, Mac, web and iPhone clients.

Two pieces only:

- **NStack**: the existing App Data workspace device record carries machine-signed `model_ids`
  (`execution/device` path `models`, returned by `execution/devices` `list`). See NStack `docs/contract/execution-v1.md`.
- **Ambulando App Data storage 7**: additive over exactly shipped storage 6. No new service, scheduler, installer,
  permissions framework, verb or Autopilot role.

Source: `src/app-data/agents-channel.js` (declaration), `src/app-data/agents-contract.js` (reference rules),
`tests/fixtures/agents-channel/release-7.json` (canonical release, SHA-256
`30bd03121ca0f9884c1e34057ee5f2d8f43568cc41e27df25eb3ba054b30cc06`) and `tests/fixtures/agents-channel/vectors.json`
(shared vectors for native ports). Like the storage 6 builder, these are offline only and absent from `compile.js`.

## Storage 7 tables

Storage 6 tables, verbs, policies and the legacy read profile are unchanged. Every new table uses the existing
App Data `owner_or_grant` policy (personal delegated records) with the app-owned grants table `agent_grants`. A row is
visible only to the actor named in `owner_id` and to actors holding a live grant **from that owner**. Channel readers,
instructors, workspace roles and generic grants see nothing new.

| Table | Profile | Who writes | Purpose |
| --- | --- | --- | --- |
| `agent_grants` | MR `owner_only` `{grantee_id, can_read, can_write}` | Its grantor only | Explicit delegation; visible only to the grantor |
| `agent_machines` | MR `{owner_id, binding_id, payload}` | Owner only | Owner's offer of one enrolled machine, `ambulando.agent-machine.v1` |
| `agent_editions` | IH `{owner_id, agent_id, revision_no, payload}` | Owner or write grantee | Complete settings snapshot, `ambulando.agent-edition.v1` |
| `agent_status` | IH `{owner_id, agent_id, payload}` | Owner only | Requested versus applied, `ambulando.agent-status.v1` |
| `routine_trigger_consents` | IH, signed envelope | Owner or write grantee | Signed consent replacing one local enable |

`agent_machines` and `agent_status` declare no `write_column`, so a grant can never let anyone else write them.
`agent_editions` and `routine_trigger_consents` accept writes from grantees whose grant has `can_write`.

**Workspace scope.** Any member may keep rows under their *own* `owner_id`, so clients and the machine only ever use
rows whose `owner_id` is the workspace owner actor (`inOwnerScope`). Rows owned by anyone else are never shown or
applied, whoever can read them.

### Explicit delegation (D1, D2)

The workspace owner creates an `agent_grants` row naming another member with `can_read` and `can_write`. The engine
refuses self-grants, lets only the grantor see or tombstone it, and resets synced delegated rows when it changes.
`ownerDelegates` accepts only live grants created by the workspace owner with both flags. That is the **only** Chief
of Staff signal. Instructors never gain settings rights, and nobody else can delegate or re-delegate.

A delegate drafts only for machines the owner offers. The owner session on each machine keeps one `agent_machines`
row per binding (`offered`, a label, and a copy of the machine's latest signed `model_ids`). The generic machine
directory (`execution/devices list`) is not widened.

### Edition payload

All keys are required and nothing else is accepted:

`schema, agent_id, revision_no, kind (create|adopt|edit|backup|promote), base_edition_id, home_workspace_id,
machine_binding_id, name, harness (pi|claude_code|codex|opencode|antigravity), model_id, instructors (npub[]),
internet (off|24h|7d|always), folders ([{path, mode: read_only|read_write}]), template ({ref:"ambulando-agent", version})`.

`agent_id` and `revision_no` must equal the columns. The App Data JSON-schema subset has no null, pattern or
uniqueness. An empty string means "none" (`base_edition_id` for revision 1; `applied_edition_id` and `agent_npub` in
status) or, for `model_id`, the harness CLI default. Consumers check identifier shapes and uniqueness. There is no
harness version, skills, purpose, personality, `AGENTS.md`, memory, file content, key or credential.

**Revisions.** `(owner_id, agent_id, revision_no)` is unique, so revisions are linear and no other member can occupy
the owner's next revision. Each save is a full snapshot with `revision_no` = latest + 1 and `base_edition_id` =
the latest edition's id. A concurrent save fails with `422 constraint_violation`; the client re-reads, reconciles and
retries. `requestedEdition` walks revisions from 1 while they are contiguous and correctly based. The latest `create`,
`adopt` or `promote` is the root. Only `edit`s may follow it, and they keep its binding and home.

### Model identifiers

The machine reports harness-qualified identifiers in `model_ids`: `<harness>/<model id>` for each model it can pass
to an installed, signed-in runner now, or `<harness>` alone when that harness CLI only supports its own default. The
identifiers come from the runner or its configuration, never from a hardcoded catalogue. Selectors offer only these
identifiers (`modelChoices`). An explicit `model_id` is usable only if `<harness>/<model_id>` is reported. An empty
`model_id` is usable only if `<harness>` is reported. Otherwise the machine blocks with `model_unavailable` and never
falls back to another model or the default (`modelUsable`).

### Status (D3)

The owner session on the target Mac mini (Mac app unlocked as the workspace owner, existing app↔helper IPC) writes
status. Clients show the newest owner-written row per `agent_id` (`currentStatus`) as
"Requested revision N · Applied revision M · state/reason". States: `awaiting_local_approval`, `provisioned`,
`applied`, `blocked`, `rejected`.

### Trigger consent (Phase 3)

Columns: `owner_id, channel_id, routine_id, version_id, decision_id, binding_id, payload_sha256, consent, proof`, all
immutable. `consent` is `ambulando.routine-trigger-consent.v1`. `proof` is a Nostr event of kind 33358 by the row's
NIP-98 author. Its content equals `consent`, and its tags are exactly `workspace, app, record (row id), owner,
channel, routine, version, decision, binding, sha`. NStack verifies the signature and every binding on write
(`consentEvent` builds the template). Consents are private to the owner and grantees, so channel readers learn
nothing new.

A consent replaces only the local enable of an execution assignment. It is not edition review. The routine edition
still needs its existing review decision (`routine_decisions`), and the assignment still passes every existing
execution check. Recording a consent creates no decision and grants no way to record one.

## Machine rules (owner session on the Mac mini)

The engine already limits who can write each table. The owner session rechecks authority live at apply time
(`ownerDelegates`, `authorAuthority`, `admission`) and keeps every existing host check:

1. **Requested edition**: the head of the owner-scoped chain. Unauthorised (for example a revoked delegate's)
   editions are not applied and show as `blocked` / `unauthorised`. An authorised signed save is the approval for an
   edit, subject to the checks below.
2. **Create** (`kind:create`, revision 1, this machine's binding): by the owner, or by a delegate only on a binding the
   owner offers (`binding_not_offered`). Always a local owner approval on the machine showing name, harness, model,
   instructors, internet and folders. Then the existing local creation from the template (`AGENTS.md` seeded once),
   local identity generation and the existing owner enrolment (membership, subscription, trusted authors) in the home
   workspace. The host persists `agent_id → local agent` before key generation, so retries resume the same agent.
3. **Edit**: binding and home must equal the root's. The harness runner must be installed, the model must be usable
   (see above), and folder paths must pass existing validation. Settings are applied through the existing
   provider/model, folder, internet and trusted-author operations. On any failure the working revision is kept and
   status is `blocked` with a reason (`harness_unavailable`, `model_unavailable`, `owner_approval_required`, …).
   Nothing is installed, and local files are never touched.
4. **No widening from delegated rights** (`expandsAccess`): compared with the applied settings, a delegate's edition
   may keep or narrow `internet` (`off < 24h < 7d < always`), `folders` (remove a path or `read_write → read_only`)
   and `instructors` (remove). A new folder, `read_only → read_write`, more internet or a new instructor is blocked
   with `owner_approval_required` until the owner saves it. Owner expansions still pass every existing host check.
5. **Trigger consent** (`consentEnables`): an assignment of a reviewed edition that passed the existing checks starts
   without a local enable only when a consent row in the owner's scope, authored by the owner or a live delegate,
   pins the same channel, routine, version, decision, binding and recomputed edition digest. Otherwise the existing
   local enable remains. Direct `assign` refuses non-human signers, so for a delegate the owner session performs the
   existing `assign` with the consent-pinned `decision_id` under the owner's own authority and checks.
6. **Model IDs**: the host reports through `models` only identifiers it can use now, again whenever that set changes
   and at start, and refreshes its `agent_machines` offer to match.

## Migration of existing agents

An agent that already runs on a machine joins remote configuration without a new identity, duplicate or file sync.
The owner session on that machine writes `kind:adopt`, revision 1, `base_edition_id ""`. The edition holds the
agent's current portable settings only: name, harness, model, trusted authors as instructors, internet, folders and
the recorded template version (`legacy` if none). The host first persists `agent_id → existing local agent`, so a
retry reuses the same `agent_id`, and the unique revision prevents a second revision 1. It writes status `applied`
with the existing `agent_npub`. It generates no key, runs no enrolment, seeds no `AGENTS.md` and copies no files.
Only the owner may adopt (`owner_required`), and only for an agent the machine already hosts (`unknown_local_agent`).
Later edits follow the normal rules.

## Multiple workspaces and portability (Phase 4, spec rows 16–19)

No further schema is needed. Each workspace has its own owner scope, grants and revision sequence per agent.

- **Memberships** (row 16): joining another workspace changes nothing at home. Each workspace keeps its own grants.
- **Back up / refresh** (row 17): in another workspace where the agent is a member, that workspace's owner or their
  delegate saves `kind:backup` under that owner, with `home_workspace_id` = the current home and the applied portable
  settings. A refresh is the next revision, based on the previous backup. Machines never apply backups. Clients show
  them as passive and possibly stale (`created_at`).
- **Make home** (row 18): only the owner of the target workspace saves `kind:promote` there, as the next revision,
  with `machine_binding_id` = the machine's binding **in that workspace** and `base_edition_id` = the latest backup or
  `""` to take the machine's applied settings (preferred). The machine acts only if its local owner is that
  workspace's owner. It shows a local preview of the applied portable settings (no files or secrets) and switches only
  after local owner approval. It then records the new home locally, writes status there, and ignores later editions
  from the old home. The promote becomes the new root.
- **Copy agent** (row 19): the client pre-fills a new `kind:create` with selected portable settings, a fresh
  `agent_id` and an eligible machine. Normal creation gives it a fresh identity, independent memory and permissions,
  and a locally set purpose. The original is untouched.

## Activation order

Every current Mac host pins the storage 6 digest. Installing storage 7 before hosts accept it stops their Routines
(failing closed). Proceed in order, with separate approval for each step:

1. NStack: `models` path, list projection and the storage 7 release pin (accepted alongside 6).
2. Mac host release accepting storage 6 or 7, reporting `model_ids` and implementing the rules above, on every
   machine enrolled in the workspace.
3. The owner installs storage 7 over 6 (preview, then install with the exact digest).

Storage 7 cannot be uninstalled. Disable it by stopping clients writing. Standard (non-E1, non-sync-encrypted) typed
channel workspaces only; others fail closed.

## Reproduce

```sh
bun scripts/generate-agents-release.mjs --check
bun run test tests/agents-channel.test.js tests/routines-channel.test.js
NSTACK_TOWER_REPO=/path/to/tower bun --no-env-file scripts/test-agents-channel.mjs   # PostgreSQL 16 on PATH
```

The engine script installs storages 1–7 on a disposable password-protected loopback cluster through the real App Data
service. It checks that the storage 6 profile and rows are unchanged. It then exercises:

- owner-only grants and private visibility;
- owner-only machine offers and status (grantee and foreign-owner spoofing refused);
- unique revisions that another member cannot occupy;
- widening blocked for delegates;
- adoption;
- signed consents (forged, mismatched and ungranted writes refused) that create no review decision;
- revocation.

It removes the cluster afterwards.
