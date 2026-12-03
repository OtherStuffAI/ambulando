# E1 Encrypted Workspace Web Pilot (ENC-05)

This document covers the isolated pilot slice of NStack `workspace-encryption-e1`
for messages, tasks and documents. Encryption is off by default: only builds
with `VITE_E1_PILOT=1` seal and open E1 content. Every build, including
production, resolves each workspace's encryption state before it writes, and
never sends plaintext to a workspace whose state is encrypted or unknown.

## Module map (`src/e1/`)

| Module | Role |
|---|---|
| `vendor/workspace-e1.ts`, `vendor/workspace-e1-keyring.ts` | Byte copies of the shared NStack SDK and keyring (ENC-02), read from a named Tower commit with `git show`. Pinned by `vendor/PROVENANCE.json`, which `scripts/sync-e1-sdk.mjs --check` verifies. All cryptography and key handling live here. |
| `sdk.js` | The only import seam for SDK functions. |
| `signer.js` | Signs E1 events through the session signer (NIP-07 or local), then re-verifies them with the SDK's uncached verifier. |
| `content.js` | `sealE1Content`, `signE1WriteManifest`, `signE1Instruction`, `openE1Record` and `instructionStateFromReceipt`. Binds the route context, author, digest and revision. |
| `payloads.js` | Strict private payload codecs and the clear-field allowlist. See `docs/contract/e1-private-payloads-v1.md`. |
| `key-store.js` | Device custody over the shared keyring. One `E1WorkspaceKeyring` per (identity, workspace) per realm, imported from the keyring's protected state. The state protector is a non-extractable AES-GCM device key; the AAD binds workspace, identity, device id and policy head. A monotonic generation floor and a CAS write refuse rollback and forks. Governance runs under a Web Lock. The store also holds the sticky expectation records, the persisted lock and device-sealed invite records. There is no raw key getter. |
| `workspace-mode.js` | Three-state workspace resolution (`encrypted`, `standard`, `unknown`) and the synchronous expectation cache the mappers use. |
| `gate.js` / `runtime.js` | The build flag and `resolveE1WriteMode`. Expected encryption is tracked separately from readiness. |
| `request-gate.js` | The central request-layer gate wired into `src/api.js`. |
| `pg-writes.js` | Encrypted bodies for the existing record routes, frozen message outbox commands, deferred instructions and the explicit resend. |
| `row-fields.js` | Every Tower mapper marks E1 rows fail-closed and quarantines unsigned rows in expected-encrypted workspaces. |
| `materialize.js` / `worker-pass.js` | The verify/decrypt pass, the quarantine sweep and observation persistence. |
| `purge.js` | Local plaintext custody: lock, sign-out and identity-change purges. |
| `transport.js` | Typed governance seam for `/encryption` over the tested ENC-03 routes. Operations whose signed API function is not supplied keep refusing. |
| `governance.js` | Create, invite, accept, confirm access, catch-up sync, manual rotation and retry. Every step is verified by the shared keyring. |
| `e1-workspace-manager.js` | Store mixin for the existing app UI: Connect create choice, Settings › Encryption tab, invite banner, lock/unlock, recovery backup. |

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
  - view-state writes;
  - membership administration: add a workspace member (`member_npub`, `kind`, `role` `member`), removal preview and
    confirmed removal;
  - adding a member to a group (`POST …/groups/<uuid>/members`). The body is `member_npub` only, or `member_npub`,
    `ensure_workspace_member: true` and `kind` (`human` or `agent`). Tower enforces `workspace.manage`. Group create,
    rename, nesting, member removal and channel grants stay unsupported.

  Encrypted workspaces publish no onboarding announcement (kind 33357) or revocation after these member changes. People
  are admitted and removed through the encrypted invite and confirmation flow, and a public event would link the member
  to the app. The skip uses the synchronous known-encrypted check, so a workspace whose state is not yet known still
  publishes as before.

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
   - Edit leases are exclusive (`document_edit_session_v1`) in encrypted and
     unknown workspaces, even when Tower also advertises
     `document_concurrent_edit_v1`. Only a resolved standard workspace
     negotiates concurrent sessions. An E1 update is bound to the previous
     revision and row version, and Tower checks it with the lease token. The
     gate accepts only the exclusive marker on acquire. When Tower offers
     concurrent sessions, the state is resolved before the acquire. If the
     workspace, actor, origin or editor visit changes meanwhile, nothing is
     sent.
   - A document is editor-ready, leasable and persistable only as a verified,
     decrypted revision. Pending, locked, missing-key, unsupported and
     verify-failed rows stay read-only, so a notice is never saved as a body.
   - An encrypted document's editor base body identity is its verified revision's
     `content_digest`, the sha256 of the stored container. It is checked on open
     and bound in the signed manifest, and it equals the storage object's sha256
     that Tower reports as the canonical body hash.
     - Stored hash fields are not used for E1 rows. A missing, invalid or
       unverified digest leaves the base unavailable, so the save stays
       fail-closed.
     - The pre-save head check stays strict.
     - After every accepted E1 save, including an in-place autosave, the
       editor base takes the same verified identity
       (`acceptSelectedPgDocSaveCanonical` uses `documentEditorBaseIdentity`).
       A sealed draft written next therefore records a verified base.
     - A cached decrypted row without a verified digest is read and verified
       again on open.
   - A record-sync page that re-delivers a document revision this reader holds decrypted keeps the decrypted fields
     instead of writing a pending copy (`keepVerifiedE1Document`, the task rule from `keepVerifiedE1Task`). The whole E1
     envelope, the claimed author, and the record, workspace, channel and scope must be identical, custody unlocked for
     the signed-in reader, and the copy not purged. Anything else goes pending. Without this, a live session lost an
     open document to a re-delivery of the same revision (M1-25).
   - When the pending copy of a newer revision clears the open editor to its notice, the decrypted copy of that same row
     version fills the editor (`isSelectedE1DocCleanViewCompletion`) before the same-version metadata completion, which
     would otherwise mark the base verified and keep the notice. Only for a clean view: no body loaded and no verified
     base, no edits, draft, restore choice, recovery, conflict or own lease, not purged, and decrypted for the signed-in
     reader's unlocked custody. Standard documents are unchanged (M1-26).
   - An encrypted task create keeps its record id, and its accepted row is stored and openable while the create command
     still awaits its acknowledgement. When the command resolves, a task open in edit mode keeps its buffer, editor and
     draft and takes only the accepted identity and base (`replaceLocalTaskWithAcceptedPgTask`); an acknowledgement older
     than the stored row (a later save accepted first) changes nothing. Id-remapped standard creates are unchanged (M1-29).
   - Encrypted documents decrypt only when opened. If another member's newer signed revision of the open
     document arrives as a pending copy, the body is read and decrypted again once. This uses the existing typed
     body read, for that document, revision and context (workspace, session and unlocked reader).
     - It does not happen while custody is locked or another identity is signed in, after a purge, or while the
       editor has edits, a draft, a draft choice, recovery or a lease. A revision that arrived over the user's
       edits is not read automatically.
     - The result is written only if the stored row is still that pending revision in the same context. A body
       of another revision is left to that revision's own pending copy.
     - A failed read is not retried automatically; Try again stays available.
     - A draft saved before its base identity could be recorded (base
       unavailable, no stored content signature) is resumed with a repaired base
       only on strict same-revision proof. The draft's base document must carry
       the same signed write manifest as the currently verified, decrypted head:
       SDK-verified, with an equal event id. The manifest's content digest must
       equal the head's verified digest, and the record, workspace, row version
       and storage object must match.
       - Unsigned fields are ignored.
       - Otherwise the draft stays in recovery with no write.
       - A server head that changed since then is still stopped by the strict
         pre-save head check.
   - Opening always fetches and decrypts the body until the row is decrypted.
     A pending row is never treated as loaded, including by prefetches and the
     post-acquire fresh read, which opens the container through the verified
     E1 path.
   - Local merges keep decrypted fields only for a pending re-delivery of the
     same signed revision (`metadata.e1.m_event.id`). A changed revision or an
     explicit locked/failed outcome replaces them, and storage fields are never
     merged onto an encrypted row. A purge (lock, sign-out, identity change)
     marks document rows `e1_purged`. That outcome always wins and stays in
     force for the revision until a new verified decrypt clears it, so the
     live query can never restore a cleared copy. A decrypted copy is kept
     only while custody is unlocked for the same reader (`e1_reader`). The
     purge also clears `e1_author_npub`.
   - When the open document leaves the decrypted state, its editor buffers,
     rich editor content, saved snapshot and in-memory draft copy are replaced
     by the notice, and editing stops. Stored local drafts keep their
     existing policy.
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
- Decrypts and downgrades rewrite a message at the same version. The chat
  store's message presentation signature therefore includes `e1_state`, the
  verified revision (`revision_write_uuid`, `content_digest`) and
  `e1_author_npub`. The feed, the main feed and an open thread root follow every
  E1 outcome, and a downgraded row never leaves plaintext in the store. A typed
  thread or channel read can briefly show a pending root until the worker E1
  pass runs.
