# Workspace sync encryption v1 (web client)

Status: implemented for the full contract surface that NStack ships (messages, tasks, comments, reactions,
documents, library files, folders, thread titles, attachments, encrypted display names, key sharing, rotation and
confidential invitations). Contract of record: `wm/tower` `docs/contract/workspace-sync-encryption-v1.md`
(NStack `9dc3344`) plus `fixtures/workspace-sync-encryption-v1-vectors.json`, copied verbatim to
`tests/fixtures/workspace-sync-encryption-v1-vectors.json`. This client does not change the contract and does not
touch `workspace-encryption-e1`.

## Model in one paragraph

A workspace is sync-encrypted only if `GET /workspaces/:id/sync-encryption` says `enabled`; encryption is chosen
once, at creation (`createTowerPgSyncEncryptedWorkspace`, "Encrypt this workspace" in Connect). Absent/404 state
means plaintext legacy and every legacy code path is byte-identical. One random 32-byte AES-256-GCM key exists
per epoch, NIP-44-wrapped to each member npub (people and agents). Private fields are sealed before any request
is built and opened before data reaches Dexie. NStack keeps structure (ids, links, membership, ACLs, row
versions, mention recipients, attachment object ids, sizes, timing).

## Where it lives

| Concern | File |
| --- | --- |
| Pure primitives: envelope, AAD (10 record types), AES-GCM, blob container, key wrap, invite derivation/proof | `src/crypto/sync-encryption.js` |
| Secure key cache (non-extractable `CryptoKey` only) and the "known encrypted" pin, per viewer npub | `src/sync-encryption-keystore.js` |
| Status, pin, key resolution, sealing, request guard, payload opener, invite flows | `src/sync-encryption-runtime.js` |
| Transport hooks (module-level `fetch` guard, `json()` opener), storage seam, state/keys/rotate/create/invite/profile routes | `src/api.js` |
| Sealing at the write seam (messages, tasks, comments, docs, files, folders, thread titles) | `src/pg-write-adapter.js` |
| Reaction sealing | `src/reactions-manager.js` |
| Store actions: key sharing, rotation, invites, redemption, encrypted names. Not a `*-manager.js` and not routed through the command journal on purpose: arguments include wrapped keys and invite secrets that must not be persisted in an outbox | `src/sync-encryption-store.js` |
| Large-record reassembly opens before apply | `src/pg-large-records.js` |
| Embedded chat signer and multipart transfers refuse encrypted workspaces | `src/canvas/chat-signer.js`, `src/transfers/transport.js` |

## Bypass trace (why a single choke point)

Every request in `src/api.js` goes through a module-level `fetch` wrapper, so call sites that skip
`signedTowerPgFetch` (search, `requestTransfer`, direct fetches) are still guarded. Other request builders found
and handled: `src/canvas/chat-signer.js` (embedded chat signs plaintext writes itself) and
`src/transfers/transport.js` (multipart uploads plaintext parts straight to object storage); both refuse an
encrypted workspace. `executeInboxRequest`/App Data writes are refused (raw bodies). SSE and journal events
carry no content; records are re-read through `json()` which opens them.

## Fail-closed rules

- Unknown status (state read failed) throws; it never degrades to plaintext. Ids that are not lowercase UUIDs
  cannot be encrypted workspaces (client-allocated UUID, contract 4.1) and skip the probe.
- **Known encrypted is pinned.** The first `enabled:true` answer is stored per viewer (IndexedDB `pins`, no key
  material, survives sign-out). A later `enabled:false`, a 404/absent route, or a lower epoch is refused with
  `sync_downgrade_refused`; the pinned state stays cached so the guard keeps refusing plaintext. A merely
  unreachable server keeps the pin and still fails closed. A legacy workspace is never pinned.
- In an encrypted workspace a non-GET request must match a route in the contract 4.7 table with an exact field
  allowlist, or be neutral storage preparation, key/rotation/invite/profile publication, or a short structural
  allowlist (members, edit leases, record-sync, view states, notification prefs, task state/assignments,
  deletes, thread archive, neutral-name scope/channel create). Everything else raises
  `unsupported_crypto_capability` before any I/O. Plaintext content fields raise `plaintext_write_rejected`.
  `/search` is refused.
- Every encrypted edit (`PATCH`/`PUT` that carries `enc`) must send `row_version` (compare-and-set). Messages
  accept only `row_version`; other records accept it or `expected_row_version` when equal. Encrypted edits never
  merge on the server; a stale version is re-read, re-merged locally, re-sealed and retried.
- Missing key for an epoch: the read or write waits (`SyncKeyUnavailableError`), the sync cursor does not
  advance past it, and a state refresh (3 s cooldown) is attempted. Ciphertext and `[encrypted]` are never
  stored as content. An envelope that fails authentication with a key present is replaced by a neutral
  `[unreadable encrypted record]` marker (so one corrupt row cannot stall sync forever).
