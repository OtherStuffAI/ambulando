# Workspace sync encryption v1 (web client)

Status: implemented for messages and tasks; docs, comments, reactions, files library, canvases, artefacts,
search and App Data writes fail closed (see Limitations). Contract of record:
`wm/tower` `docs/contract/workspace-sync-encryption-v1.md` plus
`fixtures/workspace-sync-encryption-v1-vectors.json` (copied verbatim to
`tests/fixtures/workspace-sync-encryption-v1-vectors.json`). This client does not change the contract and
does not touch `workspace-encryption-e1`.

## Model in one paragraph

A workspace is sync-encrypted only if `GET /workspaces/:id/sync-encryption` says `enabled`; encryption is chosen
once, at creation (`createTowerPgSyncEncryptedWorkspace`). Absent/404 state means plaintext legacy and every
legacy code path is byte-identical. One random 32-byte AES-256-GCM key exists per epoch, NIP-44-wrapped to each
member npub (people and agents). Private fields are sealed before any request is built and opened before data
reaches Dexie. NStack keeps structure (ids, links, membership, ACLs, row versions, mention recipients,
attachment object ids, sizes, timing).

## Where it lives

| Concern | File |
| --- | --- |
| Pure primitives: envelope, AAD, AES-GCM, blob container, key wrap, canonical digest | `src/crypto/sync-encryption.js` |
| Secure key cache (non-extractable `CryptoKey` only, IndexedDB `flightdeck-sync-enc-keys-v1`, per viewer npub) | `src/sync-encryption-keystore.js` |
| Status, key resolution, sealing, request guard, payload opener | `src/sync-encryption-runtime.js` |
| Transport hooks: module-level `fetch` guard, `json()` opener, state/keys/rotate/create/upload/download routes | `src/api.js` |
| Sealing at the write seam (messages, tasks), frozen sealed commands | `src/pg-write-adapter.js` |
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
- In an encrypted workspace a non-GET request must be a sealed route with an exact field allowlist
  (messages), a sealed docs/tasks route with no plaintext content fields, neutral storage preparation, key
  publication, or a short structural allowlist (members add/remove, edit leases, record-sync, view states,
  notifications, moves, task state/assignments, deletes, thread archive, neutral-name scope/channel create).
  Everything else raises `unsupported_crypto_capability` before any I/O. Plaintext content fields raise
  `plaintext_write_rejected`. `/search` is refused.
- Missing key for an epoch: the read or write waits (`SyncKeyUnavailableError`), the sync cursor does not
  advance past it, and a state refresh (3 s cooldown) is attempted. Ciphertext and `[encrypted]` are never
  stored as content. An envelope that fails authentication with a key present is replaced by a neutral
  `[unreadable encrypted record]` marker (so one corrupt row cannot stall sync forever).
- `rotation_required` blocks sealing (`encryption_rotation_required`); stale epochs refresh and re-seal.
- Blobs: storage prepare must be exactly `{file_name:"nstack-sync.bin", content_type:"application/octet-stream",
  size_bytes}`; an object prepared for an encrypted workspace refuses non-`NSSYNC1` bytes; generic downloads
  of an `NSSYNC1` container refuse and point to the workspace-aware download.

## Keys

`K(e)` is generated with the browser CSPRNG, imported as a non-extractable `CryptoKey`, and the raw bytes are
zeroed. Only `CryptoKey` objects are cached (memory and IndexedDB, so workers share them); the store rejects
extractable keys. Raw bytes are re-derived from the member's own wrap only when wrapping for another member
(`buildKeyWraps`, `prepareRotation`). Every unwrap verifies the workspace id and epoch inside the plaintext.
`clearSyncEncryptionKeys` removes a viewer's cache on sign-out.

## Sealed messages and the frozen command

Messages are sealed once when the pending command is frozen (`pg_create_command`), with a client-allocated
UUIDv4 `id`; retries replay the identical envelope and id. The instruction signature signs
`nstack-sync-v1:<sha256(canonical envelope)>`. Thread titles cannot be set (rejected by contract) and mention
labels live in the sealed plaintext; only `{type,npub}` travel in clear. Edits re-seal at the current epoch
and send `{enc, expected_row_version, message_signature}`.

## Limitations (explicit, with reasons)

- Backend routes were still being built by the backend worker when this was written. Only the contract and
  reference crypto existed. The response shape for sealed docs and tasks (envelope at `metadata.sync_enc`, as
  documented for messages) and the structural field set for task/doc writes are assumptions to confirm against
  the OpenAPI document and a live local NStack. No live service was contacted.
- Docs are not writable from this client in an encrypted workspace: the document UI stores rich content as a
  storage object with hashes and edit leases, which the contract's `{title, body}` doc shape does not cover.
  Reading docs written by other clients is supported (title, `summary`=body). Storage preparation from the doc
  UI is refused by the guard, which fails closed.
- Composer and Files attachments in an encrypted workspace are refused (their storage preparation carries real file
  names and MIME types) until the composer is wired to `uploadTowerPgSyncEncryptedFile`. Non-workspace
  `/api/v4/storage/*` is user-level storage, not workspace content; it is not guarded by workspace status.
- Channel/scope names must be neutral in an encrypted workspace; other names are refused client-side.
- Large-record chunks are opened generically after reassembly; the record-sync record shape for sealed
  records is unverified.
- No UI to create an encrypted workspace, add members, or rotate yet; the API functions
  (`createTowerPgSyncEncryptedWorkspace`, `publishTowerPgSyncEncryptionKeys`, `rotateTowerPgSyncEncryption`,
  `uploadTowerPgSyncEncryptedFile`, `downloadTowerPgSyncEncryptedFile`) are the integration surface.
- Removal protects future content only; a malicious server can withhold or replay ciphertext (contract 5).

## Tests

`tests/sync-encryption-vectors.test.js` (cross-client vectors, byte-for-byte), `-runtime`, `-api` (fake NStack,
marker scan of every outgoing request), `-adapter`, `-embedded-signer`. Marker `ENC-MARKER-7f3a9c` must never
appear on the wire, in server-side rows, or in blob bytes.
