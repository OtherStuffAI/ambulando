import { unsupportedCapability } from './errors.js';

/**
 * Typed seam for E1 governance transport (planned Tower namespace
 * `/encryption`). Record content keeps using the existing record routes; only
 * policy/epoch/grant/anchor/proof/revision exchange goes through this seam.
 *
 * No live implementation exists yet: the backend endpoints, allowlists and
 * error bodies are unconfirmed (ENC-03 paused), so every call refuses with
 * `unsupported_crypto_capability` rather than guessing a route. Server data
 * returned through this seam is untrusted input to the shared keyring.
 *
 * @typedef {object} E1GovernanceState
 * @property {object|null} policy_event   Latest signed P (kind 9340, nstack-policy-v1)
 * @property {object[]} epoch_events      Signed E events (candidate chain, untrusted)
 * @property {string} mode                Server-reported policy mode (advisory only)
 * @property {number} policy_generation   Server-reported generation (advisory only)
 *
 * @typedef {object} E1Transport
 * @property {(workspaceId: string) => Promise<E1GovernanceState>} getState
 * @property {(workspaceId: string, input: { policy_event: object, epoch_event?: object, expected_policy_generation: number }) => Promise<object>} submitPolicy
 * @property {(workspaceId: string, input: { grant_events: object[] }) => Promise<object>} submitGrants
 * @property {(workspaceId: string, recipientPubkeyHex: string) => Promise<object[]>} listGrantsForRecipient
 * @property {(workspaceId: string, input: { anchor_event: object }) => Promise<object>} submitInviteAnchor
 * @property {(workspaceId: string, anchorEventId: string) => Promise<object>} getInviteAnchor
 * @property {(workspaceId: string, input: { proof_event: object }) => Promise<object>} submitRecipientProof
 * @property {(workspaceId: string, invitationUuid: string) => Promise<object[]>} listRecipientProofs
 * @property {(workspaceId: string, family: string, recordId: string) => Promise<object[]>} listRecordRevisions
 * @property {(workspaceId: string, input: { i_event: object }) => Promise<object>} submitInstructionResend
 *           Explicit same-author resend over an already-accepted M after a terminal
 *           `instruction_stale` (`POST …/encryption/instructions`). Resolves to the
 *           instruction receipt, including a terminal `instruction_stale` one.
 * @property {(workspaceId: string, operationUuid: string) => Promise<{ content_receipt?: object, instruction_receipt?: object }>} getReceipt
 *           Author-scoped receipt lookup (`GET …/encryption/receipts/:operationUuid`).
 */

const OPERATIONS = Object.freeze([
  'getState', 'submitPolicy', 'submitGrants', 'listGrantsForRecipient', 'submitInviteAnchor',
  'getInviteAnchor', 'submitRecipientProof', 'listRecipientProofs', 'listRecordRevisions', 'submitInstructionResend',
  'getReceipt',
]);

/** @returns {E1Transport} */
export function createUnavailableE1Transport() {
  return Object.freeze(Object.fromEntries(OPERATIONS.map((name) => [name, async () => {
    throw unsupportedCapability('Encrypted workspace setup');
  }])));
}

export const E1_TRANSPORT_OPERATIONS = OPERATIONS;

/**
 * Live transport for the ENC-03 content routes the web pilot uses: instruction
 * resend and author-scoped receipt lookup. Governance operations keep refusing
 * until the shared keyring adapter (ENC-02) is reviewed. `api` supplies the
 * signed request functions so this module stays free of transport imports.
 */
export function createTowerE1Transport(context, api) {
  const options = { baseUrl: context.baseUrl, appNpub: context.appNpub };
  return Object.freeze({
    ...createUnavailableE1Transport(),
    async submitInstructionResend(workspaceId, { i_event }) {
      try {
        const result = await api.submitTowerPgE1Instruction(workspaceId, { i_event }, options);
        return result?.instruction || result?.e1_receipts?.instruction || result;
      } catch (error) {
        // A fresh stale I is persisted as terminal and reported with its receipt.
        if (error?.code === 'instruction_stale' && error.payload?.instruction) return error.payload.instruction;
        throw error;
      }
    },
    getReceipt: (workspaceId, operationUuid) => api.getTowerPgE1Receipt(workspaceId, operationUuid, options),
  });
}
