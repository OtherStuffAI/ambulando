import {
  E1_ERROR_CODES,
  computeCapabilitySetDigest,
  decodeBase64Url,
  encodeBase64Url,
  parseEpochManifestEvent,
  parsePolicyManifestEvent,
  randomUuidV4,
  verifyInviteAnchorEvent,
  verifyKeyGrantOuterEvent,
} from './sdk.js';
import { E1Refusal } from './errors.js';
import pilotCapabilities from './pilot-capabilities-v1.json';

// Encrypted-workspace governance for the existing app UI (main thread only).
//
// Every operation runs inside `custody.withGovernance(workspaceId, ...)`, which
// serialises tabs and hands over the realm keyring. Prepared policy changes
// (genesis, roll) follow prepare -> persist -> POST -> commit -> persist: the
// protected candidate is durable before any byte reaches the network, a
// timeout, 5xx or 403 keeps it for an exact retry, and only a definitive fresh
// rejection discards it. Server responses are untrusted input to the keyring.
// Authority is the existing membership ACL: any key holder who may invite can
// share access; there is no separate owner or key-admin role.

/** Canonical pilot capability rows (declarative data shared with the Autopilot runtime). */
export const E1_PILOT_CAPABILITY_ROWS = Object.freeze(pilotCapabilities.rows.map((row) => Object.freeze([...row])));
export const E1_PILOT_CAPABILITY_DIGEST = pilotCapabilities.capability_set_digest;

export const E1_NEUTRAL_SCOPE_NAME = 'Scope 1';
export const E1_NEUTRAL_CHANNEL_NAME = 'general';
const INVITE_TTL_SECONDS = 7 * 24 * 60 * 60;
const INVITE_FRAGMENT_KEY = 'e1-invite';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;

/** Deterministic neutral name, so a retried genesis resends identical bytes. */
export function neutralWorkspaceName(workspaceId) {
  return `ws-${String(workspaceId).replace(/-/g, '').slice(0, 12)}`;
}

function refusal(code, message, details = {}) {
  return new E1Refusal(code, message, details);
}

function requireIdentity(custody, identity) {
  const identityHex = identity?.pubkeyHex;
  if (!HEX64.test(identityHex || '') || custody.currentIdentity() !== identityHex || !custody.isUnlocked()) {
    throw refusal('keyring_locked', 'Unlock encrypted workspaces on this device first.');
  }
  return identityHex;
}

/** Fresh-request rejections that prove the candidate was not accepted (ENC-03 §7). */
function isDefinitiveRejection(error, kind) {
  const status = Number(error?.status);
  const code = String(error?.code || '');
  if (status === 409 && code === 'authority_changed') return true;
  // A genesis 409 record_id_conflict is NOT definitive: an identical retry can race the
  // still-open first insert. It is reconciled from server state instead (see settlePrepared).
  return status === 422 && (code === 'invalid_e1_envelope' || code === 'plaintext_write_rejected');
}

function uncertain(error) {
  return refusal('e1_outcome_unconfirmed', 'The server did not confirm this change. It has been kept on this device and can be retried safely.', {
    status: Number(error?.status) || null,
    code: error?.code || null,
  });
}

/**
 * Posts a persisted prepared change and settles it. Throws a refusal for a
 * definitive rejection (candidate discarded) or an unconfirmed outcome
 * (candidate kept for exact retry).
 */
async function settlePrepared({ custody, keyring, persist, workspaceId, prepared, post, acceptedId, reconcile = null }) {
  let result;
  try {
    result = await post();
  } catch (error) {
    if (isDefinitiveRejection(error, prepared.kind)) {
      await discardCandidate({ custody, keyring, persist, workspaceId, prepared });
      throw refusal(error.code || 'authority_changed', 'The server rejected this change. Nothing was applied; refresh and try again.', { status: error.status });
    }
    if (reconcile && Number(error?.status) === 409 && error?.code === 'record_id_conflict') {
      const outcome = await reconcile().catch(() => 'unknown');
      if (outcome === 'committed') {
        await commitCandidate({ keyring, persist, workspaceId, prepared });
        return { accepted_policy_event_id: prepared.candidate_id, reconciled: true };
      }
      if (outcome === 'different') {
        await discardCandidate({ custody, keyring, persist, workspaceId, prepared });
        throw refusal('record_id_conflict', 'This workspace id is already used by a different workspace. Nothing was applied.', { status: 409 });
      }
    }
    throw uncertain(error);
  }
  if (acceptedId(result) !== prepared.candidate_id) throw uncertain({ code: 'accepted_other_candidate' });
  await commitCandidate({ keyring, persist, workspaceId, prepared });
  return result;
}

