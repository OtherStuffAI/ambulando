import { E1_ERROR_CODES } from './sdk.js';

// Local row states for encrypted records. Every non-`decrypted` state renders a
// neutral notice; the server placeholder and ciphertext are never shown as text.
export const E1_ROW_STATES = Object.freeze({
  PENDING: 'pending',
  DECRYPTED: 'decrypted',
  LOCKED: 'locked',
  MISSING_KEY: 'missing_key',
  UNSUPPORTED: 'unsupported',
  VERIFY_FAILED: 'verify_failed',
});

const ROW_STATE_COPY = Object.freeze({
  [E1_ROW_STATES.PENDING]: 'Decrypting…',
  [E1_ROW_STATES.LOCKED]: 'Unlock this workspace on this device to read this.',
  [E1_ROW_STATES.MISSING_KEY]: 'You do not have the key for this item yet. Ask a member to share access.',
  [E1_ROW_STATES.UNSUPPORTED]: 'This item uses a format this app cannot open yet.',
  [E1_ROW_STATES.VERIFY_FAILED]: 'This item could not be verified and has been hidden.',
});

export function e1RowStateNotice(state) {
  return ROW_STATE_COPY[state] || '';
}

/** Refusal raised before any network send. Drafts stay where they are. */
export class E1Refusal extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'E1Refusal';
    this.code = code;
    this.httpStatus = code === E1_ERROR_CODES.INVALID_E1_ENVELOPE || code === E1_ERROR_CODES.PLAINTEXT_WRITE_REJECTED ? 422 : 409;
    this.preserveDraft = true;
    this.details = details;
  }
}

export function unsupportedCapability(what) {
  return new E1Refusal(
    E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY,
    `${what} is not available in encrypted workspaces yet. Your draft has been kept.`,
    { capability: what },
  );
}

/** Plaintext needs an explicit standard resolution; an unresolved workspace sends nothing. */
export function unknownWorkspaceStateRefusal(source = 'unresolved') {
  return new E1Refusal(
    'e1_state_unknown',
    'This workspace\'s security settings have not been confirmed yet, so nothing was sent. Your draft has been kept.',
    { source },
  );
}

export function missingEpochKey(workspaceId, epoch) {
  return new E1Refusal(
    E1_ERROR_CODES.MISSING_EPOCH_KEY,
    'This device does not hold the workspace key. Your draft has been kept.',
    { workspace_id: workspaceId, epoch: String(epoch ?? '') },
  );
}

/** Maps an E1 verification/decryption failure to a row state without leaking details. */
export function rowStateForError(error) {
  const code = error?.code;
  if (code === E1_ERROR_CODES.MISSING_EPOCH_KEY) return E1_ROW_STATES.MISSING_KEY;
  if (code === 'keyring_locked') return E1_ROW_STATES.LOCKED;
  if (code === E1_ERROR_CODES.UNSUPPORTED_CRYPTO_CAPABILITY) return E1_ROW_STATES.UNSUPPORTED;
  return E1_ROW_STATES.VERIFY_FAILED;
}
