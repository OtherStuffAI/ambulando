import { getWorkspaceDb } from '../db.js';
import { privatePreferenceContext } from '../private-preference-store.js';
import { inboxCounter, inboxTable } from './inbox-commands.js';
export const genericInboxContext = privatePreferenceContext;
const empty = context => ({ key: context.key, ready: false, everGeneric: false, cursor: null, pending: [], error: '' });
const rowKey = (context, table, id) => `${context.key}|${table}|${id}`;
function validate(context, entry) {
  const row = entry.row;
  if (!row || row.workspace_id !== context.workspaceId || row.created_by_actor_id !== context.actorId) throw new Error('Foreign inbox row');
  if (entry.table !== inboxTable(row.resource_type)) throw new Error('Foreign inbox partition');
  inboxCounter(row.row_version);
  inboxCounter(row.viewed_activity_version);
  for (const field of ['inbox_dismissed_activity_version', 'inbox_unread_activity_version']) if (row[field] != null) inboxCounter(row[field]);
}
// Called by the existing materialization worker, including queue changes.
export async function applyGenericInboxOperation(input, db = getWorkspaceDb()) {
  const { context } = input;
  return db.transaction('rw', db.generic_inbox_rows, db.generic_inbox_state, async () => {
    const existing = await db.generic_inbox_state.get(context.key);
    if (!existing && input.action === 'source-hold') return;
    const state = existing ?? empty(context);
    const putRow = async entry => {
      validate(context, entry);
      const key = rowKey(context, entry.table, entry.row.id);
      const prior = await db.generic_inbox_rows.get(key);
      if (prior && BigInt(prior.row.row_version) > BigInt(entry.row.row_version)) return;
      // Retain a version fence locally so an older receipt cannot resurrect a tombstone.
      await db.generic_inbox_rows.put({ key, context: context.key, table: entry.table, row: { ...entry.row, ...(entry.operation === 'delete' && !entry.row.deleted_at ? { deleted_at: 'tombstone' } : {}) } });
    };
    if (input.action === 'source-hold') { state.fileSourcesFresh = false; }
    else if (input.action === 'source-selection') { state.sourceSelection = input.selection; state.fileSourcesFresh = false; }
    else if (input.action === 'source-error') {
      if (input.resourceId) {
        state.fileSources ??= {};
        state.fileSources[input.resourceId] = { ...state.fileSources[input.resourceId], held: true, error: input.error };
      } else state.fileSourcesFresh = false;
      state.fileSourceError = input.error;
    }
    else if (input.action === 'sources') {
      const held = Object.values(input.sources).filter(source => source.held);
      state.fileSources = Object.fromEntries(Object.entries(input.sources).map(([id, source]) => [id, source.held ? { ...state.fileSources?.[id], ...source } : source]));
      state.fileSourcesFresh = true;
      state.fileSourceError = held[0]?.error ?? '';
    }
    else if (input.action === 'profile') {
      state.everGeneric = true; state.error = '';
      if (input.profile) {
        if (!state.readProfile || !['readVersion', 'readChecksum', 'storageVersion', 'storageChecksum'].every(key => state.readProfile[key] === input.profile[key])) {
          state.cursor = null;
          state.ready = false;
        }
        state.readProfile = input.profile;
      }
    }
    else if (input.action === 'sync') {
      if (input.snapshot) await db.generic_inbox_rows.where('context').equals(context.key).filter(entry => !entry.row.deleted_at).delete();
      for (const entry of input.rows) await putRow(entry);
      state.cursor = input.cursor;
      state.ready = true;
      state.error = '';
    } else if (input.action === 'queue') {
      if (!state.ready) throw new Error('Inbox state is not ready');
      if (state.pending.length >= 200) throw new Error('Inbox queue is full; reconnect to synchronize');
      state.pending = state.pending.filter(op => !(op.conflict && op.command.resourceType === input.command.resourceType && op.command.resourceId === input.command.resourceId));
      state.error = '';
      state.pending.push({ id: input.command.mutationId, command: input.command, attempt: null, rebases: 0 });
    } else if (input.action === 'attempt') {
      const op = state.pending.find(item => item.id === input.id);
      if (op) { op.attempt = input.attempt; op.rebases += input.rebased ? 1 : 0; }
    } else if (input.action === 'ack') {
      if (input.entry) await putRow(input.entry);
      state.pending = state.pending.filter(item => item.id !== input.id);
    } else if (input.action === 'conflict') {
      // Keep the user's obsolete decision visible for review; never silently retry it.
      const op = state.pending.find(item => item.id === input.id);
      if (op) op.conflict = true;
      state.error = 'This inbox state changed on another device. Review it before trying again.';
    } else if (input.action === 'reset') {
      state.fileSourcesFresh = false;
      state.cursor = null;
      state.ready = false;
    } else if (input.action === 'error') { state.error = input.error; state.ready = false; state.fileSourcesFresh = false; }
    else if (input.action === 'attempt-held') { state.error = input.error; }
    else throw new Error('Unknown generic inbox operation');
    await db.generic_inbox_state.put(state);
    return state;
  });
}