async function commitCandidate({ keyring, persist, workspaceId, prepared }) {
  await keyring.commitPreparedPolicyChange({ workspace_uuid: workspaceId, candidate_id: prepared.candidate_id, acceptedPolicyEventId: prepared.candidate_id });
  await persist();
}

async function discardCandidate({ custody, keyring, persist, workspaceId, prepared }) {
  keyring.discardPreparedPolicyChange({ workspace_uuid: workspaceId, candidate_id: prepared.candidate_id });
  await persist();
  // A rejected roll never delivers its grants.
  await custody?.deleteSealed(ROLL_GRANTS, workspaceId, prepared.candidate_id);
}

/** Server-state reconciliation for a genesis candidate: committed, different or unknown. */
function genesisReconciler(getState, workspaceId, prepared) {
  if (typeof getState !== 'function') return null;
  return async () => {
    const state = await getState(workspaceId);
    const first = (state?.policies || [])[0];
    if (!first) return 'unknown';
    return first.id === prepared.candidate_id ? 'committed' : 'different';
  };
}

// --- Durable roll-grant delivery (F1) ----------------------------------------

const ROLL_GRANTS = 'roll-grants';

/** Seals a roll's grant events on this device before its policy is posted. */
async function sealRollGrants(custody, workspaceId, prepared) {
  if (!prepared.grantEvents?.length) return;
  // Re-sealing after a partial delivery is safe: the server replays an exact grant.
  if ((await custody.listSealed(ROLL_GRANTS, workspaceId)).some((entry) => entry.id === prepared.candidate_id)) return;
  await custody.saveSealed(ROLL_GRANTS, workspaceId, prepared.candidate_id, {
    candidate_id: prepared.candidate_id,
    grant_events: [...prepared.grantEvents],
  });
}

/**
 * Posts every sealed, undelivered roll grant whose policy the server has
 * accepted. Idempotent: the server replays an exact grant. A grant for someone
 * who is no longer a member is dropped; other failures stay for the next
 * attempt (retry, sync or rotation). Grants of a still-pending or unknown
 * candidate are left alone.
 */
export async function deliverPendingE1RollGrants({ custody, transport, workspaceId, state = null }) {
  const records = await custody.listSealed(ROLL_GRANTS, workspaceId);
  if (!records.length) return { delivered: [], remaining: [], dropped: [] };
  const snapshot = state || await transport.getState(workspaceId);
  const accepted = new Set((snapshot?.policies || []).map((event) => event?.id));
  const delivered = [];
  const remaining = [];
  const dropped = [];
  for (const { id, value } of records) {
    if (!accepted.has(value.candidate_id)) continue;
    const left = [];
    for (const grantEvent of value.grant_events || []) {
      const recipientPubkey = verifyKeyGrantOuterEvent(grantEvent).recipient_pubkey;
      try {
        await transport.submitGrant(workspaceId, { expected_membership_revision: Number(snapshot.membership_revision), grant_event: grantEvent });
        delivered.push(recipientPubkey);
      } catch (error) {
        if (Number(error?.status) === 403 && error?.code === 'recipient_not_workspace_member') dropped.push(recipientPubkey);
        else {
          left.push(grantEvent);
          remaining.push({ recipientPubkey, code: error?.code || null });
        }
      }
    }
    if (left.length) await custody.saveSealed(ROLL_GRANTS, workspaceId, id, { ...value, grant_events: left });
    else await custody.deleteSealed(ROLL_GRANTS, workspaceId, id);
  }
  return { delivered, remaining, dropped };
}