- `rotation_required` blocks sealing (`encryption_rotation_required`); stale epochs refresh and re-seal.

## Storage seam (attachments, documents, Files)

`prepareTowerPgStorageObject` in an encrypted workspace replaces the caller's real name/MIME with
`{file_name:"nstack-sync.bin", content_type:"application/octet-stream", size_bytes: n+40}` and registers the
object. `uploadStorageObject` always seals registered bytes into an `NSSYNC1` container bound to the object id
(never trusting an existing prefix); `completeStorageObject` sends an empty body (plaintext size/hash are
private). Every download path (`downloadStorageObject`, `downloadStorageObjectBlob`, file-version bytes,
`downloadTowerPgSyncEncryptedFile`) opens containers before callers see bytes, trying the hinted workspace, then
the prepare registry, then each workspace known to be encrypted; AAD makes only the real one authenticate.
Real names, MIME types and sizes live in the sealed message/`filemeta` plaintext.

## Records

| Family | Seal | Notes |
| --- | --- | --- |
| Message / edit | `message` `<channel>:<id>` | signature signs `nstack-sync-v1:<sha256(envelope)>`; edit sends `{enc,row_version,message_signature}` |
| Task | `task` | `title/description/metadata` as one unit; structure in clear |
| Task / doc comments | `comment` `<parent>:<id>` | anchors, quote and opening status are inside the envelope; resolution is a structural `PATCH` and wins over the sealed status on read |
| Doc | `doc` (title only) | body is a sealed blob (new object per revision); CAS fields stay structural |
| Library file / folder | `filemeta`, `folder` | name, description, MIME, size, private metadata sealed |
| Thread title | `thread` | compare-and-set `PATCH`; no rename without a known revision |
| Reaction | `reaction` `<target>:<id>` | toggle by deleting our own reaction id |
| Display name | `profile` `<workspace>:<actor>` | per workspace; the global actor name is never written |

## Keys, members and invitations

`K(e)` is generated with the browser CSPRNG, imported as a non-extractable `CryptoKey`, and the raw bytes are
zeroed. Only `CryptoKey` objects are cached. Raw bytes are re-derived from the member's own wrap only when wrapping
for another member. Every unwrap verifies workspace id and epoch inside the plaintext.

- **Add a known npub** (people and agents): add the member, then `shareTowerPgSyncEncryptionKeys` publishes one
  wrap per retained epoch. The Members tab lists `members_missing_key` with a Share key button; until shared the
  member waits.
- **Rotate**: Members, then Encryption, then Rotate key wraps a fresh key to exactly the current members and
  agents (`rotation_incomplete` otherwise). Removal marks `rotation_required`, so removing a member from the UI
  rotates automatically afterwards; manual Rotate stays as the fallback.
- **Private link** (`createTowerPgSyncEncryptionInvite`): a random secret derives a wrap key and a proof key; the
  server receives only the two public keys and the wraps for epochs `1..current`. The link carries the secret in
  the URL **fragment** plus the (public) Tower host. On load the fragment is read into memory and stripped from the
  address bar; redemption signs a kind 33361 proof, opens each wrap locally, caches the keys and publishes self
  wraps. The secret is never persisted, logged or sent in any path, query, header or body.

## Limitations (explicit, with reasons)

- No live NStack was contacted. Behaviour is verified against the contract, the shared vectors and a fake server
  that stores only ciphertext. A disposable-NStack round trip remains to be run by the backend owner.
- Moves (`/docs|tasks/:id/move`) are refused: the sealed context binds the channel id, so a moved record would stop
  authenticating. Move needs a contract answer (re-seal in the same request).
- Workspace and channel names are neutral; there is no client-only alias yet. Search is unavailable.
- Canvases, artefacts, scheduled work, thread branches, adoption from a message, multipart transfers and
  conversion of existing workspaces are refused by contract. File comments and standalone thread creation have no
  UI producer yet (the routes are allowed by the guard).
- Member names from `profiles` are overlaid on the directory only when the key is present; elsewhere the neutral
  label shows. Display names are not yet shown in every historic surface that read the global actor name.
- An invite link survives only in memory: reloading before choosing Join discards it; ask for a new link.
- Removal protects future content only; a malicious server can withhold or replay ciphertext (contract 5).

## Tests

`tests/sync-encryption-vectors.test.js` (cross-client vectors for every record type and the invite derivation,
byte-for-byte), `-runtime`, `-contract` (downgrade pin, opening every family, guard route table, invite and rotation
round trips between two principals), `-api` (fake NStack, marker scan of every outgoing request, storage seam,
PATCH shapes, downgrade through the transport), `-adapter`, `-records` (comments, threads, docs, files, folders,
legacy byte-identity), `-store` (store orchestration), `-embedded-signer`. Marker `ENC-MARKER-7f3a9c` must never
appear on the wire, in server-side rows, or in blob bytes.
