# Channel Routines upgrade rehearsal

Use `channelRoutinesDeclaration(base)` from `src/app-data/routines-channel.js`
only for offline schema work. It verifies the complete canonical digest of
shipped storage 5, clones all fourteen tables and verb aliases, retains legacy
read 1 and returns no version. It does not participate in client discovery,
release generation or provisioning. The core [storage 3 draft](routines-app-data.md)
has different authority and must stay separate.

## Reproduce

Use PostgreSQL 16 tools on PATH and a dependency-ready Tower source tree at
`9a0795ef438b96b66af82e9fd381b4a294a5b7fd`. From Sol run

```sh
export NSTACK_TOWER_REPO=/path/to/tower
bun run test tests/routines-channel.test.js tests/routines-manifest.test.js tests/app-data-manifest.test.js tests/inbox-profile-negotiation.test.js tests/app-data-inbox-sync.test.js
bun --no-env-file scripts/test-routines-channel.mjs
```

Pass the historical provider stage JSON as the optional first argument to
also check its exact digest and grammar rejection. The script creates a
password-protected loopback cluster, checks its data directory and removes
it after shutdown. It calls the real service beneath HTTP authentication.
The contiguous test number is computed only in memory for that cluster.
It reserves no slot. The broker's approved capabilities cannot establish
which versions are staged. Before any release decision, obtain a separately
authorized workspace/app inventory of staged versions and hashes, recheck
active identity and review compatibility and exact manifest approval.

## Lineage and client boundaries

The first two inputs are Sol's existing v5.2 and v5.3 releases. The isolated
JSON fixtures preserve manifest, checksum, version and install edge from
AmbulandoCore TypedInbox Resources and ChiefOfStaff Resources. Match the
three typed entries against Android core app-schema resources as well.
Never regenerate these fixtures from the proposed builder.

| Storage | Canonical SHA-256 | Projection at storage 5 and after the addition |
| --- | --- | --- |
| 1 | `2aa33c758776e0cbf3c77a102ea17495b07646085f37901ce30e0a67aec9fe91` | Headerless and explicit |
| 2 | `a1372dc90a9ed00d504ca2f10c523891851beab08f3e412bf9bdfad08464c2bf` | Explicit |
| 3 | `45e24eefaab6f24fc589305d70531112219c2b22a18248d0bbec7d05f65900ab` | Typed Inbox |
| 4 | `68a182d539eebf124b346edcf2c269afe5c083d63c6e982bd5ed6177f9809ea5` | Unsafe after cos_corrections.kind expansion, including receipts |
| 5 | `088ba18c34087c594741212f2fc410a7da47decceb75d54f10b76b9ed7837abd` | Typed Chief of Staff |

Two other storage 3 histories must remain distinguishable. The provider
draft `835d0fa72e64f168213251594d6dfe12c0a6b0e94b7f4a9290cda34617adadbc`
contains source_providers outside Tower's grammar. Sol v5.4
`20134c7c260698fca28a896c02b8bcec4ddf3822cf72a770b947c078945b98dc`
uses core resource.manage and collides with typed Inbox.

## Offline consumer checks

With a dependency-ready NStack checkout at `6f32008`, run from Sol

```sh
NSTACK_TOWER_REPO=/path/to/tower bun --no-env-file scripts/test-routines-consumers.mjs
```

The script calls Tower’s `verifyReadProfile` on both manifests. Reads 2, 3
and 5 preserve the old columns and policies. Read 4 fails even for an
uncertain mutation with a prior receipt. Never retry it under header 5.
For numbered storage 5 the script also exercises `requireReadPair`.
The draft fingerprint covers only the unnumbered declaration. Its local
label cannot be used in wire capabilities or an approval.

| Client | Exact storage 5 | Minimum change for the successor |
| --- | --- | --- |
| Web | Generic Inbox read 2 is held. Production allows storage 2 and provider 3 only. No typed 3 or 5 route in this adapter. | The runtime accepts reviewed fixture pairs through `compatibility` and separate directed `retryEdges` for 2→5 and 5→successor. A pair alone never enables either transition. Review final production pairs and edges independently. |
| Android | `InboxProfiles` allows read 2 on 2, provider or typed 3, 4 and 5. Typed Inbox resolves 5 through Chief of Staff’s successor map to 3. Chief of Staff bundles 4 and 5 and selects 5. | Extend generic pairs and both typed resolvers separately from schema confirmation. Keep 3 and 5 as read headers. Fix confirmation and retry defects below. |
| Mac | Shared `AppDataCompatibility` allows the same read 2 storage identities. `TypedInboxRuntime` supplies the Chief of Staff successor map for 3. Chief of Staff selects 5. | Extend the Swift pair list, Inbox successor map and Chief of Staff read resolution. Verify Mac queue recovery. |
| iPhone | Same shared Swift path when both packages are included. | Apply shared changes and independently verify target resources, workspace switches and offline reconnect on iPhone. |