/** Number of roll grants this device still has to deliver for a workspace. */
export async function countPendingE1RollGrants({ custody, workspaceId }) {
  const records = await custody.listSealed(ROLL_GRANTS, workspaceId);
  return records.reduce((total, { value }) => total + (value.grant_events || []).length, 0);
}

function genesisBody(workspaceId, prepared) {
  return {
    workspace_id: workspaceId,
    name: neutralWorkspaceName(workspaceId),
    description: null,
    initial_scope_name: E1_NEUTRAL_SCOPE_NAME,
    initial_channel_name: E1_NEUTRAL_CHANNEL_NAME,
    epoch_event: prepared.epochEvent,
    policy_event: prepared.policyEvent,
  };
}

/**
 * Creates a brand-new encrypted workspace with a client UUID and a pinned
 * encrypted genesis. Never converts an existing workspace.
 */
export async function createEncryptedWorkspace({ custody, identity, createWorkspace, getState = null, workspaceId = randomUuidV4() }) {
  const identityHex = requireIdentity(custody, identity);
  if (!UUID.test(workspaceId)) throw refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Workspace id must be a UUIDv4');
  // Pinned before anything is signed: this workspace never resolves as plaintext here.
  await custody.markEncryptedExpected(identityHex, workspaceId, 'local_pin');
  const capabilityDigest = await computeCapabilitySetDigest(E1_PILOT_CAPABILITY_ROWS);
  if (capabilityDigest !== E1_PILOT_CAPABILITY_DIGEST) throw refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'Pilot capability rows do not match their recorded digest.');
  return custody.withGovernance(workspaceId, async ({ keyring, persist }) => {
    let prepared = keyring.getPreparedPolicyChange(workspaceId);
    if (!prepared) {
      if (keyring.getWorkspaceStatus(workspaceId).mode !== 'uninitialized') {
        throw refusal(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'This workspace already exists on this device.');
      }
      prepared = await keyring.prepareEncryptedWorkspaceGenesis({
        workspace_uuid: workspaceId, issuerIdentity: identity, capability_set_digest: capabilityDigest, history_grant_mode: 'all_retained',
      });
      await persist();
    }
    if (prepared.kind !== 'genesis') throw refusal(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Another key change is pending for this workspace.');
    const result = await settlePrepared({
      custody, keyring, persist, workspaceId, prepared,
      post: () => createWorkspace(genesisBody(workspaceId, prepared)),
      acceptedId: (response) => response?.accepted_policy_event_id,
      reconcile: genesisReconciler(getState, workspaceId, prepared),
    });
    return { workspaceId, response: result };
  });
}

// --- Invitations -------------------------------------------------------------

/** Out-of-band invite link fragment: never sent to Tower. */
export function encodeE1InviteToken(token) {
  const json = JSON.stringify(['wm-e1-invite', '1', token.tower_base_url || '', token.workspace_id, token.inviter_pubkey,
    token.anchor_event_id, token.epoch_manifest_digest, token.key_commitment, token.invite_secret_b64url]);
  return encodeBase64Url(new TextEncoder().encode(json));
}

// Tower origin: https, or http only on loopback (local pilot). No credentials, path, query or fragment.
function towerBaseUrlAllowed(value) {
  if (value === '') return true;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  return (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))
    && !url.username && !url.password && url.search === '' && url.hash === '' && (url.pathname === '/' || url.pathname === '')
    && value === url.origin;
}