- Tasks use the same rule: the task presentation signature includes `e1_state`,
  the verified revision and `e1_author_npub`.
- A record-sync page that re-delivers a task revision this reader has already decrypted keeps the decrypted
  fields instead of writing a pending copy, while custody is unlocked. It must be byte-identical: the whole E1
  envelope (the signed M with its signature and tags, the digest and the container), the claimed author, and the
  record, workspace, channel and scope. Anything else still goes pending for the pass to verify. Typed reads still
  write a pending copy, and the pass decrypts it.
- A pending copy's title is the state notice, so it is never task content:
  - Every encrypted task mutation goes through `updateE1Task`, which refuses unless the base and the row the change
    was built from are both decrypted at the same verified revision.
  - Edit does not start from a row that is not decrypted, and an open edit is not replaced by a pending copy.
  - Save refuses while the edit or the stored row is not decrypted, or when the stored revision has changed since
    the edit began. The draft stays open.
  - A task the user titled "Decrypting…" is ordinary content: the rules check the verified state, not the text.
  - An editor save of an encrypted task is one write: a state change and field changes are sealed together in one
    revision, and unsupported changes (assignment) are refused before anything is sent.
  - If the write is refused before Tower accepts it (for example a stale base, a rejected envelope, or custody
    unavailable while sealing), the stored row returns to its base. The open edit keeps exactly what the user typed,
    in memory only, and stays dirty for an explicit retry. Nothing is retried automatically.
  - Without these rules, an own create followed by the record-sync page of the same revision could seal
    "Decrypting…" as the task's real title (M1-21).
