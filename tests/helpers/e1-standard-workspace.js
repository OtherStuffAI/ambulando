import { beforeEach } from 'vitest';
import { generateSecretKey, getPublicKey, nip19 } from 'nostr-tools';
import { configureE1RequestGate } from '../../src/e1/request-gate.js';

// Capability list served by current (pre-E1) Tower workspace summaries/descriptors:
// a positive legacy-standard statement for the real E1 resolver and request gate.
const LEGACY_STANDARD_CAPABILITIES = Object.freeze(['pg_chat', 'pg_tasks', 'pg_workspace_sync']);

/**
 * API-level suites call src/api.js directly without an app store. This wires the
 * real central gate so every workspace they touch resolves through the real
 * resolver as an explicitly stated standard workspace (no resolver mock).
 */
export function installLegacyStandardWorkspaceGate() {
  const sessionNpub = nip19.npubEncode(getPublicKey(generateSecretKey()));
  beforeEach(() => {
    configureE1RequestGate({
      activeContext: () => null,
      contextFor: (workspaceId) => ({ workspaceId, sessionNpub, workspace: { capabilities: [...LEGACY_STANDARD_CAPABILITIES] } }),
    });
  });
}
