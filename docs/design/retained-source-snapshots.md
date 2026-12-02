# Retained source snapshots for private inbox controls

This client implementation is source-only. No production source installation is
pinned in `APPROVED_SOURCE_INSTALLATIONS`; existing profiles remain held. The
current inbox transport and capability verifier still pin profile 2. A future
reviewed installation contract must supply the exact approved manifest version,
digest, source alias and immutable provider descriptor before those pins and the
transport can be updated together. No provider is selected by name guessing or
by inspecting app data. Existing manifests are not modified by this client.

`INBOX_COMPATIBILITY` pins explicit read-profile/storage-identity pairs. Its
production matrix still contains only read2/storage2. `planInboxReadProfile`
prepares legacy1-first discovery and chooses a reviewed pair for the discovered
storage identity; a selected response must then pass the capability verifier.
Draft read2/storage3 and read3/storage3 pairs exist only in injected tests.
Retaining immutable profile2 does not keep old frozen clients available on
storage3: their exact storage2 check correctly holds. Rollout must explicitly
resolve or accept that old-client hold before activation; legacy headerless
clients require separate backend acceptance. No automatic negotiation is
activated by this preparatory helper.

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
20,000 retained rows per file. It publishes the complete set through the existing
worker transaction. Failure retains the prior witnesses and original pending
request bytes while holding freshness. Each witness has a conservative local
30-second lease; expiry requires recapture. Actor, workspace, generation and
profile changes cannot reuse a witness. A per-page process nonce also holds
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