- The worker E1 pass runs after each materialised bundle. A main-thread write
  that leaves an encrypted message, task or document pending also requests the
  pass, so the row does not wait for the next sync. Examples are a typed read,
  or a newer revision landing while a pass over the older one is in flight.
  - The Dexie hooks request it only after the transaction commits, and only for
    the workspace database that is still open.
  - `requestTowerPgE1DecryptPass` captures the database, worker, reader and
    workspace together. It repeats only while that context is current; a newer
    context gets its own request.
  - The worker runs the existing pass alone, after its workspace fences. Pilot-off
    builds and standard workspaces request nothing.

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
- **Hosted-web limits (honest custody scope).**
  - *One device key per origin.* All identities on a browser profile share one
    non-extractable device key. The state AAD binds identity, workspace and
    device id, but any same-origin script can construct that AAD and ask
    WebCrypto to unprotect. Separation between identities on one profile is
    policy, not cryptography.
  - *Local rollback.* The generation floor lives in the same IndexedDB record
    as the blob. A stale write from another tab is refused (CAS and floor), but
    someone who can rewrite this profile's storage can roll both back together;
    that is the local trust domain. The server-side check (a server head behind
    or forked from the verified head raises a security alert) still applies on
    the next sync.
  - *Lock is not a passphrase.* Lock zeroes in-memory keyrings in every realm and
    purges decrypted rows, but the protected blob stays on disk and the next
    sign-in auto-unlocks with the device key. Use a recovery backup with a
    passphrase for off-device protection, and sign out plus clear site data to
    remove keys from a shared device.
  - Decrypted rows stay in IndexedDB while the same identity is signed in and
    unlocked, including across restarts.
  - **Encrypted-document drafts are sealed** (`src/e1/document-drafts.js`).
    - A document draft carries decrypted server content: its body is the server
      body plus edits, and it has base, review, preserved and recovery copies.
    - The full draft row is sealed with the existing custody protector:
      `saveSealed`/`listSealed`/`deleteSealed`, kind `doc_draft`, with AAD
      binding the identity, workspace and document. Dexie keeps only a
      content-free stub with ids, status, revision and preserved count.
    - Every seal is a new record, `<document>:<sealed_ref>`, under the same
      kind and AAD, so a seal never overwrites another revision. The stub names
      the exact `sealed_ref` and `draft_revision`, and is published by
      compare-and-swap. A superseded record is deleted only after its
      replacement is published.
      - A legacy migration that loses the row to a newer write removes only
        its own unpublished record.
      - Opening verifies the sealed `sealed_ref`, `draft_revision`, document
        and workspace against the stub. A mismatch never opens, and nothing is
        deleted.
      - A draft that does not open for this account (another identity, or a
        mismatch) is never replaced or discarded by it.
    - Only the same identity with unlocked custody can open it. While locked,
      or for another identity, the draft is not offered, and it is never
      deleted. A draft write while custody is locked is refused rather than
      stored as plaintext.
    - Plaintext drafts left by earlier builds are sealed while custody is still
      unlocked: before lock, before sign-out forgets custody, and on unlocked
      worker passes. This happens only when the draft's recorded base reader is
      the current identity. Unattributable drafts are kept as they are, never
      deleted, and Lock reports them.
    - Protection is the custody level. The device key is non-extractable but
      stays on the device, so sealing removes plaintext at rest and binds the
      draft to the identity behind the app lock. It does not protect against
      same-origin code with the browser profile.
  - **Encrypted-task detail drafts are sealed** (`src/e1/task-drafts.js`).
    - The draft payload (title, description and the other private fields, with its base version and revision) is sealed
      with the same custody protector, kind `task_draft`, AAD bound to identity, workspace and `<task>:<sealed_ref>`.
      `sync_state` (`pg_task_detail_draft:v1:<task>`) keeps only a stub: task, workspace, `sealed_ref`, base revision,
      saved time.
    - A draft is restored only for the unlocked identity that sealed it, for the same task and workspace, and only when
      the task is decrypted at the draft's base revision. Otherwise it is not applied.
    - While custody is locked, or if sealing fails, nothing is stored. The open edit stays in memory and is not shown as
      saved. A draft made while locked does not survive close, reload or lock.
    - Plaintext task drafts of encrypted tasks left by earlier builds are never restored or sealed: they are deleted.
      An old draft has no authenticated owner, and the task's current reader proves nothing about who typed it (it may
      be another identity's text). They are deleted before lock, before sign-out forgets custody, and on every worker
      sweep (startup, identity or lock change). Unsaved text in such a draft is lost; that is the stated legacy limit.
    - Standard-workspace task drafts are unchanged.
    - The purge also refreshes or clears the in-memory mention document index.
    - Lock does not rely on section live queries; Settings has none for
      records. Right after the custody lock it does three things:
      - clears decrypted E1 message, task and document rows held in the app
        store's memory (`purgeE1PlaintextInMemory`);
      - resets the mention index;
      - clears the open editor.
    - `resetE1PlaintextMemory()` is the single in-memory reset. Lock calls it,
      and so does a login as another identity; logout clears the presentation
      cache and the registered caches itself. It clears:
      - the E1 rows in the store;
      - the per-channel `chatPresentationCache`;
      - every store-keyed derived cache registered in `src/e1/memory-caches.js`
        (`markdown-render`, `chat-derived`, `channel-sidebar-projection`,
        `task-board-derived`, `autopilot-overview-projection`,
        `file-browser-rows`);
      - the decrypted rows inside `TowerSyncService` completed-command results.
        The idempotency keys stay.
      - the mention index;
      - the open editor, including an open draft restore choice. The sealed
        draft stays stored and is offered again after unlock.
      - the text preview cache (not an E1 family; cleared as defense in
        depth).
    - Caches keyed by row arrays, rows or DOM elements (`taskGraphCache`,
      `referencesByRow`, composer models) become unreachable once the rows are
      replaced. Report caches hold server-computed data, which never contains
      E1 plaintext. User composer drafts follow the user-plaintext policy.
    - A draft delete removes its exact sealed record inside the same per-key
      queue, so a following write's new record is never removed.
  - User-only composer drafts and pending or failed outgoing rows remain user
    plaintext under the existing policy.

