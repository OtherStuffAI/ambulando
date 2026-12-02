import { executeInboxRequest, getTowerPgThread, getTowerPgTask, getTowerPgDoc, getTowerPgFile } from '../api.js';
import { APPROVED_SOURCE_INSTALLATIONS, SOURCE_CAPTURE_SESSION, sameSourceSelection, captureSourceSnapshot, verifySourceSelection } from './source-snapshot.js';
import { getWorkspaceDb } from '../db.js';
import { inboxCounter } from './inbox-commands.js';
import { genericInboxContext } from './inbox-store.js';
import { inboxRequest, inboxRowRequest, inboxNaturalKeyRequest, inboxSyncRequest, parseInboxSyncPage, prepareInboxAttempt, rebaseInboxAttempt, verifyInboxCapabilities, verifyInboxAttemptCompatibility, planInboxReadProfile, INBOX_COMPATIBILITY } from './inbox-protocol.js';

// Both generic transport and existing typed source readers expose HTTP status.
// Missing/neutral404 stays per-file; authentication/profile failures suspend
// this owner pass without introducing another authority resolver.
const inboxBoundary = error => error?.inboxBoundary || [401, 403].includes(error?.status) || error?.code === 'unsupported_read_profile';

export async function readAuthorizedInboxSource(context, command) {
  const readers = { thread: getTowerPgThread, task: getTowerPgTask, document: getTowerPgDoc, file: getTowerPgFile };
  const reader = readers[command.resourceType];
  if (!reader) throw new Error('Inbox source type unavailable');
  const result = await reader(context.workspaceId, command.resourceId, context);
  const row = result.thread ?? result.task ?? result.doc ?? result.file;
  if (!row || row.id !== command.resourceId || row.archived_at || row.deleted_at || ['deleted', 'archived'].includes(row.record_state)) throw new Error('Inbox source unavailable');
  return row;
}

// Called only by the existing inbox network owner. No source installation is
// approved in this release, so production never requests the future endpoint.
export async function captureInboxFileSources({ context, capabilities, cards, send, current, signal, selection, approved = APPROVED_SOURCE_INSTALLATIONS, readSource = readAuthorizedInboxSource, now = Date.now, activityNow = now }) {
  const verified = verifySourceSelection(capabilities, selection, approved);
  const sources = {};
  const time = activityNow();
  const ids = [...new Set(cards.filter(card => {
    const activityAt = Date.parse(card.inboxActivityAt || card.activityAt || card.updated_at || card.created_at || card.uploaded_at || '');
    return Number.isFinite(activityAt) && activityAt >= time - 5 * 86400000 && activityAt <= time;
  }).map(card => card.record_id))];
  if (ids.length > 200) throw new Error('Source capture file budget exceeded');
  for (const resourceId of ids) {
    signal?.throwIfAborted();
    if (!current()) throw new Error('Source context changed');
    try {
      const source = await readSource(context, { resourceType: 'file', resourceId });
      if (!current()) throw new Error('Source context changed');
      const capture = await captureSourceSnapshot({ context, selection: verified, parentId: resourceId, send, current, signal });
      if (!current()) throw new Error('Source context changed');
      if (capture.deleted) continue;
      // Source metadata remains independently authorized; snapshot supplies only
      // the revision witness. It never contributes badges or source timestamps.
      sources[resourceId] = { resource_type: 'file', resource_id: resourceId, scope_id: source.scope_id, channel_id: source.channel_id,
        activity_version: capture.activityVersion, head: capture.head, rows: capture.rows, contextKey: context.key, generation: context.generation, sourceEpoch: context.sourceEpoch,
        selection: verified, captureSession: SOURCE_CAPTURE_SESSION, expiresAt: now() + 30000, monotonicExpiresAt: performance.now() + 30000 };
    } catch (error) {
      if (!current() || signal?.aborted || inboxBoundary(error)) throw error;
      sources[resourceId] = { held: true, error: error.message };
    }
  }
  if (!current()) throw new Error('Source context changed');
  return sources;
}