Android and Swift typed installers check readiness and bindings on the
selected response. Recheck the exact read and storage identities and verified
profile there too. Discard stale discovery after scope changes. Android
generic verification also needs to bind the selected pair to discovery,
since another allowed storage identity may share the same header.
Swift legacy fallback is limited to explicit 409 unsupported_read_profile.
Never fall back on unsafe_read_profile.

Android `RoutinesSchema.staged()` hashes one base checksum when nothing is
staged. Tower `stagedManifests` uses UNION ALL for latest and approved, so
equal heads contribute the same checksum twice. Correct the empty-stage
vector before first confirmation. Both Android
`ChiefOfStaffAPI.kt` and Swift `ChiefOfStaffService.swift` rebuild corrections
from current cohort state and accept an existing ID or row on conflict.
Compare the original payload and scope before reporting success. Explicitly
hold unsafe profiles and mutation ID reuse before conflict reconciliation.

Android `GenericInboxWrites` re-verifies the saved profile and Swift
`AppDataWrites` suspends a frozen plan on a header change. Neither guard
alone proves a typed correction can survive a lost reply.

The script uses Sol’s runtime admission and frozen request checks with
consumer-specific bindings for reads 2, 3 and 5. Typed bodies are opaque.
Run `bun run test tests/inbox-read2-storage3.test.js` for the generic sync
path through fake IndexedDB, including a lost reply, close/reopen, reconnect,
scope mismatch and two separately reviewed edges. The offline Playwright
spec `tests/e2e/inbox-read2-storage3.spec.cjs` bundles current sync source
into the existing built shell and verifies the five-to-draft retry across
a browser reload. It intercepts requests locally. With an existing dist,
set PLAYWRIGHT_BASE_URL to a loopback origin to skip starting a server.

Discovery and selected
capabilities must describe the same storage. A generation change cancels
in-flight work but does not invalidate a scoped request after restart.
Pre-fingerprint attempts rely on the original Dexie partition and matching
command, plan and request. No typed UI, native binary, HTTP or receipt
lookup is exercised by these checks.

Before signing, verify inventory and final digests, then prove each client
retains pending work across restart, disconnect and workspace switches.
Replay only reviewed forward edges with the original origin, account, app,
workspace, method, path, body and read identity. Test unsafe receipt rejection
on the target server revision. A schema confirmation alone enables none of
these consumer paths.

## Review and execution boundary

Channel writers can author drafts. Review the immutable edition ID and its
complete closed JSON payload, including the logical version ID and number,
assigned installation, schedule behavior, inputs, outputs, step graph,
permissions, trigger configuration and executable text. Empty function source
represents a step without code. The entire snapshot must fit 65,536 bytes.
Keep secrets out of channel-readable data. Reject oversized definitions.
Treat JSON strings as exact content. Never resolve mutable code at execution.

The decision's version_id refers to the edition row. Its payload_sha256 is
the server-checked digest of that snapshot. A manager grants a different
actor authority in one workspace, app, channel and family. The reviewer must
retain read access and cannot approve their own edition. Withdrawal uses
the original actor and CAS while assigned. Revocation preserves history.
Any changed input requires a new edition and decision.

A run's approval_id references a decision. Foreign keys alone cannot enforce
agreement between the draft, run, device and edition. Keep execution disabled.
Future work must validate UUIDs, graph semantics, nonempty steps, configuration
and permission bounds, then atomically verify the exact edition, live decision
and live assignment at execution. Require revocable installation proof on
claim, renewal and completion, server expiry, fencing on reassignment,
cancellation and retry, and reconciliation of interrupted side effects.
No automatic failover. Above 8 MiB require resumable multipart upload with
producer and lease fencing, ownership and access checks, size and digest
verification, atomic publication and abandoned upload cleanup. Exercise
signed transport, real object storage and device recovery separately.