## Key custody and governance

- **No raw keys.** Content is sealed with `encryptWithActiveEpoch` and opened with
  `decryptForWorkspace`. Grants are installed and policies applied inside the
  keyring, which resolves held keys itself (roll trust, policy updates). The
  identity provider (`getE1IdentityProvider`) signs and NIP-44 wraps as the
  signed-in account and never exposes a secret.
- **Persist before POST.** Genesis and roll follow prepare -> persist -> POST ->
  commit -> persist. A network error, 5xx, 403 or unexpected accepted id keeps
  the candidate for an exact retry (`retryPendingE1Change`). A roll is first
  reconciled against `GET /encryption/state`. Only `409 authority_changed`,
  `422 invalid_e1_envelope`, `422 plaintext_write_rejected` or a genesis
  `409 record_id_conflict` discards it.
- **Realms.** A newer head persisted by another tab is broadcast; receivers drop
  their keyring and re-import, because the keyring refuses to import a newer head
  over a pinned one. Governance re-imports inside the lock. Without Web Locks,
  governance refuses.
- **Create.** Brand-new workspaces only, with a client UUIDv4, a deterministic
  neutral name (`ws-<uuid prefix>`), `Scope 1` and `general`, no description, and
  no service or app npub. The workspace is pinned as encrypted before anything is
  signed.
