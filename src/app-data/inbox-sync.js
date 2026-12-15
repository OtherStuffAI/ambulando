import { executeInboxRequest, getTowerPgThread, getTowerPgTask, getTowerPgDoc, getTowerPgFile } from '../api.js';
import { getWorkspaceDb } from '../db.js';
import { inboxCounter, fileInboxToken } from './inbox-commands.js';
import { genericInboxContext } from './inbox-store.js';
import { inboxScope, inboxRequest, inboxRowRequest, inboxNaturalKeyRequest, inboxSyncRequest, parseInboxSyncPage, prepareInboxAttempt, rebaseInboxAttempt, verifyInboxCapabilities, verifyInboxAttemptCompatibility, planInboxReadProfile, INBOX_COMPATIBILITY } from './inbox-protocol.js';

// Both generic transport and existing typed source readers expose HTTP status.
// Missing/neutral404 stays per-file; authentication/profile failures suspend
// this owner pass without introducing another authority resolver.
const admissionFailure = code => ['unsupported_read_profile', 'unsafe_read_profile', 'mutation_id_reused'].includes(code);
const inboxBoundary = error => error?.inboxBoundary || [401, 403].includes(error?.status) || admissionFailure(error?.code);

export async function readAuthorizedInboxSource(context, command) {
  const readers = { thread: getTowerPgThread, task: getTowerPgTask, document: getTowerPgDoc, file: getTowerPgFile };
  const reader = readers[command.resourceType];
  if (!reader) throw new Error('Inbox source type unavailable');
  const result = await reader(context.workspaceId, command.resourceId, context);
  const row = result.thread ?? result.task ?? result.doc ?? result.file;
  if (!row || row.id !== command.resourceId || row.archived_at || row.deleted_at || ['deleted', 'archived'].includes(row.record_state)) throw new Error('Inbox source unavailable');
  // Files expose the same generic token as other resources: their current row_version.
  return command.resourceType === 'file' ? { ...row, activity_version: fileInboxToken(row.row_version) } : row;
}

