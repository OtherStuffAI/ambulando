import { generateSecretKey, getPublicKey } from 'nostr-tools';
import { createE1KeyStore, createMemoryLocks } from '../../src/e1/key-store.js';
import { computeCapabilitySetDigest } from '../../src/e1/sdk.js';
import { E1_PILOT_CAPABILITY_ROWS } from '../../src/e1/governance.js';

let counter = 0;

/** A real device custody store (fake IndexedDB, WebCrypto, in-process locks). */
export function makeCustodyStore({ dbName = `e1-custody-${Date.now()}-${counter++}`, ...options } = {}) {
  return createE1KeyStore({ dbName, locks: createMemoryLocks(), BroadcastChannelImpl: null, ...options });
}

/**
 * Custody for `identityHex` holding a workspace created through the shared
 * keyring's genesis (and `rotations` committed manual rolls), exactly as the
 * app does: prepare -> persist -> commit -> persist. Keys never leave the keyring.
 */
export async function makeCustodyWithWorkspace(identityHex, workspaceId, { rotations = 0, issuerSecret = generateSecretKey(), store = makeCustodyStore() } = {}) {
  await store.unlock(identityHex);
  const issuerPubkey = getPublicKey(issuerSecret);
  const capabilityDigest = await computeCapabilitySetDigest(E1_PILOT_CAPABILITY_ROWS);
  await store.withGovernance(workspaceId, async ({ keyring, persist }) => {
    const genesis = await keyring.prepareEncryptedWorkspaceGenesis({
      workspace_uuid: workspaceId, issuerSecretKey: issuerSecret, capability_set_digest: capabilityDigest, history_grant_mode: 'all_retained',
    });
    await persist();
    await keyring.commitPreparedPolicyChange({ workspace_uuid: workspaceId, candidate_id: genesis.candidate_id, acceptedPolicyEventId: genesis.candidate_id });
    await persist();
    for (let i = 0; i < rotations; i += 1) {
      const roll = await keyring.prepareEpochRotation({
        workspace_uuid: workspaceId, issuerSecretKey: issuerSecret, recipientPubkeys: [issuerPubkey], currentMemberPubkeys: [issuerPubkey], membershipRevision: i + 1,
      });
      await persist();
      await keyring.commitPreparedPolicyChange({ workspace_uuid: workspaceId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.candidate_id });
      await persist();
    }
  });
  return store;
}

/** One committed manual roll through the shared keyring (prepare -> persist -> commit -> persist). */
export async function rotateCustody(store, workspaceId, issuerSecret, { membershipRevision = 1 } = {}) {
  const issuerPubkey = getPublicKey(issuerSecret);
  await store.withGovernance(workspaceId, async ({ keyring, persist }) => {
    const roll = await keyring.prepareEpochRotation({
      workspace_uuid: workspaceId, issuerSecretKey: issuerSecret, recipientPubkeys: [issuerPubkey], currentMemberPubkeys: [issuerPubkey], membershipRevision,
    });
    await persist();
    await keyring.commitPreparedPolicyChange({ workspace_uuid: workspaceId, candidate_id: roll.candidate_id, acceptedPolicyEventId: roll.candidate_id });
    await persist();
  });
}

const BACKUP_PASSPHRASE = 'test recovery passphrase';

/**
 * Gives another identity's fresh device the same workspace keys through the
 * supported offline recovery path (passphrase backup), never key injection.
 */
export async function shareCustodyByBackup(source, workspaceId, identityHex, { store = makeCustodyStore() } = {}) {
  const backup = await source.exportRecoveryBackup(workspaceId, BACKUP_PASSPHRASE);
  await store.unlock(identityHex);
  await store.importRecoveryBackup(backup, BACKUP_PASSPHRASE);
  return store;
}

export { BACKUP_PASSPHRASE };