export function decodeE1InviteToken(value) {
  let parsed;
  try {
    const text = String(value || '').trim();
    if (text.length > 2048) throw new Error('too long');
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeBase64Url(text, { fieldName: 'invite' })));
  } catch {
    throw refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'This invite link is not valid.');
  }
  if (!Array.isArray(parsed) || parsed.length !== 9 || parsed[0] !== 'wm-e1-invite' || parsed[1] !== '1' || !parsed.every((v) => typeof v === 'string')) {
    throw refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'This invite link is not valid.');
  }
  const [, , towerBaseUrl, workspaceId, inviterPubkey, anchorEventId, epochManifestDigest, keyCommitment, secret] = parsed;
  if (!UUID.test(workspaceId) || !HEX64.test(inviterPubkey) || !HEX64.test(anchorEventId) || !HEX64.test(epochManifestDigest) || !towerBaseUrlAllowed(towerBaseUrl)) {
    throw refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'This invite link is not valid.');
  }
  try {
    decodeBase64Url(keyCommitment, { exactLength: 32, fieldName: 'key_commitment' });
    decodeBase64Url(secret, { exactLength: 32, fieldName: 'invite_secret' });
  } catch {
    throw refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'This invite link is not valid.');
  }
  return {
    tower_base_url: towerBaseUrl, workspace_id: workspaceId, inviter_pubkey: inviterPubkey, anchor_event_id: anchorEventId,
    epoch_manifest_digest: epochManifestDigest, key_commitment: keyCommitment, invite_secret_b64url: secret,
  };
}

