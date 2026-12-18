import vectors from '../fixtures/workspace-sync-encryption-v1-vectors.json';
import {
  hexToBytes, rawSecretNip44, randomWorkspaceKeyBytes, wrapWorkspaceKey,
} from '../../src/crypto/sync-encryption.js';
import { configureSyncEncryption, resetSyncEncryptionForTests } from '../../src/sync-encryption-runtime.js';
import { createMemoryKeyStore } from '../../src/sync-encryption-keystore.js';

export const WS = vectors.workspace_id;
export const CHANNEL = vectors.channel_id;
export const ALICE = { npub: vectors.alice.npub, secret: hexToBytes(vectors.alice.secret_key_hex) };
export const BOB = { npub: vectors.bob.npub, secret: hexToBytes(vectors.bob.secret_key_hex) };
export const MARKER = 'ENC-MARKER-7f3a9c';

/** Build a server-side view of an encrypted workspace: the wrapped keys each member can fetch. */
export async function makeWorkspaceState({ epochs = [1], members = [ALICE, BOB], wrapper = ALICE } = {}) {
  const keyBytes = new Map();
  const wraps = new Map(); // npub -> [{epoch, wrapper_npub, wrapped_key}]
  for (const epoch of epochs) {
    const raw = randomWorkspaceKeyBytes();
    keyBytes.set(epoch, raw);
    for (const member of members) {
      const { encrypt } = rawSecretNip44(wrapper.secret);
      const wrapped_key = await wrapWorkspaceKey({ encrypt, recipientNpub: member.npub, workspaceId: WS, epoch, keyBytes: raw });
      if (!wraps.has(member.npub)) wraps.set(member.npub, []);
      wraps.get(member.npub).push({ epoch, wrapper_npub: wrapper.npub, wrapped_key, created_at: '2026-12-18T00:00:00Z' });
    }
  }
  return { keyBytes, wraps, epoch: Math.max(...epochs) };
}

export function stateFor(world, viewer, overrides = {}) {
  return {
    enabled: true, protocol: 'nstack-sync-v1', epoch: world.epoch, rotation_required: false,
    members_missing_key: [], my_keys: world.wraps.get(viewer.npub) || [], ...overrides,
  };
}

export function configureViewer(viewer, fetchState) {
  resetSyncEncryptionForTests();
  const nip = rawSecretNip44(viewer.secret);
  configureSyncEncryption({
    fetchState, viewerNpub: () => viewer.npub, store: createMemoryKeyStore(),
    nip44Encrypt: async (npub, text) => nip.encrypt(npubHex(npub), text),
    nip44Decrypt: async (npub, payload) => nip.decrypt(npubHex(npub), payload),
    now: () => Date.now(),
  });
}

import { npubToHex } from '../../src/crypto/sync-encryption.js';
const npubHex = (npub) => npubToHex(npub);
