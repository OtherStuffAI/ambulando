# Ambulando Agents remote configuration (storage 7)

From any client, the workspace owner or an explicitly delegated Chief of Staff drafts an agent, chooses an enrolled
machine and model, and that machine builds and configures the agent locally. Purpose, personality, `AGENTS.md`,
memory, files, keys and credentials never leave the machine. This document is the shared wire contract for the Mac
host, Android, Mac, web and iPhone clients.

Two pieces only:

- **NStack**: the existing App Data workspace device record carries machine-signed `model_ids`
  (`execution/device` path `models`, returned by `execution/devices` `list`). See NStack `docs/contract/execution-v1.md`.
- **Ambulando App Data storage 7**: additive over exactly shipped storage 6. No new service, scheduler, installer,
  permissions framework or Autopilot role.

Source: `src/app-data/agents-channel.js` (declaration), `src/app-data/agents-contract.js` (reference rules),
`tests/fixtures/agents-channel/release-7.json` (canonical release, SHA-256
`387af586c9e9b8edbb3ff2208618cc7291920cefdec8f71a2f030c92713bff92`) and `tests/fixtures/agents-channel/vectors.json`
(shared vectors for native ports). Like the storage 6 builder, these are offline only and absent from `compile.js`.

## Storage 7 tables

Verbs: `ambulando.agent_read → channel.read`, `ambulando.agent_write → channel.write`. All tables are channel
containers. Storage 6 tables, policies and the legacy read profile are unchanged.

| Table | Profile | Purpose |
| --- | --- | --- |
| `agent_editions` | IH `{id, payload}` | Complete immutable settings snapshot `ambulando.agent-edition.v1` |
| `agent_delegations` | MR approval grant | Explicit Chief of Staff delegation (`grantee_id`) in this channel |
| `agent_decisions` | MR approval decision | Required by the approval grammar; not an activation path |
| `agent_status` | IH `{id, agent_id, payload}` | Requested versus applied, `ambulando.agent-status.v1` |
| `routine_trigger_consents` | IH, signed envelope | Signed consent that one execution assignment runs without a local enable |

### Edition payload

All keys are required and nothing else is accepted:

`schema, agent_id, revision_no, kind (create|edit|backup|promote), base_edition_id, home_workspace_id,
machine_binding_id, name, harness (pi|claude_code|codex|opencode|antigravity), model_id, instructors (npub[]),
internet (off|24h|7d|always), folders ([{path, mode: read_only|read_write}]), template ({ref:"ambulando-agent", version})`.

The App Data JSON-schema subset has no null, pattern or uniqueness. An empty string means "none" (`base_edition_id`
for revision 1; `applied_edition_id` and `agent_npub` in status). Consumers check identifier shapes and uniqueness.
There is no harness version, skills, purpose, personality, `AGENTS.md`, memory, file content, key or credential.
`backup` and `promote` are reserved for the portability phase; consumers ignore them until that is specified.

Each save is a full snapshot with `revision_no = base + 1` and `base_edition_id` naming the edition the author read.
The approval grammar limits editions to `id` and `payload`, so a sibling with the same base is a conflict rather than
a database error: the earliest `(created_at, id)` wins and later siblings are reported (`requestedEdition`).

### Explicit delegation

A channel reader holding `channel.grants.manage` (normally the owner) creates an `agent_delegations` row naming
another member. The engine forbids self-grants, enforces one live grant per grantee and channel, and makes it visible
to channel readers. A tombstone revokes it. This is the **only** Chief of Staff signal. Instructors, workspace roles,
channel write and other grants never qualify.

### Status

The target machine's owner session (Mac app unlocked as the workspace owner, existing app↔helper IPC) writes status.
Clients show only rows created by the workspace owner actor. The newest row per `agent_id` wins, displayed as
"Requested revision N · Applied revision M · state/reason". States: `awaiting_local_approval`, `provisioned`,
`applied`, `blocked`, `rejected`.

### Trigger consent

Columns: `routine_id, version_id, decision_id, binding_id, payload_sha256, consent, proof`, all immutable. `consent`
is `ambulando.routine-trigger-consent.v1`. `proof` is a Nostr event of kind 33358 by the row's NIP-98 author with
content equal to `consent` and exactly the tags `workspace, app, record (row id), channel (container), routine,
version, decision, binding, sha`. NStack verifies the signature and every binding on write (`consentEvent` builds the
template). This is distinct from edition review (`routine_decisions`). It never bypasses execution checks.

## Machine rules (owner host)

App Data cannot express "owner or delegate", so the Mac host enforces it at apply time with live reads:

1. **Authorised edition**: created by the workspace owner, or by the grantee of a live `agent_delegations` row in
   that channel. Otherwise it is ignored and shown as unauthorised. An authorised signed save is the approval for an
   edit, subject to the checks below.