/** Reads `#e1-invite=<token>` from a URL hash, or '' when absent. */
export function inviteTokenFromHash(hash) {
  const params = new URLSearchParams(String(hash || '').replace(/^#/, ''));
  return params.get(INVITE_FRAGMENT_KEY) || '';
}

export function inviteLinkFor(baseHref, token) {
  const url = new URL(baseHref);
  url.hash = `${INVITE_FRAGMENT_KEY}=${encodeE1InviteToken(token)}`;
  return url.href;
}

/**
 * An existing key holder invites a member (already admitted through the
 * existing membership route) to hold the workspace key. The invite secret is
 * sealed on this device before the anchor is posted; the returned token must
 * travel out of band.
 */
export async function createE1Invite({ custody, transport, identity, workspaceId, recipientPubkey, towerBaseUrl = '' }) {
  requireIdentity(custody, identity);
  if (!HEX64.test(recipientPubkey || '')) throw refusal(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'Choose a member to invite.');
  return custody.withGovernance(workspaceId, async ({ keyring }) => {
    const created = await keyring.createInviteAnchorWith({
      workspace_uuid: workspaceId, anchor_mode: 'known_recipient', binding_mode: 'oob_secret_hmac',
      recipient_pubkey: recipientPubkey, ttlSeconds: INVITE_TTL_SECONDS, inviterIdentity: identity,
    });
    const token = {
      tower_base_url: towerBaseUrl,
      workspace_id: workspaceId,
      inviter_pubkey: created.oobToken.inviter_pubkey,
      anchor_event_id: created.oobToken.anchor_event_id,
      epoch_manifest_digest: created.oobToken.epoch_manifest_digest,
      key_commitment: created.oobToken.key_commitment,
      invite_secret_b64url: encodeBase64Url(created.inviteSecret),
    };
    created.inviteSecret.fill(0);
    await custody.saveSealed('invite', workspaceId, created.invitation_uuid, {
      invitation_uuid: created.invitation_uuid, recipient_pubkey: recipientPubkey, anchor_event: created.anchorEvent, token,
    });
    await transport.submitInviteAnchor(workspaceId, { anchor_event: created.anchorEvent });
    return { invitationUuid: created.invitation_uuid, token };
  });
}

/**
 * The invitee opens an invite link. Pins are captured and the workspace is
 * marked encrypted before anything else; the recipient proof is then signed by
 * the invitee's own identity and posted. Access stays locked until a holder
 * confirms and a valid grant is installed.
 */
export async function acceptE1Invite({ custody, transport, identity, token }) {
  const identityHex = requireIdentity(custody, identity);
  const workspaceId = token.workspace_id;
  await custody.markEncryptedExpected(identityHex, workspaceId, 'invite_anchor');
  const anchorEvent = await transport.getInviteAnchor(workspaceId, token.anchor_event_id);
  let anchor;
  try {
    anchor = verifyInviteAnchorEvent(anchorEvent);
  } catch {
    throw refusal(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'This invite could not be verified.');
  }
  if (anchorEvent.id !== token.anchor_event_id || anchor.inviter_pubkey !== token.inviter_pubkey || anchor.workspace_uuid !== workspaceId
    || anchor.epoch_manifest_digest !== token.epoch_manifest_digest || anchor.key_commitment !== token.key_commitment
    || anchor.recipient_pubkey !== identityHex) {
    throw refusal(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'This invite does not match the link you were given, or it is for another account.');
  }
  return custody.withGovernance(workspaceId, async ({ keyring }) => {
    const inviteSecret = decodeBase64Url(token.invite_secret_b64url, { exactLength: 32, fieldName: 'invite_secret' });
    let proofEvent;
    try {
      proofEvent = await keyring.signRecipientProof({ anchorEvent, recipientIdentity: identity, inviteSecret });
    } finally {
      inviteSecret.fill(0);
    }
    await custody.saveSealed('joining', workspaceId, anchor.invitation_uuid, { token, anchor_event: anchorEvent, proof_event: proofEvent });
    await transport.submitRecipientProof(workspaceId, { proof_event: proofEvent });
    return { workspaceId, invitationUuid: anchor.invitation_uuid, state: 'waiting_for_access' };
  });
}

/** Recipient proofs waiting for this holder's deliberate confirmation. */
export async function listPendingE1Access({ custody, transport, identity, workspaceId }) {
  requireIdentity(custody, identity);
  const invites = await custody.listSealed('invite', workspaceId);
  const pending = [];
  for (const { value } of invites) {
    const proofs = await transport.listRecipientProofs(workspaceId, value.invitation_uuid);
    const proof = proofs.find((event) => event?.pubkey === value.recipient_pubkey);
    pending.push({ invitationUuid: value.invitation_uuid, recipientPubkey: value.recipient_pubkey, proofEvent: proof || null });
  }
  return pending;
}

/**
 * The holder confirms the exact recipient and shares the workspace key, with
 * history by default. The consumed challenge is persisted before the grant is
 * posted, so a retry resends the same frozen grant.
 */
export async function confirmE1Access({ custody, transport, identity, workspaceId, invitationUuid, confirmedRecipientPubkey, shareHistory = true }) {
  requireIdentity(custody, identity);
  const invite = (await custody.listSealed('invite', workspaceId)).find((entry) => entry.id === invitationUuid)?.value;
  if (!invite) throw refusal(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'This invitation is not held on this device.');
  if (invite.recipient_pubkey !== confirmedRecipientPubkey) throw refusal(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'The confirmed person is not the invited member.');
  const proofs = await transport.listRecipientProofs(workspaceId, invitationUuid);
  const proofEvent = proofs.find((event) => event?.pubkey === confirmedRecipientPubkey);
  if (!proofEvent) throw refusal(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'The invited member has not opened the invite yet.');
  return custody.withGovernance(workspaceId, async ({ keyring, persist }) => {
    const inviteSecret = decodeBase64Url(invite.token.invite_secret_b64url, { exactLength: 32, fieldName: 'invite_secret' });
    let issued;
    try {
      issued = await keyring.issueInviteKeyGrants({
        workspace_uuid: workspaceId, inviterIdentity: identity, anchorEvent: invite.anchor_event, recipientProofEvent: proofEvent,
        inviteSecret, confirmedRecipientPubkey, historyGrantMode: shareHistory ? 'all_retained' : 'current_only',
      });
    } finally {
      inviteSecret.fill(0);
    }
    await persist();
    const state = await transport.getState(workspaceId);
    for (const grantEvent of issued.grantEvents) {
      await transport.submitGrant(workspaceId, {
        expected_membership_revision: Number(state.membership_revision),
        expected_policy_generation: Number(state.policy_generation),
        grant_event: grantEvent,
      });
    }
    await custody.deleteSealed('invite', workspaceId, invitationUuid);
    return { recipientPubkey: issued.recipient_pubkey, epochs: issued.epochsGranted };
  });
}

// --- Catch-up and verification ---------------------------------------------

function epochEventFor(state, epoch) {
  return (state.epochs || []).find((event) => {
    try {
      return parseEpochManifestEvent(event).epoch === String(epoch);
    } catch {
      return false;
    }
  }) || null;
}

function grantsByReason(grants, workspaceId, identityHex, reason) {
  return (grants || []).filter((event) => {
    try {
      const outer = verifyKeyGrantOuterEvent(event);
      return outer.workspace_uuid === workspaceId && outer.recipient_pubkey === identityHex && outer.grant_reason === reason;
    } catch {
      return false;
    }
  });
}

function grantCoversEpoch(event, epoch) {
  return verifyKeyGrantOuterEvent(event).epoch_entries.some((entry) => entry[0] === String(epoch));
}

/**
 * Brings this device's keyring up to the server's policy chain, verifying
 * every step locally: bootstrap from a held invite (pins captured from the
 * link), roll grants for new epochs, and policy updates on held epochs. A
 * server head behind or beside the local pin is a security failure, never an
 * adoption. Returns the public custody state.
 */
export async function syncE1WorkspaceAccess({ custody, transport, identity, workspaceId }) {
  const identityHex = requireIdentity(custody, identity);
  const state = await transport.getState(workspaceId);
  if (!String(state?.mode || '').startsWith('encrypted')) {
    throw refusal(E1_ERROR_CODES.AUTHORITY_CHANGED, 'The server no longer reports this workspace as encrypted. Nothing was changed on this device.');
  }
  const grants = await transport.listGrantsForRecipient(workspaceId);
  const joining = await custody.listSealed('joining', workspaceId);
  return custody.withGovernance(workspaceId, async ({ keyring, persist }) => {
    let status = keyring.getWorkspaceStatus(workspaceId);
    const policies = [...(state.policies || [])]
      .map((event) => ({ event, parsed: parsePolicyManifestEvent(event) }))
      .filter((entry) => entry.parsed.workspace_uuid === workspaceId)
      .sort((a, b) => Number(a.parsed.generation) - Number(b.parsed.generation));

    if (status.mode === 'uninitialized' && !status.pending_candidate_id) {
      const join = joining.map((entry) => entry.value).find(Boolean);
      if (!join) return { state: 'missing_key', status };
      const anchor = verifyInviteAnchorEvent(join.anchor_event);
      const grant = grantsByReason(grants, workspaceId, identityHex, 'invite')
        .find((event) => verifyKeyGrantOuterEvent(event).invitation_uuid === anchor.invitation_uuid);
      if (!grant) return { state: 'waiting_for_access', status };
      const pinnedPolicy = policies.find((entry) => entry.event.id === anchor.policy_digest);
      if (!pinnedPolicy) throw refusal(E1_ERROR_CODES.RECIPIENT_UNVERIFIED, 'The server did not return the policy this invite was pinned to.');
      await keyring.installKeyGrant({
        grantEvent: grant,
        recipientIdentity: identity,
        expectedRecipientPubkey: identityHex,
        epochEvents: state.epochs || [],
        policyEvent: pinnedPolicy.event,
        trust: {
          kind: 'invite',
          pin: { inviter_pubkey: join.token.inviter_pubkey, anchor_event_id: join.token.anchor_event_id, key_commitment: join.token.key_commitment },
          anchorEvent: join.anchor_event,
          recipientProofEvent: join.proof_event,
        },
      });
      await persist();
      await custody.deleteSealed('joining', workspaceId, anchor.invitation_uuid);
      status = keyring.getWorkspaceStatus(workspaceId);
    }

    const localGeneration = Number(status.policy_generation);
    const serverHead = policies[policies.length - 1];
    if (!serverHead || Number(serverHead.parsed.generation) < localGeneration) {
      throw refusal(E1_ERROR_CODES.STALE_EPOCH, 'The server is behind the workspace state this device has verified. Writes stay paused.', { security_alert: true });
    }
    // A different policy at the verified generation is a fork, never adopted.
    const localHeadId = localPolicyHeadId(keyring, workspaceId);
    const serverAtLocal = policies.find((entry) => Number(entry.parsed.generation) === localGeneration);
    if (localHeadId && serverAtLocal && serverAtLocal.event.id !== localHeadId) {
      throw refusal(E1_ERROR_CODES.INVALID_E1_ENVELOPE, 'The server reports a different key policy than the one this device verified. Writes stay paused.', { security_alert: true });
    }
    for (const { event, parsed } of policies) {
      if (Number(parsed.generation) <= Number(keyring.getWorkspaceStatus(workspaceId).policy_generation)) continue;
      const current = keyring.getWorkspaceStatus(workspaceId);
      const newEpoch = Number(parsed.active_epoch) > current.active_epoch && !current.held_epochs.includes(parsed.active_epoch);
      if (newEpoch) {
        const roll = grantsByReason(grants, workspaceId, identityHex, 'epoch_roll').find((grantEvent) => grantCoversEpoch(grantEvent, parsed.active_epoch));
        if (!roll) {
          await persist();
          return { state: 'waiting_for_key', status: keyring.getWorkspaceStatus(workspaceId) };
        }
        await keyring.installKeyGrant({
          grantEvent: roll, recipientIdentity: identity, expectedRecipientPubkey: identityHex, epochEvents: state.epochs || [], policyEvent: event,
        });
      } else {
        await keyring.verifyAndApplyPolicyUpdate({ workspace_uuid: workspaceId, policyEvent: event, epochEvent: epochEventFor(state, parsed.active_epoch) || undefined });
      }
    }
    await persist();
    // A holder redelivers any roll grants it still owes (F1).
    const delivery = await deliverPendingE1RollGrants({ custody, transport, workspaceId, state });
    return { state: 'current', status: keyring.getWorkspaceStatus(workspaceId), delivery };
  });
}

function localPolicyHeadId(keyring, workspaceId) {
  try {
    return keyring.getActiveEpochInfo(workspaceId).latest_policy_event?.id || '';
  } catch {
    return '';
  }
}

/**
 * Manual key rotation by a holder with the existing manage permission. New
 * keys go only to holders this device verified who are still members; anyone
 * removed keeps what they already decrypted but cannot read future writes.
 */
export async function rotateE1WorkspaceKey({ custody, transport, identity, workspaceId }) {
  requireIdentity(custody, identity);
  const state = await transport.getState(workspaceId);
  return custody.withGovernance(workspaceId, async ({ keyring, persist }) => {
    let prepared = keyring.getPreparedPolicyChange(workspaceId);
    if (!prepared) {
      const members = (state.current_member_pubkeys || []).filter((pubkey) => HEX64.test(pubkey));
      const holders = keyring.getVerifiedHolders(workspaceId);
      const recipients = holders.filter((pubkey) => members.includes(pubkey));
      prepared = await keyring.prepareEpochRotation({
        workspace_uuid: workspaceId,
        issuerIdentity: identity,
        recipientPubkeys: recipients,
        currentMemberPubkeys: members,
        membershipRevision: Number(state.membership_revision),
      });
      await persist();
    }
    if (prepared.kind === 'epoch_roll') await sealRollGrants(custody, workspaceId, prepared);
    if (prepared.kind !== 'epoch_roll') throw refusal(E1_ERROR_CODES.IDEMPOTENCY_CONFLICT, 'Another key change is pending for this workspace.');
    await settlePrepared({
      custody, keyring, persist, workspaceId, prepared,
      post: () => transport.submitPolicy(workspaceId, {
        expected_policy_generation: prepared.base_policy_generation,
        expected_membership_revision: prepared.membership_revision,
        policy_event: prepared.policyEvent,
        epoch_event: prepared.epochEvent,
      }),
      acceptedId: (response) => response?.accepted_policy_event_id,
    });
    const delivery = await deliverPendingE1RollGrants({ custody, transport, workspaceId }).catch(() => null);
    const unshared = delivery ? delivery.remaining : prepared.grantEvents.map((event) => ({ recipientPubkey: verifyKeyGrantOuterEvent(event).recipient_pubkey, code: null }));
    const members = (state.current_member_pubkeys || []).filter((pubkey) => HEX64.test(pubkey));
    const holders = keyring.getVerifiedHolders(workspaceId);
    return {
      status: keyring.getWorkspaceStatus(workspaceId),
      unshared,
      unverifiedMembers: members.filter((pubkey) => !holders.includes(pubkey)),
    };
  });
}

/**
 * Re-posts the exact persisted candidate (genesis or roll) after an unconfirmed
 * outcome, reconciling with server state first, then redelivers any roll grants
 * this device still owes.
 */
export async function retryPendingE1Change({ custody, transport, identity, workspaceId, createWorkspace }) {
  requireIdentity(custody, identity);
  const result = await custody.withGovernance(workspaceId, async ({ keyring, persist }) => {
    const prepared = keyring.getPreparedPolicyChange(workspaceId);
    if (!prepared) return { state: 'none' };
    const getState = (id) => transport.getState(id);
    if (prepared.kind === 'genesis') {
      const reconcile = genesisReconciler(getState, workspaceId, prepared);
      if ((await reconcile().catch(() => 'unknown')) === 'committed') {
        await commitCandidate({ keyring, persist, workspaceId, prepared });
        return { state: 'committed', reconciled: true };
      }
      const response = await settlePrepared({
        custody, keyring, persist, workspaceId, prepared,
        post: () => createWorkspace(genesisBody(workspaceId, prepared)),
        acceptedId: (body) => body?.accepted_policy_event_id,
        reconcile,
      });
      return { state: 'committed', response };
    }
    // A crash between persisting the roll and sealing its grants is closed here.
    await sealRollGrants(custody, workspaceId, prepared);
    // Reconcile first: the server may already hold this exact candidate.
    const serverState = await transport.getState(workspaceId).catch(() => null);
    if (serverState?.policy_event_id === prepared.candidate_id) {
      await commitCandidate({ keyring, persist, workspaceId, prepared });
      return { state: 'committed' };
    }
    await settlePrepared({
      custody, keyring, persist, workspaceId, prepared,
      post: () => transport.submitPolicy(workspaceId, {
        expected_policy_generation: prepared.base_policy_generation,
        ...(prepared.membership_revision === null ? {} : { expected_membership_revision: prepared.membership_revision }),
        policy_event: prepared.policyEvent,
        ...(prepared.epochEvent ? { epoch_event: prepared.epochEvent } : {}),
      }),
      acceptedId: (body) => body?.accepted_policy_event_id,
    });
    return { state: 'committed' };
  });
  const delivery = await deliverPendingE1RollGrants({ custody, transport, workspaceId }).catch(() => null);
  return { ...result, delivery };
}

// --- Rotation preview and current-key reshare (F3) ---------------------------

/**
 * Who a rotation from this device would and would not re-key. Server
 * membership alone never makes someone a recipient: only holders this device
 * verified who are still members receive the new key.
 */
export async function previewE1Rotation({ custody, transport, identity, workspaceId }) {
  const identityHex = requireIdentity(custody, identity);
  const state = await transport.getState(workspaceId);
  const members = (state.current_member_pubkeys || []).filter((pubkey) => HEX64.test(pubkey));
  return custody.withGovernance(workspaceId, async ({ keyring }) => {
    const holders = keyring.getVerifiedHolders(workspaceId);
    return {
      recipients: holders.filter((pubkey) => members.includes(pubkey) && pubkey !== identityHex),
      unverifiedMembers: members.filter((pubkey) => !holders.includes(pubkey)),
      formerHolders: holders.filter((pubkey) => !members.includes(pubkey)),
      membershipRevision: Number(state.membership_revision),
    };
  });
}

/**
 * Deliberately re-shares the CURRENT key with one verified holder who is still
 * a member and missed the latest rotation. Never older keys, never someone this
 * device has not verified.
 */
export async function shareE1CurrentKey({ custody, transport, identity, workspaceId, recipientPubkey }) {
  requireIdentity(custody, identity);
  const state = await transport.getState(workspaceId);
  return custody.withGovernance(workspaceId, async ({ keyring }) => {
    const issued = await keyring.issueEpochRollGrant({
      workspace_uuid: workspaceId,
      issuerIdentity: identity,
      recipientPubkey,
      currentMemberPubkeys: (state.current_member_pubkeys || []).filter((pubkey) => HEX64.test(pubkey)),
      membershipRevision: Number(state.membership_revision),
    });
    await transport.submitGrant(workspaceId, { expected_membership_revision: Number(state.membership_revision), grant_event: issued.grantEvent });
    return { recipientPubkey, epochs: issued.epochs };
  });
}
