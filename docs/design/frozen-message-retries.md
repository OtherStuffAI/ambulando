# Frozen message create commands

Ordinary web chat messages and replies persist a local pending row before
transport. Before the first POST, the write adapter freezes the complete compact
JSON command in that row's additive `pg_create_command` field. It includes the
human body, kind-33358 instruction signature, attachments, generic metadata,
thread routing/title and request key. The snapshot is local outbox state, not
shared message metadata or an access grant. No Dexie schema change is needed.

The adapter captures nested metadata before waiting for signing approval. The
snapshot is committed before transport, with one atomic winner for concurrent
preparations of the same command. Failure to persist blocks POST. Account,
workspace, backend, app, channel, body, request key and thread are checked before
replay; account/connection/selection generation and the database connection are
checked again after awaits. The API rechecks both the captured browser authority
and active signing identity after NIP-98 approval, immediately before POST.
Malformed or unknown snapshot versions block delivery and retain recovery.

Manual and reconnect retries read the durable row before its rendered copy and
carry the snapshot through pending-row reconstruction. They send the same JSON
under the same request key, including the original instruction signature. The
existing API creates fresh NIP-98 authorization covering the complete JSON on
each request. Current selection, membership and inherited recipient metadata
cannot replace the captured command. A retry with no metadata stays without it.
Canonical acknowledgement continues through existing identity reconciliation.

Existing failed rows without a snapshot freeze their first attempt made by the
updated adapter. Their previously sent signature/JSON cannot be reconstructed;
this is compatibility with the existing retry path, not retrospective byte
identity. Diagnostics and other direct adapter callers without an ordinary
persisted chat row keep their existing one-shot behavior.

This is a prerequisite of thread artefact Send, not its completion. The web does
not yet capture panel context or hold retained editors through canonical saves
and durable enqueue. The special new-thread draft composer still removes its
optimistic row on failure and retains the composer draft; a later fresh Send is
a new command. Voice notes still use the existing subsequent attachment path.
No claim is made that those flows have a complete frozen durable outbox. Native
whole-thread restoration and live cross-client/agent acceptance remain separate.
