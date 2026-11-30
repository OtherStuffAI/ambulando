# Ambulando App Data declarations v1

Ambulando owns the application schema for its data on NStack App Data. NStack
owns identity, authorization, namespace isolation, storage and the generic
persistence/sync guarantees (`tower/docs/contract/app-data-v5.md`, pinned at tower
`76e9762`). This lane is **source-only**: nothing here is wired to a running client,
and no family is live until backend provisioning, a copy rehearsal and the per-family
writer fence exist (lead integration gate). It is not a full migration; exact status below.

## Where things live

| Path | Role |
|---|---|
| `src/app-data/declarations.js` | Source of truth: per-family tables, policy, columns, activation, typed-record link, gap ids. |
| `src/app-data/compile.js` | Compiles declarations into the release manifest (activated families only) and the candidate manifest (everything declared). |
| `src/app-data/grammar.js` | Local mirror of the v5.2 manifest grammar, value validation and additive-evolution check. |
| `src/app-data/mapping.js` | Typed Flight Deck PG record <-> generic row codecs, deterministic row keys, feed source normalisation. |
| `src/app-data/transport.js` | Pure `{method, path, body}` builders and response parsers: rows, query, sync, atomic batch, capabilities, routing. Signing stays in the existing NIP-98 transport. |
| `src/app-data/commands.js` | App semantics as mutation plans: pin, view watermark, scope order, feed subscribe/remove and item flags. |
| `src/app-data/inventory.js` | All 23 record families plus Ambulando typed surfaces, disposition and the gap registry. |
| `src/app-data/generated/*.json` | Pinned manifests for provisioning and native clients. Regenerate with `bun scripts/app-data-manifest.mjs` (`--check` verifies). |

Native clients read the generated JSON and the mapping rules below; they must not
invent table shapes. Change declarations, regenerate, bump `MANIFEST_VERSION`, and keep
every release an additive successor.

## Pinned manifests

| Artefact | Staged? | Content |
|---|---|---|
| `generated/ambulando-app-data.release.v5.2.json` | **yes** | `resource_view_states` only (manifest version 1). |
| `generated/ambulando-app-data.candidate.v5.2.json` | never | Activated + held + stage-2 families, for grammar acceptance and review. |

`checksum` in each artefact is sha-256 over the canonical (sorted-key) manifest. It is the
same value NStack reports as `manifest_sha256` from `GET .../capabilities`; clients compare it
before routing a family generically. Both artefacts are accepted by tower's own
`validateManifest` (`NSTACK_TOWER_REPO=<checkout> bun run test tests/app-data-manifest.test.js`
runs that check; it is skipped when the variable is unset).

## Activation

**Activated (generic, in the release manifest): `resource_view_state`.** Typed rows keep
`created_at` and the owner, so a provenance-preserving import is truthful. The watermark is
a server-enforced `monotonic: increase` bigint.

**Held (declared and tested, not in the release manifest, stay typed): `personal_pin`,
`scope_order`, `feed_subscription`, `feed_item_state`.** Their typed rows carry no original
`created_at` (pins, scope orders, feed state). `importRows` refuses missing provenance and a
copy must not invent dates or authors, so these remain on the typed routes until an explicit,
truthful provenance model is approved (gap G11). Native Mac/Android support pins and scope orders
generically in code, but they route a family generically only when `/capabilities` lists it.
The feed pair uses the new engine-enforced actor-scoped foreign key
(`subscription_id -> feed_subscriptions`); removal is child-tombstone-first in one atomic batch.

**Stage 2 drafts (7), typed-compat (9), NStack authority (2).** Drafts (`task`, `task_comment`,
`task_assignment`, `thread`, `message`, `doc_comment`, `file_folder`) compile in the candidate
manifest with metadata as bounded opaque JSON text (no open-JSON profile) but are not activated:
scope is container-derived (G4), storage references (G6) and composite keys (G7) remain.
`doc`, `file`, `audio_note`, `daily_note`, `personal_wapp`, `autopilot_connection`,
`workspace_agent`, `context_component`, `context_reference` stay typed. `scope` and `channel`
(and grants/actors) remain platform authority.

## Transport rules clients must follow

* Gate: only activated families are addressable against the release manifest
  (`family_not_activated`). `ctx.candidate = true` is the rehearsal switch.
* `GET .../capabilities` is read-only. `parseCapabilitiesResponse` separates `404 not_installed`,
  neutral `404 unavailable`, and `503` (`transient`). `routeFromCapabilities` returns:
  `generic` only when slug, manifest version and sha-256 equal the pinned artefact and the table is
  `active` and `verified`; `typed` only for an unactivated family, or `not_installed` for a family that
  never held generic rows; otherwise `blocked`. **A transient, neutral, mismatching or not-ready answer
  never produces typed writes.**
* Batch: `batchRequest` is 1-100 operations, one per `(table,key)`, all-or-nothing, one receipt. A 409
  conflict reports `failed_index` and rolls back everything.
* Snapshot ceiling: `413 snapshot_limit` is terminal and keeps the local cache; operators raise the ceiling.
* Server rules answer non-retryable 409/422: `monotonic_violation`, `invalid_transition`, `foreign_key_in_use`,
  `foreign_key_unavailable`, `counter_overflow`, `duplicate_batch_key`.

## Mapping rules

* Row ids: copied typed rows keep their typed uuid; rows without an id, and rows created by a client, use
  `NEW_ROW_KEYS` (sha-256 derived, uuid-shaped, actor-scoped by `key_scope`).
* `row_version` and bigint columns are decimal **strings** on the wire; typed rows keep a safe-integer
  `row_version`. Values beyond 2^53 never pass through numbers.
* `actor_id`, `reader_actor_id`, `viewer_actor_id` are `created_by_actor_id`. Typed timestamps such as
  `updated_at` are server-derived in generic rows.
* Concurrency strengthens from typed last-write-wins to CAS: a 409 returns the current row; clients recover
  from it and do not silently rebase.
* A 404 `unavailable` is neutral. Replay of a mutation id whose row is no longer readable returns
  `unavailable: true` without payload.
* Sync pages reset (`access_changed`/`reset_required`): drop the generic cache for this workspace, restart from a snapshot.

## Gap registry (status against tower 76e9762)

G1 channel permission aliases: landed. G2 owner_or_grant: landed; workspace-member read/manager write open.
G3 open JSON: worked around with bounded opaque text; queryable metadata and cross-column checks open.
G4 server `now`/`counter`: landed; container-derived scope and cross-family counters open.
G5 transitions, monotonic, atomic batch: landed; worker-only policy open. G6 storage references: open.
G7 actor->actor FKs: landed; composite, cascade and mixed references open. G8 actor key scope: landed.
G9 provenance-preserving release import: landed. G10 scope containers: open.
G11 (Ambulando) unknown original provenance for pins, scope orders and feed state.

## Remaining gates (not done)

* Lead integration gate: per selected family one canonical write fence/adapter and sync-family suppression of the
  typed rows; real backend provisioning (operator installer, approved manifest) and copy rehearsal with `importRows`.
* Any browser/native reader of generic rows: `src/app-data` is not imported by the app, there is no UI change and
  no Dexie table for generic rows.
* Real-runtime acceptance: codecs are tested against typed fixtures and documented response shapes, not a live v5 server.
* Held, draft and typed-compat families as listed above.
