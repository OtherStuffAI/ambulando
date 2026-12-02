# E1 Encrypted Workspace Web Pilot (ENC-05)

This document covers the isolated pilot slice of NStack `workspace-encryption-e1`
for messages, tasks and documents. Encryption is off by default: only builds
with `VITE_E1_PILOT=1` seal and open E1 content. Every build, including
production, resolves each workspace's encryption state before it writes, and
never sends plaintext to a workspace whose state is encrypted or unknown.

## Module map (`src/e1/`)

| Module | Role |
|---|---|
| `vendor/workspace-e1.ts` | Byte copy of the shared NStack SDK. Pinned by `vendor/PROVENANCE.json`, which `scripts/sync-e1-sdk.mjs --check` verifies. All cryptography lives here. |
| `sdk.js` | The only import seam for SDK functions. |
| `signer.js` | Signs E1 events through the session signer (NIP-07 or local), then re-verifies them with the SDK's uncached verifier. |
| `content.js` | `sealE1Content`, `signE1WriteManifest`, `signE1Instruction`, `openE1Record` and `instructionStateFromReceipt`. Binds the route context, author, digest and revision. |
| `payloads.js` | Strict private payload codecs and the clear-field allowlist. See `docs/contract/e1-private-payloads-v1.md`. |
| `key-store.js` | Device custody in a separate IndexedDB database. Epoch keys are AES-GCM wrapped under a non-extractable device key. The custody lock persists across tabs and workers. The store rechecks `commit(K)`, refuses equivocation and backwards epochs, and holds the sticky per-identity expectation records. |
| `workspace-mode.js` | Three-state workspace resolution (`encrypted`, `standard`, `unknown`) and the synchronous expectation cache the mappers use. |
| `gate.js` / `runtime.js` | The build flag and `resolveE1WriteMode`. Expected encryption is tracked separately from readiness. |
| `request-gate.js` | The central request-layer gate wired into `src/api.js`. |
| `pg-writes.js` | Encrypted bodies for the existing record routes, frozen message outbox commands, deferred instructions and the explicit resend. |
| `row-fields.js` | Every Tower mapper marks E1 rows fail-closed and quarantines unsigned rows in expected-encrypted workspaces. |
| `materialize.js` / `worker-pass.js` | The verify/decrypt pass, the quarantine sweep and observation persistence. |
| `purge.js` | Local plaintext custody: lock, sign-out and identity-change purges. |
| `transport.js` | Typed governance seam for `/encryption`. Every call refuses until the backend contract exists. |

## Workspace encryption state (H1)

`resolveWorkspaceE1State({ workspaceId, sessionNpub, workspace })` returns one of:

- **encrypted.** A sticky local expectation for (identity, workspace). It is
  created by the creator's explicit pin, the joiner's invite anchor, an observed
  E1 row, or a server-advertised encrypted mode. It applies in flag-off builds
  too, and nothing but an explicit local leave-and-wipe removes it. Server
  omission, replay, rollback and later "standard" statements are ignored.
- **standard.** Only an explicit positive statement makes a workspace standard:
  - an E1-capable Tower states `e1.mode = "standard"` (capability
    `workspace_e1_v1`); or
  - the Tower workspace summary or descriptor capability list is present
    (it includes `pg_workspace_sync`) and does not include the E1 capability.
    This is the legacy-standard compatibility case for existing workspaces,
    which have no policy event. No standard-genesis migration is required.
- **unknown.** Anything else, which refuses every write before any request:
  - no signed-in identity;
  - no capability list, or an empty one;
  - the E1 capability without a mode;
  - an unreadable local state.

Plaintext requires `standard`. Server statements are advisory: "encrypted" is
acted on at once and made sticky, while "standard" only applies when this
identity holds no E1 state for the workspace.

**First-contact limit.** A malicious host can still describe an encrypted
workspace as standard to a device that holds no E1 state for it. Only a trusted
bootstrap closes that gap: the creator's pin, the invite anchor, or a future
device-link or recovery import. The client never infers standard from silence,
an error or a timeout. Server-side `plaintext_write_rejected` is a backstop, not
a substitute: by the time a record route rejects a write, the body may already
be in storage.

## Central request gate (H2)

`src/api.js` wraps its module `fetch` and its NIP-98 signing helper with
`assertE1RequestAllowed`. That covers every Tower PG route, the legacy storage
routes, presigned uploads and the core-client bridge, so a request is checked
before it is signed and again before any byte leaves the browser.

The gate resolves the target workspace from the PG path or, for paths without
a workspace id, from the selected workspace. The app shell and canvas page wire
it with `wireE1RequestGateToStore`. For a workspace that is encrypted or
unknown:

