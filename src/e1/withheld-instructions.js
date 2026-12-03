// Local-only record of an agent instruction this device deliberately did NOT
// send. After the workspace key changed while a message waited to send, the
// message content is re-sealed and delivered without its instruction; asking the
// agent again is an explicit author action. This is never a server state: Tower
// has no instruction for the message, so it is kept distinct from a server
// `instruction_stale` receipt. Stored in the workspace `sync_state` table (no
// key material, no plaintext) because synced rows are replaced on refresh.

const PREFIX = 'e1-withheld-instruction:';

export function withheldInstructionKey(recordId) {
  return `${PREFIX}${String(recordId || '').trim()}`;
}

/**
 * Binds the record to the exact frozen message command (call inside the
 * transaction that freezes it). A command for a different M replaces it: the
 * earlier M was definitely not accepted, or it would have been adopted.
 */
export async function recordWithheldInstruction(db, { workspaceId, command }) {
  const local = command?.e1;
  if (!local?.instruction_withheld) return null;
  const mEvent = JSON.parse(command.json).e1.m_event;
  const key = withheldInstructionKey(local.record_uuid);
  const existing = (await db.sync_state.get(key))?.value;
  if (existing?.m_event_id === mEvent.id) return existing;
  const value = {
    workspace_id: workspaceId,
    record_id: local.record_uuid,
    m_event_id: mEvent.id,
    author_pubkey: mEvent.pubkey,
    recipients: local.recipients,
    reason: 'workspace_key_changed',
    i_event: null,
    created_at: new Date().toISOString(),
  };
  await db.sync_state.put({ key, value });
  return value;
}

/** The withheld record for exactly this accepted M by this author, or null. */
export async function readWithheldInstruction(db, { workspaceId, recordId, mEventId, authorPubkey }) {
  const value = (await db.sync_state.get(withheldInstructionKey(recordId)))?.value;
  if (!value || value.workspace_id !== workspaceId || value.record_id !== recordId
    || value.m_event_id !== mEventId || value.author_pubkey !== authorPubkey) return null;
  return value;
}

/** Local row state for a withheld instruction; `state: 'withheld'` is never a server receipt. */
export function withheldInstructionState(value) {
  if (!value) return null;
  return {
    state: 'withheld',
    m_event_id: value.m_event_id,
    recipients: value.recipients,
    ...(value.i_event ? { pending_i_event_id: value.i_event.id } : {}),
  };
}

/**
 * Persists the explicitly requested initial I before transmission. Stores it
 * only if the record is unchanged and still has no I; returns the winning I so
 * every retry sends identical bytes.
 */
export async function attachWithheldInstruction(db, { recordId, mEventId, iEvent }) {
  return db.transaction('rw', db.sync_state, async () => {
    const key = withheldInstructionKey(recordId);
    const value = (await db.sync_state.get(key))?.value;
    if (!value || value.m_event_id !== mEventId) throw new Error('This message changed before the agent could be asked. Refresh and try again.');
    if (value.i_event) return value.i_event;
    await db.sync_state.put({ key, value: { ...value, i_event: iEvent } });
    return iEvent;
  });
}
