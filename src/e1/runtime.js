import { signNostrEvent } from '../auth/nostr.js';
import { getE1KeyStore, isE1PilotEnabled } from './gate.js';
import { E1Refusal, unknownWorkspaceStateRefusal } from './errors.js';
import { E1_WORKSPACE_STATES, resolveWorkspaceE1State, sessionIdentityHex } from './workspace-mode.js';

/**
 * E1 content is authored by the real user identity (the session npub and the
 * verified invite recipient), never by the delegated workspace session key used
 * for NIP-98 request auth. Tower must compare M[4] with the resolved user
 * identity. The signer's returned pubkey is re-checked when each event is signed.
 */
export async function getE1Signer({ sessionNpub } = {}) {
  const pubkeyHex = sessionIdentityHex(sessionNpub);
  if (!pubkeyHex) throw new E1Refusal('authority_changed', 'Sign in again to send encrypted items. Your draft has been kept.');
  return {
    pubkeyHex,
    signEvent: (template) => signNostrEvent(template),
  };
}

/**
 * Write mode for a Tower workspace context `{ workspaceId, sessionNpub, workspace }`.
 * Plaintext requires an explicit standard resolution (see workspace-mode.js);
 * an unknown state refuses before any request. Expected encryption is separate
 * from readiness: if the build flag is off, custody is locked or no active key
 * is held, writes refuse with the draft preserved.
 */
export async function resolveE1WriteMode(context = {}, { env, store } = {}) {
  const keys = store || getE1KeyStore();
  const resolved = await resolveWorkspaceE1State(context, { store: keys });
  if (resolved.state === E1_WORKSPACE_STATES.STANDARD) return { encrypted: false };
  if (resolved.state !== E1_WORKSPACE_STATES.ENCRYPTED) throw unknownWorkspaceStateRefusal(resolved.source);
  if (!isE1PilotEnabled(env)) {
    throw new E1Refusal('unsupported_crypto_capability', 'This workspace is encrypted and this version of the app cannot write to it. Your draft has been kept.');
  }
  await keys.ensureIdentity(sessionIdentityHex(context.sessionNpub));
  // Readiness: locked custody, an observed-only workspace, a fenced/paused policy
  // or an absent active key all refuse.
  const status = await keys.status(context.workspaceId).catch(() => ({ state: 'verify_failed' }));
  if (status.state === 'locked') throw new E1Refusal('keyring_locked', 'Unlock this workspace on this device to send. Your draft has been kept.');
  if (status.state === 'fenced') throw new E1Refusal('authority_changed', 'This encrypted workspace is paused until a key holder rotates its key. Your draft has been kept.');
  if (status.state !== 'unlocked') throw new E1Refusal('missing_epoch_key', 'This device cannot write to this encrypted workspace yet. Your draft has been kept.');
  return { encrypted: true, keyring: keys };
}
