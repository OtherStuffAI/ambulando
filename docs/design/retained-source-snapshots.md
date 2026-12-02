# Retained source snapshots for private inbox controls

This client implementation is source-only. No production source installation is
pinned in `APPROVED_SOURCE_INSTALLATIONS`; file source controls remain held. The
inbox network owner discovers storage through legacy profile1, selects only an
explicit read/storage pair, and verifies the selected capabilities before sync.
`TowerSyncService` accepts app-owned constructor `inboxConfiguration` containing
`compatibility` and `approvedSourceInstallations`; isolated fixtures may inject
these ports. Production retains read2 on exact storage2 or reviewed storage3,
with an EMPTY source list; read3 is still injected only.
No discovery response can enroll a profile or provider. Unknown pairs hold.

All selected requests (capabilities, query, row, sync, mutation and source) use
the reviewed read header. Durable attempts freeze that exact pair and file
provider selection alongside their serialized request. A changed pair/provider
holds the attempt except immutable read2 across the exact reviewed storage2→3
upgrade. Backend read-profile verification preserves every old column/policy,
and its receipt hash excludes storage version. That retry retains the original
profile metadata, serialized bytes and mutation ID. Unsupported pending requests
remain visible for compatibility review without suspending other valid actions. File intent
also retains its source selection before attempt preparation. Existing legacy
presentation fallback is unchanged; no typed write fallback is added.

Retaining immutable profile2 does not keep old frozen clients available on
storage3: their exact storage2 check correctly holds. Rollout must explicitly
resolve or accept that old-client hold before activation; legacy headerless
clients require separate backend acceptance. This compatibility build explicitly
accepts read2/storage3; older strict-storage2 clients still need an upgrade.
Read3/storage3 remains injected only and enrolls no production source provider.

The generic source contract is a signed POST to
`/api/v5/workspaces/{workspace}/apps/{app}/sources/{alias}/snapshot`, with the
approved profile header and `{parent_id, limit, after?}`. The network owner is
the existing TowerSyncService inbox family. Source hints, reconnect and its
existing recovery cadence invalidate file freshness and perform full recapture;
there is no additional poller, source counter, SQL request or typed inbox route.

`source-snapshot.js` accumulates pages only under one opaque head. The head is a
capture nonce, never a journal cursor. Every page must declare
`complete_retained` and `full_recapture`; only a final complete page with null
continuation returns a witness. Row identity is `(source_role, source_id)`;
parent and child UUIDs may collide across relations. Positive decimal revisions
must fit signed64. The app sums the parent revision and every retained child
revision, including deletion and cascade tombstones, using bigint and rejecting
sum overflow. It preserves the rows with the completed witness.

The owner captures only independently authorized current-scope file cards in
the existing five-day window, bounded to 200 files, 100 pages per file and
20,000 retained rows per file. It publishes each completed witness through the existing
worker transaction. File-specific failure retains that file’s prior witness and
original pending bytes while holding only that file; other files and tasks can
continue. Profile, actor and workspace boundary failures hold the affected family. Each witness has a conservative local
30-second wall-clock and monotonic lease; expiry requires recapture. Actor, workspace, generation and
profile changes cannot reuse a witness. A source-hint epoch fences an in-flight capture or final file send. A per-page process nonce also holds
persisted witnesses on cold start until recapture. A denied, incomplete, expired,
schema-changed or resource-limited response cannot create partial exactness.

File metadata, ACL, scope and activity time continue to come from existing file
cards and independently authorized file reads. Canonical identity is the File
record ID (`record_id`), never its storage-object ID. A snapshot supplies only
the revision witness. Fresh file cards join the same Home/Deck personal
dismiss/Undo/unread/view projection and command planner as other resources.
Commands retain the originally observed token and inbox version; the network
owner rechecks source authority and recaptures before sending. File witnesses
never populate channel/global attention badges. Old profiles retain file cards
without private controls.

Pure fixtures cover pagination, role collisions, retained tombstones, exact
integer bounds, error/limit holds, context and profile changes, durable retry
preservation, and file command/join parity with the unchanged native vectors.
These tests do not establish installed endpoint availability, production ACL
acceptance, live signer behavior, native two-device acceptance or publication.