// A family of TowerSyncService, never a second poller or writer. The transport
// and source reader are injectable for isolated client conformance tests.
export async function synchronizeGenericInbox(store, options = {}) {
  let context = genericInboxContext(store);
  const service = store.getTowerSyncService();
  const db = options.db ?? getWorkspaceDb();
  if (!service) return;
  options = { ...service.inboxConfiguration, ...options };
  const sourceEpoch = store.genericInboxSourceEpoch ?? 0;
  context = { ...context, sourceEpoch };
  return service.coalesce(`generic-inbox:${context.key}`, async () => {
    const current = () => {
      try { const active = genericInboxContext(store); return !service.disposed && active.key === context.key && active.generation === context.generation; } catch { return false; }
    };
    const sourceCurrent = () => current() && (store.genericInboxSourceEpoch ?? 0) === sourceEpoch;
    const materialize = async input => {
      if (!current()) throw new DOMException('Workspace changed', 'AbortError');
      return service.materialize('workspace-bundle', { generic_inbox_operation: { ...input, context } }, { workspaceDbKey: store.workspaceDbKey, store: store.buildTowerPgMaterializationStoreSnapshot() });
    };
    const send = async (request, beforeRequest) => {
      if (!current()) throw new DOMException('Workspace changed', 'AbortError');
      const result = await (options.transport ?? executeInboxRequest)(request, { ...context, signal: service.readAbortController.signal, beforeRequest: () => {
        if (!current()) throw new DOMException('Workspace changed', 'AbortError');
        beforeRequest?.();
      } });
      if (!current()) throw new DOMException('Workspace changed', 'AbortError');
      if ([401, 403].includes(result.status) || result.body?.code === 'unsupported_read_profile') {
        throw Object.assign(new Error(result.body?.code ?? 'Inbox authority changed'), { inboxBoundary: true });
      }
      return result;
    };
    const source = command => (options.readSource ?? readAuthorizedInboxSource)(context, command);
    try {
      await materialize({ action: 'source-hold' });
      const matrix = options.compatibility ?? INBOX_COMPATIBILITY;
      const discovery = await send(inboxRequest({ ...context, readProfile: { readVersion: '1' } }, 'capabilities'));
      if (discovery.status !== 200) throw new Error(discovery.body?.code ?? 'Inbox discovery unavailable');
      await materialize({ action: 'profile' });
      const pair = planInboxReadProfile(discovery.body, matrix);
      context = { ...context, readProfile: Object.freeze({ ...pair }) };
      const caps = await send(inboxRequest(context, 'capabilities'));
      if (caps.status === 200 || caps.body?.code === 'unsupported_read_profile') await materialize({ action: 'profile' });
      if (caps.status !== 200) throw new Error(caps.body?.code ?? 'Inbox profile unavailable');
      verifyInboxCapabilities(caps.body, matrix);
      await materialize({ action: 'profile', profile: context.readProfile });
      // An approved identity is pinned in source by a later reviewed release.
      // Injectable fixture pins exercise this path without a live installation.
      const approved = options.approvedSourceInstallations ?? APPROVED_SOURCE_INSTALLATIONS;
      const pin = approved.find(entry => entry.profileVersion === caps.body.manifest_version && entry.profileChecksum === caps.body.manifest_sha256);
      const selection = pin ? Object.freeze({ ...pin }) : null;
      context = { ...context, sourceSelection: selection ?? null };
      await materialize({ action: 'source-selection', selection: selection ?? null });
      if (selection) {
        try {
          const fileSources = await captureInboxFileSources({ context, capabilities: caps.body, cards: options.sourceCards ?? store.autopilotOverviewFiles ?? [],
            send, current: sourceCurrent, signal: service.readAbortController.signal, selection, approved, readSource: options.readSource ?? readAuthorizedInboxSource, activityNow: () => store.getAgentActivityNowMs?.() ?? Date.now() });
          await materialize({ action: 'sources', sources: fileSources });
        } catch (error) {
          if (!current() || service.readAbortController.signal.aborted || inboxBoundary(error)) throw error;
          await materialize({ action: 'source-error', error: error.message });
        }
      }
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
        // Retain provider identity and exact request bytes. The only cross-pair
        // retry is immutable read2 across the reviewed additive storage upgrade.
        if (attempt && op.command.resourceType === 'file'
          && (attempt.sourceSelection ? !sameSourceSelection(attempt.sourceSelection, selection) : context.readProfile.readVersion !== '2')) continue;
        if (op.command.resourceType === 'file' && (!sourceCurrent() || !selection || context.readProfile.readVersion !== '2' && !op.command.sourceSelection || op.command.sourceSelection && !sameSourceSelection(op.command.sourceSelection, selection))) continue;
        if (attempt) {
          try { verifyInboxAttemptCompatibility(attempt, context.readProfile, matrix); }
          catch (error) {
            if (error.code !== 'inbox_attempt_profile_held') throw error;
            await materialize({ action: 'attempt-held', error: error.message });
            continue;
          }
        }
        let sourceLease = Infinity;
        let authorized;
        if (op.command.resourceType === 'file') {
          try {
            authorized = await source(op.command);
            const capture = await captureSourceSnapshot({ context, selection, parentId: op.command.resourceId, send, current: sourceCurrent, signal: service.readAbortController.signal });
            if (capture.deleted) throw new Error('Inbox source unavailable');
            sourceLease = performance.now() + 30000;
            authorized = { ...authorized, activity_version: capture.activityVersion };
          } catch (error) {
            if (!current() || service.readAbortController.signal.aborted || inboxBoundary(error)) throw error;
            await materialize({ action: 'source-error', resourceId: op.command.resourceId, error: error.message });
            continue;
          }
        } else authorized = await source(op.command);
        if (!current()) throw new DOMException('Workspace changed', 'AbortError');
        if (BigInt(inboxCounter(authorized.activity_version)) < BigInt(op.command.activityVersion)) throw new Error('Observed activity is ahead of source');
        if (!attempt) {
          const response = await send(inboxNaturalKeyRequest(context, op.command.resourceType, op.command.resourceId));
          if (response.status !== 200 || !Array.isArray(response.body.rows) || response.body.rows.length > 1 || response.body.has_more) throw new Error('Canonical inbox row unavailable');
          attempt = prepareInboxAttempt(context, { ...op.command, scopeId: authorized.scope_id, channelId: authorized.channel_id }, response.body.rows[0] ?? null);
          await materialize({ action: 'attempt', id: op.id, attempt });
        }
        if (!current()) throw new DOMException('Workspace changed', 'AbortError');
        if (op.command.resourceType === 'file' && (!sourceCurrent() || performance.now() >= sourceLease)) continue;
        if (attempt.plan.op === 'conflict') { await materialize({ action: 'conflict', id: op.id }); continue; }
        if (!attempt.request) { await materialize({ action: 'ack', id: op.id }); continue; }
        if (!current()) throw new DOMException('Workspace changed', 'AbortError');
        if (op.command.resourceType === 'file' && (!sourceCurrent() || performance.now() >= sourceLease)) continue;
        let response;
        try { response = await send(attempt.request, () => {
          if (op.command.resourceType === 'file' && (!sourceCurrent() || performance.now() >= sourceLease)) throw Object.assign(new Error('Source lease changed before send'), { code: 'inbox_source_lease_changed' });
        }); } catch (error) {
          if (error.code !== 'inbox_source_lease_changed') throw error;
          await materialize({ action: 'source-error', resourceId: op.command.resourceId, error: error.message });
          continue;
        } // exact persisted bytes, including uncertain retries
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