- **Invite.** Any verified holder who may invite (the existing ACL; no new role)
  admits the member through the existing route, then creates a
  `known_recipient` / `oob_secret_hmac` anchor. The invite secret is sealed on the
  device before the anchor is posted. The link fragment (`#e1-invite=`) never
  reaches Tower. The invitee pins it, marks the workspace encrypted and signs the
  recipient proof with their own identity. The holder confirms the exact person
  ("Share earlier items" is on by default), the consumed challenge is persisted,
  and then the grants are posted. Access stays locked until the grant verifies
  against the pinned anchor policy.
- **Agents.** The holder explicitly chooses Person or Agent when inviting a new
  member; the existing member `kind` is used (no npub guessing). A bot must be a
  member of kind `agent`, otherwise the mention picker offers it as a person and
  no agent instruction (I) is signed. A choice that contradicts an existing
  member's kind is refused.
- **Instruction resend.** `POST …/encryption/instructions` sends
  `{ i_event, expected_policy_generation }`. The generation is exactly the I's
  signed `I[17]`; the gate refuses a missing, different or non-integer value
  and any other field.
- **Catch-up.** `syncE1WorkspaceAccess` installs roll grants for new epochs and
  applies policy updates on held epochs, one generation at a time. A server head
  behind the local head is a security alert.
- **Rotate and remove.** Removal is the normal membership API, with no forced
  roll. Manual rotation wraps only to verified holders who are still members.
  - *Preview first.* Before rotating, the holder sees who will receive the new
    key and which members will not (members this device has not verified).
  - *Durable delivery.* Roll grants are sealed on the device before the policy
    POST and delivered idempotently after commit. The holder's next retry, sync
    or rotation redelivers anything undelivered; a grant for someone no longer a
    member is dropped.
  - *Re-share.* A holder who verified a member who missed a rotation can
    deliberately share the current key with them (`issueEpochRollGrant`, active
    epoch only). Nobody is shared automatically, and unverified members never
    block a rotation.
- **Genesis 409.** A `409 record_id_conflict` on genesis is reconciled from
  server state: committed means commit, a provably different genesis means
  discard, and an unreadable state keeps the candidate for retry.
- **Forks.** A different policy at the verified generation is a security alert,
  like a server head behind the local one.
- **Recovery.** A passphrase-protected offline backup in the keyring format is
  restored on a fresh profile, re-bound to the new device, then re-synced. A
  stored floor above the backup refuses it.
- **Streams.** No SSE token is minted for an encrypted workspace until server
  revocation of open streams is qualified. Authorised pulls continue.
- **Invite token.** The out-of-band carrier is `wm-e1-invite` v1
  (`docs/contract/e1-invite-token-v1.md`, vector
  `tests/fixtures/e1-invite-token-v1.json`). It carries the existing IA pins
  and the HMAC binding secret only; there is no new cryptography.
- **Capabilities.** The canonical pilot rows and their SDK digest live in
  `src/e1/pilot-capabilities-v1.json`. Only message, task and document are
  enabled.

## Typed reads and unqualified families

- **Typed reads.** A read to an encrypted or unknown workspace is sent only
  when it is typed:
  - every path segment is a route word the app uses, a typed id, or a slug
    under a known parent;
  - every query value is typed per key (counts, ids, npubs, booleans,
    timestamps, short enum words, server-issued opaque cursors).

  Typed reads skip workspace-state resolution. Anything else is refused before
  signing unless the workspace is explicitly standard, and server search is
  always refused.
