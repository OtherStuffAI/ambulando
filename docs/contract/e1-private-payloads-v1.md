# Ambulando E1 Private Payloads v1

- **Status:** Pilot draft for the isolated web pilot (ENC-05). Not frozen.
- **Wire contract:** NStack `workspace-encryption-e1`. This document only fixes
  the plaintext bytes inside an E1 container. It does not change the wire.
- **Authoritative module:** `src/e1/payloads.js` (`PAYLOAD_CODECS`, `PAYLOAD_KEYS`)
- **Fixtures:** `tests/fixtures/e1-private-payloads-v1.json` (synthetic)

NStack stores only ciphertext. It cannot translate or repair these payloads. Every
reader and writer (web, Autopilot hydration and replies) must produce and accept
exactly these shapes.

## Encoding

- The payload is UTF-8 JSON produced by `JSON.stringify` of an object whose keys
  appear in the order listed below. There is no whitespace.
- Every key is required. `v` is the number `1`. `family` must match the E1
  header family.
- Readers refuse any other version, family, missing key or extra key. A refused
  row is shown as unsupported. There is no partial render and no parse
  fallback.
- `mentions` holds structured mentions `{ "type", "npub", "label" }`. `type` is
  `agent` or `person`. `npub` is canonical bech32.
- `metadata` holds arbitrary app metadata that is private by default. It is
  always an object.

## Families

| Family | Header `purpose` | Keys, in order |
|---|---|---|
| `message` | `record` (inline) | `v`, `family`, `body`, `mentions`, `thread_title`, `metadata` |
| `task` | `record` (inline) | `v`, `family`, `title`, `description`, `priority`, `mentions`, `metadata` |
| `document` | `doc-body` (binary) | `v`, `family`, `title`, `body`, `mentions`, `metadata` |

### Field notes

- **message.body:** the exact Markdown text the user wrote. Visible agent tags
  use `@[label](mention:agent:<npub>)`.
- **message.thread_title:** the thread title chosen for a thread root. Otherwise
  `""`.
- **task.metadata:** the existing task metadata object (`board_order`, `tags`,
  `parent_task_id`, `scheduled_for`, `assigned_to_npub`, links, `flow_*`,
  `mentions`).
  - `scheduled_for` is a date field. It is not a scheduled execution.
- **document.body:** the existing stored document format serialized as a
  string: `{"format":"document_content_v1","content_model":{...}}`.
  - Readers require this format. Raw text is refused.
  - The title is inside the same container, so documents have no clear title
    and no summary.

## Clear request fields (reviewed routing only)

Requests to the existing record routes may carry only these fields beside `e1`.
The list is enforced by `assertClearFieldsOnly`.

| Family | Clear fields |
|---|---|
| `message` | `thread_id` or `create_thread` |
| `task` | structural `state` |
| `document` | `lease_token` (updates) |

Every family also carries NStack's concurrency fences (ENC-03 contract §4): the
required `expected_policy_generation` and the optional
`expected_membership_revision`. These are integers and never carry content.
Idempotency (`operation_uuid`) and compare-and-set (`previous_revision_id`,
`base_row_version`) are bound inside the signed write manifest, so
`client_request_id`, `row_version` and `base_*` are not sent as clear fields.

Mentions (`{ type, npub, label }`) are validated identically on encode and
decode: `type` is `agent` or `person`, and `npub` must be canonical bech32. An
invalid entry refuses the write or makes the payload unsupported; it is never
silently dropped. The payload format is unchanged; both sides now enforce its
existing canonical-npub rule.

These are not sent as clear fields until the server allowlist confirms them:

- priority
- assignee details
- titles
- summaries
- mentions
- attachments
- any other metadata

## Addressing

- **Human mentions:** routed only through the signed manifest's label-free
  `notify_pubkeys` (M[10]).
- **Agent instructions:** same-author `explicit_mention` I events.
  - The SDK's built-in check scans the whole UTF-8 payload for a visible
    canonical tag.
  - A receiver's `verifyAddressing` callback must also confirm two things: the
    tag is in `body` (not in `metadata`, `thread_title` or a label), and it
    matches an `agent` entry in `mentions`.
