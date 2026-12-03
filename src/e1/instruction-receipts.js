import { getTowerPgE1Receipt } from '../api.js';
import { getWorkspaceDb } from '../db.js';
import { resolveTowerPgWorkspaceContext } from '../pg-workspace-context.js';
import { explicitMentionRecipients } from './content.js';
import { verifyWriteManifestEvent } from './sdk.js';
import { readWithheldInstruction, withheldInstructionState } from './withheld-instructions.js';
import { isE1WorkspaceExpectedSync, sessionIdentityHex } from './workspace-mode.js';

const INSTRUCTION_STATES = Object.freeze({ admitted: 'admitted', instruction_stale: 'stale' });

/**
 * Restores the author's agent-instruction outcome on resynced encrypted
 * messages. Synced rows do not echo the instruction receipt, so the decrypt
 * pass marks the author's own agent-addressing revisions `e1_instruction_lookup:
 * 'pending'`; this asks NStack's author-scoped receipt store
 * (`GET …/encryption/receipts/:operationUuid`, keyed by M's signed
 * operation_uuid) once per revision. Main thread only (needs signed requests);
 * a no-op unless the selected workspace is expected to be encrypted.
 *
 * The receipt is advisory display state. A resend re-verifies the author, M
 * and the current policy generation, and NStack admits it only after a
 * terminal `instruction_stale`.
 */
export async function reconcileE1InstructionReceipts(store, { limit = 20, getReceipt = null, db = null } = {}) {
  const context = resolveTowerPgWorkspaceContext(store);
  const readerHex = sessionIdentityHex(context.sessionNpub);
  if (!context.workspaceId || !readerHex || !isE1WorkspaceExpectedSync(context.workspaceId)) return 0;
  const workspaceDb = db || getWorkspaceDb();
  const lookup = getReceipt || ((operationUuid) => getTowerPgE1Receipt(context.workspaceId, operationUuid, { baseUrl: context.baseUrl, appNpub: context.appNpub }));
  const rows = await workspaceDb.chat_messages
    .filter((row) => row?.pg_workspace_id === context.workspaceId && row.e1_instruction_lookup === 'pending'
      && row.e1_state === 'decrypted' && row.e1_reader === readerHex)
    .limit(limit)
    .toArray();
  let resolved = 0;
  for (const row of rows) {
    const mEvent = row.pg_e1?.m_event;
    let manifest;
    try {
      manifest = verifyWriteManifestEvent(mEvent);
    } catch {
      continue;
    }
    if (manifest.author_pubkey !== readerHex) continue;
    let receipt;
    try {
      receipt = await lookup(manifest.operation_uuid);
    } catch (error) {
      // No receipt for this operation: nothing to show. Other failures retry on the next pass.
      if (Number(error?.status) !== 404) continue;
      receipt = null;
    }
    const content = receipt?.content_receipt;
    const instruction = content?.m_event_id === mEvent.id ? receipt?.instruction_receipt : null;
    const state = instruction && instruction.m_event_id === mEvent.id ? INSTRUCTION_STATES[instruction.status] : null;
    // No server instruction for this M: an instruction this device deliberately held back
    // (after a key change) is shown as such, never as a server outcome.
    const withheld = state || content?.m_event_id !== mEvent.id ? null : await readWithheldInstruction(workspaceDb, {
      workspaceId: context.workspaceId, recordId: row.record_id, mEventId: mEvent.id, authorPubkey: readerHex,
    });
    const patch = {
      e1_instruction_lookup: null,
      e1_instruction: state ? {
        state,
        instruction_uuid: String(instruction.instruction_uuid || ''),
        i_event_id: String(instruction.i_event_id || ''),
        recipients: explicitMentionRecipients(row.body),
      } : withheldInstructionState(withheld),
    };
    await workspaceDb.transaction('rw', workspaceDb.chat_messages, async () => {
      const current = await workspaceDb.chat_messages.get(row.record_id);
      if (current?.pg_e1?.m_event?.id !== mEvent.id || current.e1_instruction_lookup !== 'pending') return;
      await workspaceDb.chat_messages.update(row.record_id, patch);
    });
    resolved += 1;
  }
  return resolved;
}
