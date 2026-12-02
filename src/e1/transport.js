import { unsupportedCapability } from './errors.js';

/**
 * Typed seam for E1 governance transport (Tower namespace `/encryption`).
 * Record content keeps using the existing record routes; only policy, epoch,
 * grant, anchor, proof, instruction and receipt exchange goes through this seam.
 * Server data returned through it is untrusted input to the shared keyring.
 *
 * @typedef {object} E1GovernanceState     Atomic `GET /encryption/state` snapshot
 * @property {object|null} policy_event   Latest signed P (kind 9340, nstack-policy-v1)
 * @property {object[]} epochs            Signed E events ascending (untrusted)
 * @property {object[]} policies          Signed P events ascending (untrusted)
 * @property {string} mode                Server-reported policy mode (advisory only)
 * @property {number} policy_generation   Server-reported generation (advisory only)
 * @property {number} membership_revision CAS input for epoch rolls and grants
 * @property {string[]} current_member_pubkeys Current eligible members (never trust by itself)
 *
 * @typedef {object} E1Transport
 * @property {(workspaceId: string) => Promise<E1GovernanceState>} getState
 * @property {(workspaceId: string, input: { policy_event: object, epoch_event?: object, expected_policy_generation: number, expected_membership_revision?: number }) => Promise<object>} submitPolicy
 * @property {(workspaceId: string, input: { grant_event: object, expected_membership_revision: number, expected_policy_generation?: number }) => Promise<object>} submitGrant
 * @property {(workspaceId: string) => Promise<object[]>} listGrantsForRecipient  The caller's own grants
 * @property {(workspaceId: string, input: { anchor_event: object }) => Promise<object>} submitInviteAnchor
 * @property {(workspaceId: string, anchorEventId: string) => Promise<object>} getInviteAnchor
 * @property {(workspaceId: string, input: { proof_event: object }) => Promise<object>} submitRecipientProof
 * @property {(workspaceId: string, invitationUuid: string) => Promise<object[]>} listRecipientProofs
 * @property {(workspaceId: string, input: { i_event: object, expected_policy_generation: number }) => Promise<object>} submitInstructionResend
 *           Explicit same-author resend over an already-accepted M after a terminal
 *           `instruction_stale` (`POST …/encryption/instructions`). Resolves to the
 *           instruction receipt, including a terminal `instruction_stale` one.
 * @property {(workspaceId: string, operationUuid: string) => Promise<{ content_receipt?: object, instruction_receipt?: object }>} getReceipt
 *           Author-scoped receipt lookup (`GET …/encryption/receipts/:operationUuid`).
 */

const OPERATIONS = Object.freeze([
  'getState', 'submitPolicy', 'submitGrant', 'listGrantsForRecipient', 'submitInviteAnchor',
  'getInviteAnchor', 'submitRecipientProof', 'listRecipientProofs', 'submitInstructionResend',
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
 * Live transport over the tested ENC-03 routes. `api` supplies the signed
 * request functions so this module stays free of transport imports; an
 * operation whose function is not supplied keeps refusing. Every response is
 * untrusted input to the shared keyring, which verifies signatures, pins and
 * lineage before anything changes.
 */
export function createTowerE1Transport(context, api) {
  const options = { baseUrl: context.baseUrl, appNpub: context.appNpub };
  const live = {
    async getState(workspaceId) {
      return api.getTowerPgE1State(workspaceId, options);
    },
    async submitPolicy(workspaceId, body) {
      return api.submitTowerPgE1Policy(workspaceId, body, options);
    },
    async submitGrant(workspaceId, body) {
      return api.submitTowerPgE1Grant(workspaceId, body, options);
    },
    async listGrantsForRecipient(workspaceId) {
      return (await api.listTowerPgE1Grants(workspaceId, { ...options, role: 'recipient' }))?.grants || [];
    },
    async submitInviteAnchor(workspaceId, { anchor_event }) {
      return api.submitTowerPgE1InviteAnchor(workspaceId, { anchor_event }, options);
    },
    async getInviteAnchor(workspaceId, anchorEventId) {
      return (await api.getTowerPgE1InviteAnchor(workspaceId, anchorEventId, options))?.anchor_event || null;
    },
    async submitRecipientProof(workspaceId, { proof_event }) {
      return api.submitTowerPgE1RecipientProof(workspaceId, { proof_event }, options);
    },
    async listRecipientProofs(workspaceId, invitationUuid) {
      return (await api.listTowerPgE1RecipientProofs(workspaceId, { ...options, invitationUuid }))?.recipient_proofs || [];
    },
    async submitInstructionResend(workspaceId, { i_event, expected_policy_generation }) {
      try {
        const result = await api.submitTowerPgE1Instruction(workspaceId, { i_event, expected_policy_generation }, options);
        return result?.instruction || result?.e1_receipts?.instruction || result;
      } catch (error) {
        // A fresh stale I is persisted as terminal and reported with its receipt.
        if (error?.code === 'instruction_stale' && error.payload?.instruction) return error.payload.instruction;
        throw error;
      }
    },
    getReceipt: (workspaceId, operationUuid) => api.getTowerPgE1Receipt(workspaceId, operationUuid, options),
  };
  const required = {
    getState: 'getTowerPgE1State',
    submitPolicy: 'submitTowerPgE1Policy',
    submitGrant: 'submitTowerPgE1Grant',
    listGrantsForRecipient: 'listTowerPgE1Grants',
    submitInviteAnchor: 'submitTowerPgE1InviteAnchor',
    getInviteAnchor: 'getTowerPgE1InviteAnchor',
    submitRecipientProof: 'submitTowerPgE1RecipientProof',
    listRecipientProofs: 'listTowerPgE1RecipientProofs',
    submitInstructionResend: 'submitTowerPgE1Instruction',
    getReceipt: 'getTowerPgE1Receipt',
  };
  const unavailable = createUnavailableE1Transport();
  return Object.freeze(Object.fromEntries(OPERATIONS.map((name) => [
    name,
    typeof api?.[required[name]] === 'function' ? live[name] : unavailable[name],
  ])));
}
