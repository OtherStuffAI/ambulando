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
first two typed entries against Android core app-schema resources as well.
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

| Client | Source compatibility | Rehearsal coverage |
| --- | --- | --- |
| Web | inbox-protocol.js admits generic read 2 on storage 2 or provider 3 only | Vitest negotiation and queue tests, real discovery held on 5 and test storage. No browser run |
| Android | InboxProfiles.kt has the same generic pairs. Typed packages include 3 and 4 | Compared both manifests and edges. No Android runtime |
| Mac | Shared AppDataRelease.swift generic pairs as above. Typed packages include 3, 4 and 5 | Package inputs exercised in PostgreSQL. No Mac app run |
| iPhone | Same shared AmbulandoCore sources. Target inclusion and installed build require verification | No simulator or device run |

Server projection support alone cannot admit a client. Keep the original
scope, profile, mutation ID and exact request bytes on uncertain retries.
Hold unsafe or unverified responses. Native AppDataClient retains its legacy
discovery result only on explicit 409 unsupported_read_profile. Never fall
back on unsafe_read_profile. Rehearse each client's offline queue and reconnect
against exact approved pairs before changing admission.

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