// A family of TowerSyncService, never a second poller or writer. The transport
// and source reader are injectable for isolated client conformance tests.
export async function synchronizeGenericInbox(store, options = {}) {
  let context = genericInboxContext(store);
  const service = store.getTowerSyncService();
  const db = options.db ?? getWorkspaceDb();
  if (!service) return;
  options = { ...service.inboxConfiguration, ...options };
  return service.coalesce(`generic-inbox:${context.key}`, async () => {
    const current = () => {
      try { const active = genericInboxContext(store); return !service.disposed && inboxScope(active) === inboxScope(context) && active.generation === context.generation; } catch { return false; }
    };
    const materialize = async input => {
      if (!current()) throw new DOMException('Workspace changed', 'AbortError');
      return service.materialize('workspace-bundle', { generic_inbox_operation: { ...input, context } }, { workspaceDbKey: store.workspaceDbKey, store: store.buildTowerPgMaterializationStoreSnapshot() });
    };
    const send = async request => {
      if (!current()) throw new DOMException('Workspace changed', 'AbortError');
      const result = await (options.transport ?? executeInboxRequest)(request, { ...context, signal: service.readAbortController.signal, beforeRequest: () => {
        if (!current()) throw new DOMException('Workspace changed', 'AbortError');
      } });
      if (!current()) throw new DOMException('Workspace changed', 'AbortError');
      if ([401, 403].includes(result.status) || admissionFailure(result.body?.code)) {
        throw Object.assign(new Error(result.body?.code ?? 'Inbox authority changed'), { inboxBoundary: true });
      }
      return result;
    };
    const source = command => (options.readSource ?? readAuthorizedInboxSource)(context, command);
    try {
      const matrix = options.compatibility ?? INBOX_COMPATIBILITY;
      const discovery = await send(inboxRequest({ ...context, readProfile: { readVersion: '1' } }, 'capabilities'));
      if (discovery.status !== 200) throw new Error(discovery.body?.code ?? 'Inbox discovery unavailable');
      await materialize({ action: 'profile' });
      const pair = planInboxReadProfile(discovery.body, matrix);
      context = { ...context, readProfile: Object.freeze({ ...pair }) };
      const caps = await send(inboxRequest(context, 'capabilities'));
      if (caps.status === 200 || caps.body?.code === 'unsupported_read_profile') await materialize({ action: 'profile' });
      if (caps.status !== 200) throw new Error(caps.body?.code ?? 'Inbox profile unavailable');
      verifyInboxCapabilities(caps.body, [context.readProfile]);
      await materialize({ action: 'profile', profile: context.readProfile });
      let state = await db.generic_inbox_state.get(context.key);
      let cursor = state?.cursor ?? null;
      let snapshot = !cursor;
      const entries = [];
      for (let pages = 0; ; pages++) {
        if (pages >= 100) throw new Error('Inbox synchronization page budget exceeded; cache retained');
        const page = parseInboxSyncPage(await send(inboxSyncRequest(context, cursor)));
        if (page.reset) {
          await materialize({ action: 'reset' });
          // A clean pass obtains a fresh server snapshot. Keep pending request bytes.
          return { reset: true };
        }
        entries.push(...page.rows.map(entry => ({ ...entry, table: entry.logical_table })));
        if (page.hasMore && page.cursor === cursor) throw new Error('Inbox cursor stalled');
        cursor = page.cursor;
        if (!page.hasMore) break;
      }
      await materialize({ action: 'sync', rows: entries, cursor, snapshot });
      state = await db.generic_inbox_state.get(context.key);
      for (const op of state.pending) {
        if (op.conflict) continue;
        let attempt = op.attempt;
        // Admit only unchanged pairs or a reviewed edge with the same read identity.
        if (attempt) {
          try { verifyInboxAttemptCompatibility(attempt, context.readProfile, matrix, options.retryEdges, context, op); }
          catch (error) {
            if (error.code !== 'inbox_attempt_profile_held') throw error;
            await materialize({ action: 'attempt-held', error: error.message });
            continue;
          }
        }
        let authorized;
        try { authorized = await source(op.command); }
        catch (error) {
          // A missing file is held per command; boundary and context failures stay owner-wide.
          if (op.command.resourceType !== 'file' || !current() || service.readAbortController.signal.aborted || inboxBoundary(error)) throw error;
          await materialize({ action: 'attempt-held', error: error.message });
          continue;
        }
        if (!current()) throw new DOMException('Workspace changed', 'AbortError');
        if (attempt && (authorized.id !== attempt.command.resourceId
          || authorized.scope_id !== attempt.command.scopeId || authorized.channel_id !== attempt.command.channelId
          || (authorized.workspace_id != null && authorized.workspace_id !== context.workspaceId))) {
          await materialize({ action: 'attempt-held', error: 'The saved inbox change belongs to a different source or scope.' });
          continue;
        }
        if (BigInt(inboxCounter(authorized.activity_version)) < BigInt(op.command.activityVersion)) throw new Error('Observed activity is ahead of source');
        if (!attempt) {
          const response = await send(inboxNaturalKeyRequest(context, op.command.resourceType, op.command.resourceId));
          if (response.status !== 200 || !Array.isArray(response.body.rows) || response.body.rows.length > 1 || response.body.has_more) throw new Error('Canonical inbox row unavailable');
          attempt = prepareInboxAttempt(context, { ...op.command, scopeId: authorized.scope_id, channelId: authorized.channel_id }, response.body.rows[0] ?? null);
          await materialize({ action: 'attempt', id: op.id, attempt });
        }
        if (!current()) throw new DOMException('Workspace changed', 'AbortError');
        if (attempt.plan.op === 'conflict') { await materialize({ action: 'conflict', id: op.id }); continue; }
        if (!attempt.request) { await materialize({ action: 'ack', id: op.id }); continue; }
        if (!current()) throw new DOMException('Workspace changed', 'AbortError');
        // exact persisted bytes, including uncertain retries
        const response = await send(attempt.request);
        if (response.status === 200 && response.body?.status === 'committed') {
          await materialize({ action: 'ack', id: op.id, ...(response.body.row ? { entry: { table: attempt.plan.table, row: response.body.row } } : {}) });
        } else if (response.status === 409 && response.body?.conflict || response.status === 422 && response.body?.code === 'constraint_violation' && attempt.plan.op === 'insert') {
          const insertRace = response.status === 422;
          const rowResponse = await send(insertRace ? inboxNaturalKeyRequest(context, op.command.resourceType, op.command.resourceId) : inboxRowRequest(context, op.command.resourceType, attempt.plan.key));
          const canonical = insertRace ? rowResponse.body?.rows?.[0] : rowResponse.body?.row;
          if (rowResponse.status !== 200 || !canonical) throw new Error('Canonical inbox conflict row unavailable');
          const rebased = rebaseInboxAttempt(context, attempt, canonical, crypto.randomUUID());
          if (rebased.plan.op === 'conflict' || op.rebases >= 3) await materialize({ action: 'conflict', id: op.id });
          else await materialize({ action: 'attempt', id: op.id, attempt: rebased, rebased: true });
          // Persist first; a following owner pass sends the new ID. No recursive retry loop.
        } else throw new Error(response.body?.code ?? 'Inbox write unavailable; request retained');
      }
      return { ready: true };
    } catch (error) {
      if (current()) await materialize({ action: 'error', error: error.message });
      throw error;
    }
  });
}