- **Exact bodies.** Every signed E1 event in a request (M, I, E, P, IA, RP, G)
  must be an exact seven-key NIP-01 object. A raw JSON string body must equal
  the canonical serialization of the validated object, so duplicate keys cannot
  carry text past validation.
- **Record sync.** The device checkpoint protocol (register, ack, retire,
  cache adoption, selective repair) is a structural allowlist typed exactly as
  Tower validates it: UUID client ids, cursors and manifest ids; decimal
  revisions; Tower's record family enum; record ids that are a UUID,
  `task:actor` or `viewer:type:resource`; bounded arrays; and exact keys.
  Register's empty raw body counts as absent for inspection only, and only on
  the body-less routes. Record page reads accept only `large_records=chunked_v1`
  and `extension=bounded_snapshot_v1`. Without this, an encrypted workspace
  cannot sync at all.
- **Feeds.** Feeds load only in a positively standard workspace. In an
  encrypted workspace the reader sends nothing and shows "Feeds are not
  available in encrypted workspaces yet." While the state is still unresolved
  (a cold start before workspace metadata arrives), the reader sends nothing and
  shows no error. It activates automatically when a metadata update resolves the
  same workspace context as standard. Feed writes stay refused.
- **Local Tower verification.** In pilot builds only, Connect's create and
  select registration check accepts a strict root `http://` loopback Tower
  (`localhost`, `127.0.0.1` or `[::1]`; no credentials, path, query or
  fragment) so a local disposable stack can be verified. The caller opts in
  explicitly. Production builds, non-loopback `http://`, nStack discovery and
  Agent Space keep the HTTPS-only rule.
- **WApp publishing grants.** Grants load only in a positively standard
  workspace, through the single `refreshWappPublishingGrants` choke point. That
  covers manual full sync, the Settings bootstrap and the admin warm-up.
  - Encrypted or unresolved workspaces send no request, and stale grants and
    editor state are cleared.
  - Settings says "WApp publishing is not available in encrypted workspaces
    yet."
  - An unresolved state retries automatically once workspace metadata resolves
    the same context as standard.
  - The grants read stays unqualified: no new typed read word.
- **Deck new thread.** A thread create is bound to the open Deck composer's
  channel: it must be the exact, selected and writable channel. The Deck board
  behind the composer (for example All) does not affect that destination.
  Ordinary messages on the All board remain a read-only rollup.
  - Live channel projections that arrive while the composer is open, such as
    the composer's own context refresh, keep its selected channel while that
    channel is still listed.
  - A deleted or no-longer-readable channel is not kept, and nothing is sent.
- **Unqualified families.** Comments, files, audio notes and reactions cannot
  be authentic in an encrypted workspace. Their mapped rows are hidden
  (`record_state: 'deleted'`, `e1_state: 'unsupported'`) with text cleared
  before Dexie. Thread rows stay as structure, and server thread titles are
  never shown.

## Existing app UI

- Connect > New workspace has an "Encrypted workspace (pilot)" choice
  (`VITE_E1_PILOT=1` only). It hides the name and description.
- Settings › Encryption (a tab every member of an encrypted workspace can open, not only admins) shows the custody state and these actions:
  - check access, lock or unlock, rotate (manage permission), and retry an
    unconfirmed change;
  - create an invite link, then confirm pending access with "Share earlier
    items" on by default;
  - create or restore a recovery backup.
- A banner handles invite links (accept, then check access). The app's
  lifecycle init (`src/shell-state.js`) captures `#e1-invite=` and strips it
  before route sync starts. Route sync keeps only `#drive?` hashes, so a later
  capture would find nothing. Capture never accepts: the invitee still signs in
  and presses Accept.
