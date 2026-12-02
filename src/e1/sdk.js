// Single import seam for the vendored shared NStack workspace-encryption-e1 SDK.
// Web code imports E1 primitives only from here so the vendored copy can be
// replaced by a published shared package without touching call sites. All
// cryptography (AEAD, HKDF, digests, signature verification) stays in the SDK.
export {
  E1_ERROR_CODES,
  E1_PROTOCOLS,
  E1Error,
  buildInstructionManifestJ,
  buildWriteManifestJ,
  canonicalizeInstructionRecipients,
  canonicalizeNotifyPubkeys,
  computeCapabilitySetDigest,
  computeKeyCommitment,
  constantTimeStringEqual,
  decodeBase64Url,
  decryptE1Content,
  encodeBase64Url,
  encodeJ,
  encryptE1Content,
  extractVisibleAgentMentionPubkeys,
  headerToJ,
  npubToCanonicalHex,
  parseE1Container,
  parseEpochManifestEvent,
  parseInstructionEvent,
  parsePolicyManifestEvent,
  parseRecipientProofEvent,
  randomUuidV4,
  sha256Hex,
  verifyE1EventEnvelope,
  verifyInstructionEvent,
  verifyInviteAnchorEvent,
  verifyKeyGrantOuterEvent,
  verifyWriteManifestEvent,
} from './vendor/workspace-e1.ts';
// Shared key custody (ENC-02). Key bytes never leave this class: web code seals,
// opens and runs governance through its typed methods only.
export { E1WorkspaceKeyring } from './vendor/workspace-e1-keyring.ts';
