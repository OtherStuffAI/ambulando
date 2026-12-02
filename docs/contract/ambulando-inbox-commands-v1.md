# App-owned inbox commands v1

This correction moves new private inbox decisions into Ambulando. It preserves
canonical App Data IDs, actor keys, partitions, receipts, manifests 1/2 and legacy
readers. The deployed typed bridge is frozen compatibility. This is client source
for review, not activation or a claim that the full inbox feature is delivered.

`src/app-data/inbox-commands.js` is the language-neutral planner specification.
`tests/fixtures/app-data/inbox-commands.v1.json` freezes 12 command cases; SHA256
`f4046bd99e442f0f3c65f4c2edbe036f8c58bace2918e2b29251505bd8d2c9e5`.
Kotlin/Swift implementations replay the same JSON rather than inventing rules.
The separate join fixture covers presentation, not commands.

## Command and concurrency contract

Input: fresh canonical raw v5 row (or absence), resource type/UUID, authorized
scope/channel, observed source activity, observed inbox token, intent and mutation
ID. Counters and row versions use canonical unsigned decimal strings in signed
64-bit range. Rounded JSON numbers are rejected; only the bounded manifest int
`inbox_version` is emitted as a number. New IDs use the existing SHA256 natural
key (`resource_view_state`, type, UUID); existing canonical IDs are preserved.
Files select `file_resource_view_states`; other types select `resource_view_states`.

- Dismiss stores max(existing dismissal, observed activity), preserving view and
  override. Restore clears only dismissal.
- Unread stores observed activity as an override and clears dismissal. It never
  lowers viewed activity.
- View advances max(old view, observed), clears override only when observed
  covers it, even if view is unchanged. It preserves dismissal.
- Increment inbox token only if dismissal/override changes. A watermark-only
  advance preserves it. A no-op writes nothing and creates no receipt/token bump.
- A stale observed inbox token conflicts for every intent. An unrelated row-CAS
  change can replan the original observed intent after rereading the canonical
  row, with a fresh mutation ID and preserving newer fields. A changed inbox
  token never silently replays an obsolete decision. Natural-key insertion
  races reread the same key, including explicit unique-constraint rejections.
- Save serialized request bytes before transport. A lost response/relaunch
  retries those original bytes and ID. Only explicit rejected CAS/insert races
  permit rebase. Revocation/profile errors retain the pending request.

PATCH sends changed columns only. Future fields and unrelated state survive.
Owner-only rows can be forged by their owner, including future or source-invalid
private decisions. Client source checks are useful UX validation, not server
reference integrity. These rows confer no source access, other-actor authority,
global badges or notification suppression. Strict transactional source assertions
are not supplied by owner_only and are not claimed here.

## Reads, joins and recovery

Every new request explicitly selects read profile2 and verifies its exact digest
`a1372dc90a9ed00d504ca2f10c523891851beab08f3e412bf9bdfad08464c2bf`,
verified storage identity and both active actor-owned bindings. Unknown profile,
binding drift or unavailable authority fails closed. No typed inbox write fallback
exists. Profile1/headerless behavior and unactivated typed clients remain supported
by their existing compatibility path; this correction performs no migration.

The existing TowerSyncService owns network recovery and the generic journal. Its
materialization worker commits raw rows, cursor and pending state atomically in
Dexie, partitioned by backend/app/workspace/actor. A failed or oversized snapshot
retains cache and queue; reset starts a fresh snapshot without deleting requests.
Tombstones retain local version fences against late receipts. Existing SSE is an
invalidation hint; generic polling uses the existing owner's cadence even with
SSE connected because generic writes do not emit typed resource events.

The UI joins only onto independently authorized current local source projections;
private rows alone never produce cards. Source absence/revocation/archive is
neutral. Five-day/scope filtering and stable ordering use source event time,
never private state updated_at or arrival time. Invalid/future source dates fail
closed. Dismissed cards remain recoverable within that source window; newer
activity resurfaces. Unread is the existing attention watermark comparison OR
any non-null override (matching the deployed projection), not an override bound
comparison. Legacy watermark-only clients intentionally preserve unknown override
fields: their views may leave a newer-client override unread until a compatible
view clears it. This existing mixed-version limitation is explicit.

## File recovery hold

Current comments GET excludes tombstones and replies below deleted roots, and
paginates by creation rather than revision. Record sync includes files but not
file-comment/file-version families. Comment outbox events invalidate the file but
omit comment/cascaded reply revisions and carry the unchanged file row version.
Thus these reads cannot reconstruct retained monotonic file/comment activity on
cold start/reconnect. Counting live comments, arrival-time clocks or reusing the
new SQL sum endpoint would hide the architecture gap. File controls remain held;
planner file-partition vectors do not establish source feasibility.

Two independent app namespaces in the SAME disposable workspace must prove generic
CAS/receipts/evolution/sync/isolation on an unchanged image. A historical recovery
extension additionally needs both consumers to show the actual missing retained
revision input, then prove bounded immutable snapshot/catch-up, current source ACL,
revocation mid-page, exact counters and incomplete-history failures. Ordinary
current-state sync deliberately omits deleted rows from cold snapshots; this is
not evidence of a second journal or a broken ordinary sync protocol.

A possible reusable extension is an explicitly negotiated bounded immutable
single-table tombstone/revision snapshot over app-declared indexed filters and
current policies, using existing snapshot limits and actor/app/profile/access-bound
cursors. No SQL, arbitrary plugins, app names, sums or counter resolvers belong in
the engine. This is a proposal only. It does not expose existing legacy comments:
a controlled read-only source provider or separately reviewed adoption is still
required, with preserved source identity/history/ACLs and no new write authority.
No such provider/function registration seam is established by the current contract.

## Acceptance status

Local planner/reducer/retry tests are evidence for client logic only. Real signer,
two-device, source revoke/recovery, file activity and complete Home/Deck/Activity
parity remain release acceptance. Web has bounded generic controls on existing
Deck cards; Home and Deck use the same projection and command controls; full file parity remains explicitly incomplete. Do not
publish this source checkpoint as the full approved feature.