- **Workspace access gate** (a signed-in device with listed workspaces and no
  selection). Several workspaces need an explicit choice, matched by exact
  workspace UUID. Continue stays disabled until a workspace is chosen, and a
  single listed workspace is the only possible target.
  - "Connect or create another workspace" opens Connect without selecting or
    loading anything. The gate does not reopen for that signer during this load.
  - Late discovery never replaces a Connect the user opened or has started
    using.
  - A failed verification shows the error with the same escape.
  - Login, restore and workspace discovery share one restore policy
    (`resolveWorkspaceRestoreTarget` in `workspaces.js`).
    - They keep an exact remembered workspace key, or a signer's only
      workspace.
    - With several Tower PG workspaces they never pick the first; the access
      gate decides. A remembered owner alone is not a selection, because an
      owner can have several workspaces.
    - Another signer's cached workspaces never count.
    - An automatic Connect prompt does not reset a Connect the user is already
      using, and a user who chose Connect or create is never moved into a
      workspace automatically, even when only one is known.
  - Continue re-checks the signer, the exact chosen workspace (key and UUID)
    and its Tower backend after every await.
    - A signer change resets only the old signer's own gate and leaves a gate
      already prepared for the new signer untouched.
    - A workspace without a UUID is never a target.
  - Discovery discards a response when the signer or backend changed during the
    request, and stamps rows with the signer that requested them.
    - Legacy (non-PG) restore is unchanged.
  - A keyless encrypted workspace opens through the normal selection. It
    resolves as encrypted and locked, with composers disabled, writes refused
    and reads allowed, and Settings › Encryption offers restore and invite
    acceptance.
- Reactions, voice notes, comments and composer attachments are disabled in
  encrypted workspaces. The request gate still refuses every unsupported route.
- **Locked composer.** The main composer is disabled, with a notice, until this
  device holds the current key.

### Test hooks (harness contract)

These are stable `data-testid` hooks on the normal UI. They are not an
alternative UI.

| Area | Hooks |
|---|---|
| Create | `connect-create-encrypted` |
| Invite banner | `e1-join-banner`, `e1-accept-invite`, `e1-check-access` |
| Encryption tab | `settings-tab-encryption` (Settings navigation), `settings-encryption`, `e1-access-card[data-workspace-id]`, `e1-rotation-preview`, `e1-rotation-recipients`, `e1-rotation-unverified`, `e1-rotate-confirm`, `e1-retry-sharing`, `e1-reshare`, `e1-reshare-item[data-recipient-npub]`, `e1-share-current-key`, `e1-status`, `e1-sync`, `e1-unlock`, `e1-lock`, `e1-rotate`, `e1-retry`, `e1-pending-change`, `e1-unsupported` |
| Invites and pending access | `e1-invite-form`, `e1-invite-kind-person`, `e1-invite-kind-agent`, `e1-invite-npub`, `e1-invite-submit`, `e1-invite-link`, `e1-refresh-pending`, `e1-pending-item[data-recipient-npub]`, `e1-share-history`, `e1-confirm-access` |
| Recovery | `e1-backup-passphrase`, `e1-backup-text`, `e1-export-backup`, `e1-restore-text`, `e1-restore-backup` |
| Rows | messages, replies, thread parents, task cards and rows, task detail and the document editor header carry `data-record-id` |

Row verification markers (`data-record-id`, `data-e1-state`, `data-author-npub`,
`data-creator-npub`, `data-creator-verified`) are written by
`x-effect="$store.chat.syncE1RowAttrs($el, row)"`. That helper projects
`e1RowAttrs` unchanged and sets or removes exactly those five attributes.
- Alpine evaluates an object `x-bind` only once, so keyed elements that are
  reused for an optimistic, decrypted, edited, locked or failed row would keep
  stale markers.
- The effect writes only DOM attributes, so it cannot re-trigger itself.

E1 rows also carry:

- `data-e1-state` (`verified`, `locked` or `unverifiable`);
- `data-author-npub` (the verified latest-revision author only);
- when known, `data-creator-npub` and `data-creator-verified`. The creator is
  verified only when the latest revision is the create.

Other hooks:

