# Encrypted workspace invite token (`wm-e1-invite` v1)

Out-of-band carrier for an existing E1 invite anchor (IA). It adds no new cryptography or wire event: the pins and the HMAC binding secret are the ones the shared keyring already produces (`createInviteAnchorWith` → `oobToken`, `inviteSecret`) and consumes (`signRecipientProof`, `installKeyGrant` with `trust.kind = 'invite'`). The Flight Deck web pilot produces it. The Autopilot owner control plane consumes it for a bot recipient.

## Transport

- Only in a URL fragment `#e1-invite=<token>` or an explicit copy and paste. The fragment is never sent to Tower.
- Never in a query string, server request, notification, log, chat message, task, document or model input.
- The receiving app captures it once and removes it from the address bar.

## Encoding

`token = base64url_nopad(UTF-8(JSON array))`, at most 2048 characters:

| Index | Field | Rule |
|---|---|---|
| 0 | label | `"wm-e1-invite"` |
| 1 | version | `"1"` |
| 2 | tower_base_url | `""`, or an origin only: `https://host[:port]`, or `http://` on loopback (`127.0.0.1`, `localhost`, `[::1]`) for local pilots. No credentials, path, query or fragment. |
| 3 | workspace_id | UUIDv4 (lowercase) |
| 4 | inviter_pubkey | 64 lowercase hex; must equal IA[4] |
| 5 | anchor_event_id | 64 lowercase hex; must equal the IA event id |
| 6 | epoch_manifest_digest | 64 lowercase hex; must equal IA[9] |
| 7 | key_commitment | base64url (no padding) of exactly 32 bytes; must equal IA[10] |
| 8 | invite_secret | base64url (no padding) of exactly 32 bytes; the `oob_secret_hmac` binding secret |

Every field is a string, the array has exactly 9 entries, and anything else is invalid.

## Recipient obligations

1. Before doing anything else, mark the workspace as expected-encrypted for the recipient identity.
2. Fetch the IA (`GET …/encryption/invite-anchors/:anchorEventId`), then verify its signature and that fields 3–7 match. `recipient_pubkey` must be the recipient's own identity (`known_recipient`).
3. Sign the RP with the recipient's own identity and the invite secret, then post it. The recipient must already be a workspace member (existing membership route).
4. Keep the joining pin sealed on the device. Install the invite grant only through `installKeyGrant`, with the pin and the exact IA and RP. The server's word is never trust.

The holder confirms the exact recipient and issues the grants. History is shared by default.

## Test vector

`tests/fixtures/e1-invite-token-v1.json` holds a synthetic token, its JSON, its encoding and named negatives.
