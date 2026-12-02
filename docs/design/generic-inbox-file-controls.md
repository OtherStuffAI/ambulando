# Generic inbox: read profiles and file controls

Flight Deck owns the private Home/Deck inbox state through the generic app-data
v5 contract. The inbox network owner is the existing TowerSyncService
`generic-inbox` family. It discovers storage through legacy profile1, selects an
explicit read/storage pair from `INBOX_COMPATIBILITY`, and verifies the selected
capabilities before any sync or write. `TowerSyncService` accepts an app-owned
constructor `inboxConfiguration.compatibility` for isolated fixtures; production
keeps read2 on exact storage2 or reviewed storage3, and read3 stays injected only.
Discovery can never enroll a profile. An unknown storage digest holds before any
selected request.

Every selected request uses the reviewed read header. A durable attempt freezes
its serialized request, mutation ID and read/storage pair. A changed pair holds
that attempt (kept visible for compatibility review, without suspending other
actions), except immutable read2 across the reviewed storage2 to storage3 upgrade,
which retries the original bytes and ID. Conflicts use the generic CAS: reread
the canonical row, rebase only on an explicit rejection with a new mutation ID.

## File token

Files use the same private controls as threads, tasks and documents. The common
file token is the CURRENT File `row_version` (a positive decimal, signed64):

- `fileInboxToken` (`inbox-commands.js`) is the single validator.
- A Deck file card carries `file_record_id` and `file_row_version` (the File
  record's `version`). It joins the shared projection with that token, so
  dismiss/restore/unread/view use `planInboxCommand` unchanged.
- A file edit or new revision advances `row_version`, which resurfaces a
  dismissed card. Comment-only activity does not change it and never resets
  state.
- The network owner re-reads the File (`readAuthorizedInboxSource`, ordinary
  authorized read), takes `row_version` as the source token, holds a command whose
  observed token is ahead of it, and records the OBSERVED token otherwise.
- A missing or unavailable file holds only that command. Authentication, authority
  and profile failures suspend the owner pass as for every other resource.
- A card without a valid current token renders with no private controls.

There is no source-snapshot endpoint, installation pin, lease, file-history
reader or typed write fallback. Android and macOS apply the same token and
comparisons. Stored state from earlier builds (`fileSources` and similar) is
ignored and not deleted.