- **Reads** are allowed, except server search: its query is user text.
- **Reviewed structural operations** are allowed. Bodies and path segments are
  validated against typed schemas (UUIDs, enums, counters, booleans and
  server-issued lease tokens), so a single-word string is never accepted as an
  id. A structural body must be absent or a plain JSON object; text, bytes,
  FormData, URLSearchParams and blobs are refused before signing. The operations are:
  - edit-lease acquire, renew and release;
  - view-state writes.

  NStack blocks the clear task state route in encrypted workspaces, so it is not
  structural here; task state travels in the E1 `PATCH`.
- **Qualified E1 content routes** are accepted only in an encrypted workspace,
  and only by inspecting the content:
  - message, task and document create/update;
  - the explicit instruction resend (`POST …/encryption/instructions`): only a
    same-author I, bound to the workspace and linked to a parent instruction;
  - the clear-field allowlist with typed values, including NStack's
    `expected_policy_generation` and `expected_membership_revision` fences;
  - `m_event` verified by the SDK and bound to the route workspace, family,
    channel or record, and the signed-in author;
  - an inline container parsed and checked against M's header and digest;
  - any I verified against M.
- **Document containers** must take a fixed sequence:
  1. a neutral workspace storage prepare: `nstack-e1.bin`,
     `application/octet-stream`, no metadata;
  2. an upload of `NSTKE1B!` doc-body bytes whose header names the same
     workspace, bound to that registered object;
  3. a completion with the uploaded digest;
  4. a record write whose M matches the upload.
- **Everything else** refuses with the draft kept. That includes invocations,
  workrooms, context tree writes, files, audio, comments, reactions, napplets,
  canvases, legacy storage prepares and direct uploads. There is no
  caller-supplied trust flag and no wildcard.

Requests made before a workspace is selected, and requests from workers that
have no configured gate, are gated only when their path names a workspace.
The legacy Superbased record sync worker is outside this gate; E1 workspaces
are Tower PG only.

## Write path

1. `resolveE1WriteMode(context)` returns plaintext only for an explicit standard
   resolution. It refuses with the draft kept when the state is unknown, when
   the workspace is expected to be encrypted but the build flag is off, when
   custody is locked, or when no active key is held.
2. Messages:
   - The pending row is the durable outbox. `(B, M)` is frozen before the first
     attempt. Retries resend identical bytes under the same `operation_uuid`,
     and the command is refused if the local body changes after freezing.
   - An agent instruction (I) is signed once, at the first transmission, after
     the consent and account checks. It is persisted with the command, so every
     retry resends the same I (deferred local I signing, contract §4.4).
   - The split receipt (`e1_receipts.instruction`, or a row echo of the same
     shape) sets `e1_instruction`:
     - `admitted`;
     - `stale` (terminal `instruction_stale`);
     - `unconfirmed` (not echoed).

     Only `stale` offers "Ask again". That is an explicit same-author resend
     through `POST …/encryption/instructions`, with `parent_instruction_uuid`
     set to the prior instruction and
     `I[17]` equal to the current policy generation. Unconfirmed and admitted
     (possibly completed) instructions are never resent.
   - On `stale_epoch`, `record_id_conflict` or `authority_changed`, the client
     first asks NStack's author-scoped receipt store
     (`GET …/encryption/receipts/:operationUuid`) about every attempt of this
     command:
     - if a receipt matches one of our manifests for this record, the stored
       message is adopted;
     - if there is no receipt and the error was `stale_epoch`, the command is
       dropped and the draft is re-encrypted on retry under the same record and
       thread ids;
     - in any other case the command is kept, or recovery is required.

     NStack itself checks receipts before the epoch check (ENC-03), so an exact
     retry after a lost acknowledgement normally replays the stored receipt.
   - Synced rows do not echo the instruction receipt. After a resync, the decrypt
     pass marks the author's own agent-addressing revisions for a lookup. On the
     main thread after each materialized bundle (encrypted workspaces only),
     `reconcileE1InstructionReceipts` reads the author-scoped receipt keyed by
     M's signed `operation_uuid` and restores the state. A receipt for another
     manifest, or no receipt, never yields a resendable state.
3. Tasks:
   - Any content or state change is one re-encrypted revision (title,
     description, priority, metadata) bound to the previous verified revision.
   - `state` travels as its structural clear field in the same `PATCH`. NStack
     blocks the clear state route in encrypted workspaces.
4. Documents:
   - `prepareDocumentContentForEnvelope` uploads nothing in E1 mode.
   - A caller without a PG storage context (the legacy envelope builder) is
     still resolved against the selected workspace. It refuses if the state is
     unknown or encrypted.
   - The record write seals `{title, body}` and uploads only the container. It
     then signs M and sends no summary, title or metadata.
5. These are refused before any request:
   - message edits and deletes;
   - comments, files, folders and audio;
   - thread branch and thread title changes;
   - task and document deletes and moves;
   - task assignment.

## Read path

- Mappers turn `metadata.e1` rows into `e1_state: 'pending'` with a notice. They
  also record the server's own actor claim from explicit server fields only.