- `e1-verify-failed`, `e1-stale-instruction` and `e1-ask-again` in message rows;
- `e1-composer-locked`;
- mention picker: each `.mention-result-item` carries its existing result type and id as `data-mention-type` and `data-mention-id` (for a person or agent, the full npub), so a result can be chosen by identity rather than by its display label. These are identity only. Rendered mention links and composer pills use the same attribute names, so select picker rows through `.mention-result-item`;
- startup readiness: `<body>` carries `data-workspace-startup` (`idle`, `pending` or `settled`), `data-workspace-startup-outcome` and `data-workspace-startup-workspace-id`.
  - It is `pending` from session restore (or an interactive login) until the deferred remote workspace list, the restored re-selection and its bootstrap finish. Re-selecting bumps the selection generation, which aborts a Tower load begun before it.
  - `settled` means finished, not succeeded. The outcome is `workspace-loaded`, `workspace-unavailable`, `no-workspace`, `access-gate`, `signed-out` or `failed`; none of them says anything about keys.
  - The settled record (outcome, workspace id) describes how that startup phase ended and is not updated afterwards. A later Connect, workspace switch or encrypted-workspace creation is not a startup phase. Before Check access, wait until `data-workspace-startup` is not `pending`, then check the active `e1-access-card[data-workspace-id]` and that `e1-sync` is enabled. Do not wait for a startup outcome or startup workspace id.
  - A later init, login or logout supersedes a pending phase. After each await, a superseded init or login stops before it selects, opens the access gate or Connect, bootstraps or starts background sync, and its completion is ignored. A call already in progress when it is superseded still finishes. Logout returns it to `idle`.
  - Both Check access buttons (`e1-sync`, `e1-check-access`) are disabled while pending and `e1-startup-pending` explains why. Calling `syncE1Access` while pending refuses without a request.
  - Other manual sync and refresh actions are not gated.
- `member-remove[data-member-npub]`;
- `global-search-input` (command palette), opened with `command-palette-open`;
- navigation: `manage-workspace-open` (avatar menu and sidebar) → `settings-tab-encryption`;
- tasks: `task-description-edit` → `task-description-input` (rich editor; commit with `task-save`, never on blur or Enter), and the existing `[data-new-task-input]`;
- documents: each Docs list row (`.doc-item`) carries its existing record id and row type as `data-doc-row-id` and `data-doc-row-type` (`document`, `directory` or `file`), so a row can be opened by id before its encrypted title decrypts. These are identity only: no `data-record-id` or E1 markers, and verification stays on the open document's header. List titles still decrypt only when the document is opened; `new-doc-button` → `new-doc-title-input` (Enter or `new-doc-submit`); in an open document `doc-title-input` is the title, `doc-edit-toggle` enters edit mode (from View: the rich editor, under the edit lease) and saves on exit, `doc-body-input` is the rich body (remote autosave after 15 s otherwise);
- `e1-notice` holds the Encryption card's result message.

The pilot build sets `VITE_E1_PILOT=1`; any other value hides the pilot UI.

**Login.** Login uses the normal "Browser Extension" option. The trusted
NIP-07 provider must implement `getPublicKey`, `signEvent`, and
`nip44.encrypt`/`nip44.decrypt`: grants are NIP-44 wrapped to the account key.
The page never receives key material.

## Blocked dependencies

| ID | Owner | Need |
|---|---|---|
| D1 | Shared keyring (ENC-02) | Synced at Tower `d9e743f` (SDK `ebf40c2b`, keyring `66d3c798`) and integrated as above. Shared gap: `decryptForWorkspace` does not compare the container's `key_id` with the held key for that epoch. Custody now refuses a container naming the active epoch with a different `key_id`; historical epochs still rely on AEAD and the signed M until the keyring adds the check. |
| G1 | Backend | Revocation of open SSE streams. Until qualified, encrypted workspaces use pulls only. |
| G2 | Decision | No new notifications for this milestone: the inviter refreshes pending access and the invitee checks access explicitly. |
| G3 | Backend | No holder-lineage discovery. A holder sees only grants they issued, so a roll by a holder who did not invite a member skips that member. The rotation preview lists those members before the action, and a holder who verified them can re-share the current key. |
| G4 | Autopilot (2ab) | Bot join: consume `wm-e1-invite` v1 in the owner control plane, sign the RP as the bot, and fetch the bot's own grants (`GET …/grants?role=recipient`) instead of taking an owner-supplied grant event. |
| G5 | Decision | Multi-gap re-wrap (`issueEpochRollGrant` for a holder several rolls behind) is unsupported in the pilot. Catch-up works only from the roll grants issued at each roll, verified one generation at a time; otherwise the device stays waiting with a clear message. Recovery uses a fresh backup. The P chain is never skipped. |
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

Governance tests drive two real device custodies (fake IndexedDB, WebCrypto,
in-process locks) through create, invite with history, confirm, rotate, remove,
retry, rollback refusal, tamper and tab races, against an in-memory stand-in for
the ENC-03 routes. A gate test runs the real governance bodies through the
request gate. Encrypted workflows have not yet run against a real NStack or in
a browser. That needs D2, D4 and an independent review.