2. **Create** (`kind:create`, revision 1, this machine's binding): local owner approval on the machine, existing
   local creation from the template (`AGENTS.md` seeded once), local identity generation, then the existing owner
   enrolment (membership, subscription, trusted authors) in the home workspace. Keyed by `agent_id`, so retries
   resume the same agent and never make a second one.
3. **Edit**: requested is the head of the authorised base chain. The binding and home workspace must equal revision 1
   (permanent machine). The harness runner must be installed, `model_id` must be in the machine's current `model_ids`,
   and folder paths must be valid. Settings are applied through the existing provider/model, folder, internet and
   trusted-author operations. On any failure the working revision is kept and status is `blocked` with a reason
   (`harness_unavailable`, `model_unavailable`, `owner_approval_required`, …). Nothing is installed, and local files
   are never overwritten.
4. **No expansion from delegated rights** (`expandsAccess`): compared with the applied settings, a delegate's edition
   may keep or narrow `internet` (`off < 24h < 7d < always`) and `folders` (remove a path or `read_write →
   read_only`). A new path, `read_only → read_write` or a more permissive internet mode is blocked with
   `owner_approval_required`. Owner expansions still pass every existing host check.
5. **Trigger consent** (`consentEnables`): an execution assignment that passed the existing checks starts without a
   local enable only when a consent row's author is the owner or a live delegate in that channel, and its routine,
   version, decision, binding and SHA equal the assignment pins and the host's recomputed edition digest.
6. **Model IDs**: the host reports through `models` only identifiers it can use now with its configured credentials
   and installed runners, and reports again when that set changes. Selectors offer only these.

## Multiple workspaces and portability (spec rows 16–19)

No further schema is needed; these use `agent_editions` kinds in the relevant workspace's channel.

- **Back up / refresh** (row 17): in another workspace where the agent is a member, an authorised author (that
  workspace's owner or a live delegate there) saves `kind:backup` with `home_workspace_id` = the current home, the
  applied portable settings and the same `agent_id` and `machine_binding_id`. A refresh is a new backup whose
  `base_edition_id` names the previous backup. Machines never apply backups. Clients show them as passive and
  possibly stale (`created_at`).
- **Make home** (row 18): the owner of the target workspace (never a delegate) saves `kind:promote` there with
  `home_workspace_id` = that workspace and `base_edition_id` = the confirmed backup it starts from, or `""` to take
  the machine's current applied settings (preferred). The machine shows the owner a local preview of the applied
  portable settings, with no local files or secrets, and switches only after local owner approval. It then records the
  new home locally, writes status there, and ignores later editions from the old home (they show as unauthorised).
  The promoted revision is `revision_no` 1 of a new chain in the new home.
- **Copy agent** (row 19): the client pre-fills a new `kind:create` with selected portable settings, a fresh
  `agent_id` and the chosen machine. Normal creation gives it a fresh identity, independent memory and permissions,
  and a locally set purpose. The original is untouched.
- **Memberships** (row 16): joining another workspace changes nothing at home. Each workspace keeps its own grants.

## Activation order

Every current Mac host pins the storage 6 digest. Installing storage 7 before hosts accept it stops their Routines
(failing closed). Proceed in order, with separate approval for each step:

1. NStack: `models` path, list projection and the storage 7 release pin (accepted alongside 6).
2. Mac host release accepting storage 6 or 7, reporting `model_ids` and implementing the rules above, on every
   machine enrolled in the workspace.
3. The owner installs storage 7 over 6 (preview, then install with the exact digest).

Storage 7 cannot be uninstalled. Disable it by stopping clients writing. Standard (non-E1, non-sync-encrypted) typed
channel workspaces only; others fail closed.

## Known limits

- `execution/devices list` admits human members only, so a delegated agent cannot browse machines or model IDs.
  Creation from a delegate needs the binding ID from an existing definition.
- Direct execution `assign` refuses non-human signers. A delegate's trigger needs the owner host to perform the
  existing assignment with the consent-pinned `decision_id` under the owner's authority, pending approval.

## Reproduce

```sh
bun scripts/generate-agents-release.mjs --check
bun run test tests/agents-channel.test.js tests/routines-channel.test.js
NSTACK_TOWER_REPO=/path/to/tower bun --no-env-file scripts/test-agents-channel.mjs   # PostgreSQL 16 on PATH
```

The engine script installs storages 1–7 on a disposable password-protected loopback cluster through the real App Data
service. It checks the storage 6 profile and rows are unchanged and exercises editions, delegation, status and signed
consents, including forged, mismatched and unauthorised writes. It removes the cluster afterwards.
