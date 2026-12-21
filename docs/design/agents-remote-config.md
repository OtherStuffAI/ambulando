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
`2ab2003e2a4ec6eca74598be63bf9f889925e124aa3c52f420fb3e6860a163f9`) and `tests/fixtures/agents-channel/vectors.json`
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
| `agent_editions` | IH `{owner_id, agent_id, payload}`, no unique | Owner or write grantee | Complete settings snapshot, `ambulando.agent-edition.v1` |
| `agent_status` | IH `{owner_id, agent_id, payload}` | Owner only | Requested versus applied, `ambulando.agent-status.v1` |
| `routine_trigger_consents` | IH, signed envelope | Owner or write grantee | Signed consent replacing one local enable |

`agent_machines` and `agent_status` declare no `write_column`, so a grant can never let anyone else write them.
`agent_editions` and `routine_trigger_consents` accept writes from grantees whose grant has `can_write`.

**Workspace scope.** Any member may keep rows under their *own* `owner_id`, so clients and the machine only ever use
rows whose `owner_id` is the workspace owner actor (`inOwnerScope`). Rows owned by anyone else are never shown or
applied, whoever can read them.

**Private scope, same on every client.** The scope is the existing private access of the workspace owner's records
plus explicit owner grants. No channel, DM or container rule applies: a DM-only rule would block the owner's first
create and the grant bootstrap, and channel scope would expose settings to channel readers. Trigger consents bind
their routine's `channel_id` by column only; that discloses nothing to readers of the channel.

**Bootstrap.** The owner starts alone. With no `agent_grants` row, no delegate and no offer, the owner session
creates an agent on any enrolled binding it can see in `execution/devices list` (`admission` needs no offer for the
owner), adopts agents the machine already hosts, writes status, and may then add the first grant. The engine test
proves this before any grant exists. The Chief of Staff (a delegate) never needs a new binding or directory access:
it drafts only on an already enrolled binding that the owner offers in `agent_machines`.

### Explicit delegation (D1, D2)

The workspace owner creates an `agent_grants` row naming another member with `can_read` and `can_write`. The engine
refuses self-grants, lets only the grantor see or tombstone it, and resets synced delegated rows when it changes.
`ownerDelegates` accepts only live grants created by the workspace owner with both flags, to a current workspace member; the member set is required (no member set, no delegates). That is the **only** Chief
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

**Consumer checks** (`settingsProblem`; an edition failing them is dropped, as by a client that cannot parse it):
`name` 1–80 characters, trimmed, without control characters; `model_id` empty or
`[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}`; `instructors` distinct lowercase npubs with a valid bech32 checksum; `folders`
absolute paths of 1–1024 UTF-8 bytes without NUL, `.` or `..` components, distinct after canonicalisation
(`canonicalFolderPath`: repeated and trailing slashes collapse, so `//a/b/` is `/a/b`). Paths are case-sensitive.

**Revisions (nothing can be reserved).** No storage 7 table declares a unique constraint, so no write can reserve
an agent or revision. Each save is a full snapshot whose `base_edition_id` names the edition the author read and whose
`revision_no` is that base's revision + 1 (1 without a base). Rows with any other number, including
`2147483647`, are ignored and block nothing. `requestedEdition` derives the chain from authoritative data only:
bases, server-recorded authors (`created_by_actor_id`) and server times (`created_at`).