- **Unsigned rows (H3).** In a workspace this identity expects to be encrypted,
  any message, task or document row without `metadata.e1` is quarantined as
  `verify_failed` before Dexie:
  - its content, metadata and storage body reference are cleared;
  - document body hydration skips it.

  Before each sync bundle is mapped, the expectation cache is primed from the
  sticky key store and from the current workspace statement. The worker snapshot
  carries the advisory `capabilities` and `e1`/`encryption` blocks, so a
  server-advertised encrypted workspace quarantines unsigned rows from the very
  first bundle on a fresh device. That statement is also persisted as sticky.
  Rows stored before the expectation existed are swept once. The pilot is
  greenfield only, so there is no historical-plaintext exception.
- The decrypt pass binds each row to its route and decrypts it:
  - verifies M with an uncached signature check (`M[4] == event.pubkey`);
  - checks the digest and revision against M;
  - checks the header against the route (workspace, family, record, channel,
    scope, thread);
  - decrypts with the held epoch key.
- **Authorship (M1).** A server actor claim that disagrees with the signed
  author fails verification:
  - for messages, on every revision;
  - for tasks and documents, on create revisions.

  Display always uses the verified author: `sender_npub`, `e1_author_npub`, and
  `pg_created_by_actor_npub` for create revisions. A forged server label is
  replaced.
- On success, the decrypted text is written into the normal Dexie row, tagged
  with `e1_reader`. Otherwise the row shows `locked`, `missing_key`,
  `unsupported` or `verify_failed` copy. Rows without a verified `e1_revision`
  cannot be edited.

## Local plaintext custody (M2)

- **Lock** (`lockE1Custody`) persists the lock for every tab and worker, zeroes
  cached keys, and returns every decrypted row to `pending`. Decrypted fields
  are cleared, and Dexie hooks recompute the search and index fields.
- **Sign-out** (`purgeE1PlaintextForStoreSignOut`, called from `logout`) forgets
  the in-memory keys without persisting a lock. It purges every known workspace
  this identity expects to be encrypted.
- **The worker pass** purges rows decrypted under another identity
  (`e1_reader`) and, when custody is locked, every decrypted row. This covers
  restarts and worker account switches. Devices with no E1 state skip this
  work, and full-table sweeps run once per custody state, not per bundle.
- **Cache API.** The app writes no E1 plaintext to it. The service worker caches
  only the same-origin app shell and build assets.
- **Hosted-web limit.** Custody auto-unlocks on sign-in with an origin-wide,
  non-extractable device key. Decrypted rows stay in IndexedDB while the same
  identity remains signed in and unlocked, including across restarts. Anyone
  with that browser profile and session can read them. Local drafts are
  user-authored plaintext and are kept.

## Blocked dependencies

| ID | Owner | Need |
|---|---|---|
| D1 | Shared keyring (ENC-02) | The async identity-provider seam (`signE1EventWith`, `E1IdentityProvider`) and the prepare/commit APIs. Genesis, invite, history, rotate and recover stay blocked until it is reviewed and synced. Integration rule: persist the protected prepared candidate (genesis or roll) before the first network POST, and keep it through uncertain receipts and crashes; an export failure must prevent transmission. |
| D2 | Backend (ENC-03) | The tested contract (`tower tmp/docs/handoffs/enc03-api-contract.md`) is not yet independently reviewed or committed. It specifies what this client consumes: `workspace_e1_v1` plus `e1`/`encryption` summaries; `body.e1` on the record routes with the `expected_policy_generation` fence; receipts checked before the epoch check; split `e1_receipts`; `POST …/encryption/instructions` (body `{ i_event }`, confirmed against the route); `GET …/encryption/receipts/:operationUuid`; the JSON `body.base64_data` document body read (confirmed live); and storage container guards. API guard defects are being repaired by the backend owner. |
| D3 | Backend | Notification and activity payloads for E1 rows with zero titles and bodies. |
| D4 | Backend | M[4] and I[13] must equal hex(`auth.userNpub`), the real identity, not the workspace session key. Needs positive and negative tests. |
| D5 | Backend | Atomic fresh-workspace encrypted genesis, and an E1 delete route (`nstack-delete-v1`). |

## Runtime truth

Unit and integration tests run the real `src/api.js` with only the transport
and signer replaced. They cover:

- per-entrypoint canaries in encrypted, server-advertised and unknown
  workspaces;
- a catch-all sweep of every exported mutation helper;
- tampered qualified bodies, uploads and completions;
- structural schema negatives;
- unchanged standard workspaces;
- the H1 state matrix, including stickiness against server omission;
- H3 quarantine and the sweep;
- M1 author binding;
- M2 purges with search-token recomputation;
- M3 deferred instructions, stale state, resend preconditions, and lost-ack
  reconciliation against both server orderings.

Encrypted workflows have not yet run against a real NStack or in a browser.
That needs D1, D2 and D4.
