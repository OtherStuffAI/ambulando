# Shared thread attachment browsing on web

Status: unaccepted work in progress. Source is retained for review; browser
acceptance is incomplete. The feature fixture failed during IndexedDB seeding
before any top-icon interaction. Its reactive seed must be serialized safely,
and successful viewer navigation/back plus phone/desktop interaction still need
verification. Passing focused checks do not establish delivered UI behavior.

Established threads expose a top Artefacts icon at every attachment count.
The collapsible list reads the thread and available source labels from Dexie
through a scoped liveQuery. Cached data renders while a bounded canonical thread
metadata read runs through the sync service. It does not load the transcript,
all workspace documents, or source bodies to populate the list.

The application-owned `ambulando_thread_artefacts` v1 membership matches the
Android/Mac contract: at most 32 canonical Doc/File UUID identities, strict fields,
case-normalized IDs and deduplication. Missing membership and initialized empty
membership are distinct in the reader. Neither becomes an inferred list of links
from messages. Unknown formats hide the list and explain the incompatibility.
This browser never writes membership, so it cannot initialize or resurrect it.

The metadata read validates thread, workspace, channel and row version before
an existing authority-checked hydration transaction accepts it. Existing newer
rows and canonical deletion markers win. Independent transcript coverage is
preserved only when its lineage still matches. The existing detached-Doc hold
consumer observes membership removals in that same persistence transaction.
There is no new shared schema, catalogue or endpoint.

The list reports cached, refreshing, confirmed, deferred, offline and failed
states. Confirmation describes the accepted metadata read, not source access or
agent receipt. Later local versions require fresh confirmation. Refresh failures
preserve cached membership; unreadable or retired local rows are not displayed.
Backend, app, actor, workspace, database instance and source visit fence both
observation and completion. Closing, navigation and sync disposal unsubscribe;
late responses cannot select or populate a different visit. Each browser visit
uses its own sync coalescing key, so a closed visit cannot own a reopen's read.

Opening uses the existing guarded internal-reference route and source viewers,
including their local draft preservation and unavailable/denied handling. Thread
membership grants no source access and does not select a historical revision or
add Send context. Source labels use only readable local metadata; missing labels
show distinct numbered type labels. The browser does not mount editors or add shared
Add/Remove controls. Opening a source uses existing navigation rather than a
retained thread editor workspace.

Retained editors, shared membership mutation, historical pins/viewports, canonical
save-before-Send/exact panel capture and complete voice delivery remain separate
parity work. Existing frozen retries and composer recovery are unchanged.
The browser spec is intended to exercise actual app/template interaction with
synthetic local stores and metadata responses; its current setup failure prevents
that acceptance claim. They do not establish live independent-client ACLs,
source saving or agent-context receipt.