- **Walk.** It starts without a base. At each step it takes the best eligible child of the current head:
  1. the applied path (from the owner-written status or the machine's own record);
  2. a root over a backup;
  3. the owner over a delegate;
  4. the earliest server time, then id.
- **Eligibility.** A child is eligible when it is on the applied path or its author is authorised now; `adopt` and
  `promote` require the owner.
- **Roots.** The latest `create`, `adopt` or `promote` on the path is the root. Only `edit`s follow it, keeping its
  binding and home.
- **Concurrent saves** become siblings. The owner's save wins; the other is shown as superseded, and its author can
  re-base it. No save is ever refused for a number another writer already used.
- **Outcome.** `requestedEdition` returns the `path` (ids from the first root or backup to the head), the requested
  `edition` (the head once a root exists), the `baseline`, and three disjoint lists:
  - `rejected`: children that follow the chain but whose author is not authorised now;
  - `conflicts`: `{id, base_edition_id, winner_id}` for authorised children that lost to a sibling (stale siblings).
    Clients surface them as superseded and never apply or silently retry them;
  - `ignored`: every other row in the owner's scope (wrong number, unknown or losing base, wrong kind or binding).
  Rows outside the owner's scope and rows failing `settingsProblem` are dropped before selection.
- **Next save.** `nextEdition(result)` gives the base and revision of the next edition: the head of the valid chain
  and its revision + 1, or no base and 1. Rejected, conflicting, ignored, invalid and foreign rows never count, so a
  row at `2147483647` changes nothing. An edition whose base is not the head it extends is stale: a surfaced conflict,
  or ignored.
- **Shared vectors.** `tests/fixtures/agents-channel/vectors.json` `selection` (chain, outcome lists and next save),
  `status_selection` (forged status), `access_rules` (folders and instructors), `delegates` (current-member grants only) and `consent_dedup` (exact assignment). Every client consumes them.

**Revocation.** Revoking a grant never rolls back: applied revisions stay on the path whoever wrote them. Delegate
editions that were not yet applied are `rejected` (not authorised now). The owner continues from the applied
revision.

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
immutable (schema frozen). `consent` is `ambulando.routine-trigger-consent.v1`. `proof` is a Nostr event of
kind 33358 signed by the requester, who is the row's NIP-98 author. Its content equals `consent`, and its tags are
exactly `workspace, app, record (row id), owner, channel, routine, version, decision, binding, sha`. NStack
verifies the signature and every binding on write (`consentEvent` builds the template). The row keeps the
requester's own identity (`created_by_actor_id`) and signature. Nobody signs on anyone else's behalf. Consents are
private to the owner and grantees, so channel readers learn nothing new.

A consent replaces only the local enable of **one existing** execution assignment. The pinned digest fixes the reviewed
edition, so the triggers it enables are exactly that edition's approved triggers.

- **It is never an approval, an assignment or a proxy.** The routine edition is approved through the existing v6
  path: direct `assign` by a human holding the existing `channel.grants.manage` right on that channel. Agents are
  refused, and stored review decisions refuse the edition's author. The assignment's `decision_id` must already be
  the current one in the execution ledger.
- **Only the assigned host acts.** The enrolled executor, under that existing assignment and its checks, runs only the
  pinned edition, binding (target) and that edition's approved triggers. A consent cannot create, extend or revive
  an assignment, and cannot move it to another edition, machine or trigger set.
- **The owner never signs for a delegate.** The owner session does not assign or sign on a delegate's behalf. Without
  a current assignment, a delegate's consent does nothing until an authorised human assigns through the existing
  flow.
- **No self-approval.** A delegate's consent never activates an edition the delegate wrote
  (`edition_author_actor_id`). The assigner is not exposed to hosts, so this rule plus human-only assignment means no
  actor can approve and then activate their own edition through consent. Recording a consent creates no review
  decision and grants no way to record one. Agent editions keep the approved model: an authorised save applies only
  within the rules below. Creation, adopt and promote always need the owner.

## Machine rules (owner session on the Mac mini)

The engine already limits who can write each table. The owner session rechecks authority live at apply time
(`ownerDelegates`, `authorAuthority`, `admission`) and keeps every existing host check:

1. **Requested edition**: the head of the owner-scoped chain (`requestedEdition`, anchored on the applied edition).
   Editions whose author is not authorised now are never applied. They show as rejected, and the working revision
   is kept. An authorised signed save is the approval for an edit, subject to the checks below.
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
4. **No widening from delegated rights** (`expandsAccess`): compared with the `baseline` (the last edition on the
   path that was applied or written by the owner), a delegate's edition
   may keep or narrow `internet` (`off < 24h < 7d < always`), `folders` (remove a path or `read_write → read_only`)
   and `instructors` (remove or reorder). Folders compare by canonical path exactly: there is no prefix coverage, so a
   sub-folder or parent of an applied folder is a new folder. Instructors compare by exact lowercase npub, so
   replacing one is a new instructor. A new folder, `read_only → read_write`, more internet or a new instructor is blocked
   with `owner_approval_required` until the owner saves it. Owner expansions still pass every existing host check.
   An owner editor basing a save on a delegate's pending widening must show that widening against the baseline before
   saving, because the owner's save authorises it.
5. **Trigger consent** (`consentEnables`): the host, as the assigned executor, enables one trigger of an assignment
   without a local enable only when all of these hold:
   - the assignment is the current one in the ledger (made through existing human assign rights) and passed the
     existing checks;
   - a consent row in the owner's scope, authored by the owner or a live explicit delegate who is still a workspace
     member (`ownerDelegates` with current members), pins the same channel, routine, version, decision, binding and
     recomputed edition digest;
   - for a delegate, the delegate did not write that edition.

   Otherwise the existing local enable remains. The host never assigns, re-signs or relays anything for a delegate.
   Equal consents (same author and pins) are deduplicated (`dedupeConsents`). The host acts once per assignment, and
   clients look for an equal consent before writing another.
6. **Model IDs**: the host reports through `models` only identifiers it can use now, at start and whenever that set
   changes. NStack appends nothing for an unchanged list. The host updates its `agent_machines` offer only when the
   list, label or `offered` actually changes (compare before writing). There is no other model write.

## Migration of existing agents

An agent that already runs on a machine joins remote configuration without a new identity, duplicate or file sync.
The owner session on that machine writes `kind:adopt`, revision 1, `base_edition_id ""`. The edition holds the
agent's current portable settings only: name, harness, model, trusted authors as instructors, internet, folders and
the recorded template version (`legacy` if none). The host first persists `agent_id → existing local agent`, so a
retry reuses the same `agent_id` and first looks for its own earlier adopt. A duplicate adopt would only be an
ignored sibling, because the earliest owner root wins. It writes status `applied`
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
3. The owner stages and approves storage 7 over 6 in the typed workspace with the existing `RoutinesSchema.swift`
   pattern, never core installation. The app verifies the installed version 6 and digest through capabilities,
   stages with `PUT /manifest` (`expected_manifest_version` 6), then approves with `POST /manifest/approve` and the
   exact digest. Staging permanently reserves version 7 for that release: the same release is idempotent, and any
   other candidate is refused (`409`). So stage only after the release is final and step 2 is complete, and never
   stage on a live workspace for testing. Approval requires only the owner's authority, the exact digest and the
   schema checks above. It does not require every machine to have reported `model_ids` or be online and current:
   failed, offline or outdated devices never block it. Machine eligibility is checked where a machine is targeted:
   an operation addressed to a machine needs that machine live, enrolled and running a host that accepts the
   approved storage version. Legacy channel-ledger bindings (not in the device directory) are not targetable until
   re-enrolled.
4. Machines sign device envelopes with the currently approved digest only: storage 6 until approval, storage 7
   after. A host keeps both pinned digests and switches on the approved version it reads, so it never signs a staged
   but unapproved release.

Storage 7 cannot be uninstalled. Disable it by stopping clients writing. Standard (non-E1, non-sync-encrypted) typed
channel workspaces only; others fail closed.

## Reproduce

```sh
bun scripts/generate-agents-release.mjs --check
bun run test tests/agents-channel.test.js tests/routines-channel.test.js tests/routines-manifest.test.js
NSTACK_TOWER_REPO=/path/to/tower bun --no-env-file scripts/test-agents-channel.mjs   # PostgreSQL 16 on PATH
```

The engine script stages and approves storages 1–7 on a disposable password-protected loopback cluster through the real
App Data service. It enrols a machine under storage 6 and shows that it signs only the approved digest before staging,
after staging and after approval of storage 7, and that staging reserves version 7. It checks that the storage 6 profile and rows are unchanged. It then exercises:

- owner-only grants and private visibility;
- owner-only machine offers and status (grantee and foreign-owner spoofing refused);
- revisions that nobody can reserve (squatting, maximum integer, wrong numbers, foreign rows);
- no rollback on revocation, with unapplied delegate edits rejected;
- sibling conflicts surfaced and the next save based on the valid chain head;
- a revoked machine refused for model reports, its models hidden, never blocking activation;
- widening blocked for delegates;
- adoption;
- signed consents (forged, mismatched and ungranted writes refused) that create no review decision;
- no self-approval: a delegate with a v6 review assignment cannot decide its own routine edition;
- revocation.

It removes the cluster afterwards.
