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
and durable enqueue. The new-thread composer now retains its failed row and frozen command. Its
request ID stays associated with the original draft. A single workspace-bound
transaction inserts a first draft or adopts the existing row; a second composer
cannot overwrite it. Send retries only an unchanged body, title, attachments,
mentions and audio draft snapshot. Changed drafts remain editable and receive a
recovery notice, without posting or inventing a new request key. Existing rows
without the new local marker fail closed. Canonical client-record aliases block
recreating an already acknowledged request even after reconciliation.

New-thread rows are excluded from automatic reconnect retries because their
composer remains editable. The existing failed-message Resend action sends the
identified original command and preserves the current composer. After reload,
that durable failed row can still be retried. The separate composer now has a
local recovery journal described below. Newer current or saved composer edits made during transport are not
cleared when the original message is accepted. No destructive discard or resend
as a new command flow is introduced.

Voice notes still use the subsequent attachment path; replaying the text command
does not recover a missing voice upload. No complete frozen voice outbox is
claimed. Native
whole-thread restoration and live cross-client/agent acceptance remain separate.


## New-thread composer recovery

Dexie version 49 adds the local-only `chat_composer_drafts` journal. It is not a
sync family and survives sync-state resets. Its key includes database, backend,
app, workspace, signed-in actor and composer destination. Text, title, selected
mentions and request identity recover when reopening Create thread after reload.
Captured writes serialize and compare revisions, so stale windows cannot replace
another window's saved draft. Late restores cannot overwrite live typing or a
changed account/database/generation. Storage failures retain the open composer
and report the missing local save. Closing the modal does not cancel its queued
write; accepted-send cleanup only removes the matching original snapshot.

Uploaded file and completed voice references can recover without copying File
objects, recorder bytes or Blob URLs. Journal format 2 retains a completed voice
upload's draft/storage identity, title, audio MIME type, duration, byte count,
known encryption metadata and pending transcription intent. It validates this
shape both before persistence and on recovery; incomplete or corrupt media becomes
an explicit failed-attachment placeholder that blocks Send until removed and
reattached. Format 1 missing-voice placeholders remain missing: the client never
guesses an uploaded reference from them. Older clients reject format 2 rather
than silently sending an unsupported recovered draft. Unknown formats retain the
saved row and report that recovery is unavailable.

Raw/unuploaded files and recordings are not stored in this journal.
Existing pasted-text byte recovery can replace its matching placeholder. These
markers never claim an upload succeeded. Frozen message commands remain separate
and unchanged; attachment snapshots whose transient fields differ after recovery
may require the original failed message's Resend action. This is not a complete
voice outbox or cross-device composer sync. A tab closed before IndexedDB commits
cannot guarantee recovery of its final keystroke.


A normal unchanged recovered Send uses the existing subsequent audio-note
materialization against the accepted message/thread IDs. It does not re-upload
the recording. This is local draft recovery, not a frozen audio command or atomic
message-plus-audio outbox. If newer composer edits win after text acceptance, the
existing Send path can return before audio materialization; retained recordings
remain pending in that draft. Audio upload/materialization failures, interrupted
post-message work and live multi-client acceptance remain separate limitations.
