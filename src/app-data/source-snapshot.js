// Generic source protocol only. Installation identity is deliberately absent:
// a future reviewed release must pin the approved profile and source selection.
// This module neither discovers providers nor treats a head as a sync cursor.
import { MappingError } from './mapping.js';

const UUID = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const MAX = 9223372036854775807n;
const fail = code => { throw new MappingError(code); };
const revision = value => {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value) || value.length > 19 || BigInt(value) > MAX) fail('source_revision_bounds');
  return BigInt(value);
};

// A closed release allowlist, supplied by the installation contract owner, is
// mandatory. The empty production list holds every existing/unknown profile.
export const APPROVED_SOURCE_INSTALLATIONS = Object.freeze([]);
// A persisted complete witness must still be recaptured on a new page/process.
export const SOURCE_CAPTURE_SESSION = crypto.randomUUID();
export const sameSourceSelection = (a, b) => a && b && ['alias', 'profileVersion', 'profileChecksum', 'providerId', 'providerVersion', 'providerChecksum'].every(key => a[key] === b[key]);
export function verifySourceSelection(capabilities, selection, approved = APPROVED_SOURCE_INSTALLATIONS) {
  const pinned = approved.find(entry => sameSourceSelection(entry, selection));
  if (!pinned || !selection || capabilities?.contract !== 'app-data-v5' || capabilities.ready !== true
    || capabilities.manifest_version !== selection.profileVersion || capabilities.manifest_sha256 !== selection.profileChecksum
    || capabilities.storage_manifest_version !== selection.profileVersion || capabilities.storage_manifest_sha256 !== selection.profileChecksum
    || capabilities.read_profile?.verified !== true || capabilities.read_profile.version !== selection.profileVersion) fail('source_selection_held');
  return Object.freeze({ ...selection });
}

export function freshFileSource(state, resourceId, context, now, approved = APPROVED_SOURCE_INSTALLATIONS, monotonicNow = performance.now()) {
  const source = state?.fileSources?.[resourceId];
  if (!state?.fileSourcesFresh || !source || source.held || !context || source.captureSession !== SOURCE_CAPTURE_SESSION || source.contextKey !== context.key || source.generation !== context.generation || (source.sourceEpoch ?? 0) !== (context.sourceEpoch ?? 0)
    || !Number.isFinite(source.monotonicExpiresAt) || monotonicNow >= source.monotonicExpiresAt
    || !Number.isFinite(now) || !Number.isFinite(source.expiresAt) || now >= source.expiresAt
    || !sameSourceSelection(state.sourceSelection, source.selection) || !approved.some(entry => sameSourceSelection(entry, source.selection))) return null;
  return source;
}

export function sourceSnapshotRequest(context, selection, parentId, after = null) {
  if (!UUID.test(context.workspaceId ?? '') || !UUID.test(parentId ?? '') || !/^npub1[023456789acdefghjklmnpqrstuvwxyz]+$/.test(context.appNpub ?? '')
    || !/^[a-z][a-z0-9_]{0,62}$/.test(selection?.alias ?? '') || !/^[1-9][0-9]*$/.test(selection.profileVersion ?? '')
    || (after !== null && (typeof after !== 'string' || !after.length))) fail('bad_source_context');
  return { method: 'POST', path: `/api/v5/workspaces/${context.workspaceId}/apps/${context.appNpub}/sources/${selection.alias}/snapshot`,
    headers: { 'x-nstack-app-data-manifest-version': selection.profileVersion },
    body: JSON.stringify({ parent_id: parentId, limit: 200, ...(after === null ? {} : { after }) }) };
}

// No publication port is called until every row and page has been validated.
// The existing network owner supplies transport, cancellation and context fence.
export async function captureSourceSnapshot({ context, selection, parentId, send, current = () => true, signal, maxPages = 100, maxRows = 20000 }) {
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || !Number.isSafeInteger(maxRows) || maxRows < 1) fail('source_capture_limits');
  let head = null, after = null, parent = null, sum = 0n;
  const rows = [], keys = new Set(), cursors = new Set();
  const guard = () => { signal?.throwIfAborted(); if (!current()) fail('source_context_changed'); };
  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    guard();
    const response = await send(sourceSnapshotRequest(context, selection, parentId, after));
    guard();
    if (response.status !== 200) fail(response.body?.code ?? 'source_capture_failed');
    const page = response.body;
    if (!page || typeof page.head !== 'string' || !page.head.length || page.completeness !== 'complete_retained' || page.recovery !== 'full_recapture'
      || !Array.isArray(page.rows) || page.rows.length > 200 || typeof page.complete !== 'boolean'
      || (page.complete ? page.after !== null : typeof page.after !== 'string' || !page.after.length)) fail('bad_source_page');
    if (head !== null && head !== page.head) fail('source_head_changed');
    head = page.head;
    for (const row of page.rows) {
      if (!row || !['parent', 'child'].includes(row.source_role) || !UUID.test(row.source_id ?? '') || row.parent_id !== parentId || typeof row.deleted !== 'boolean') fail('bad_source_row');
      if (row.source_role === 'parent' && row.source_id !== parentId) fail('bad_source_parent');
      const key = `${row.source_role}:${row.source_id}`;
      if (keys.has(key)) fail('duplicate_source_row');
      keys.add(key);
      if (keys.size > maxRows) fail('source_capture_limits');
      sum += revision(row.revision);
      if (sum > MAX) fail('source_revision_overflow');
      if (row.source_role === 'parent') parent = row;
      rows.push({ ...row });
    }
    if (page.complete) {
      if (!parent) fail('source_parent_missing');
      guard();
      return { head, parentId, rows, activityVersion: sum.toString(), deleted: parent.deleted, completeness: 'complete_retained', recovery: 'full_recapture' };
    }
    if (cursors.has(page.after)) fail('source_cursor_stalled');
    cursors.add(page.after);
    after = page.after;
  }
  return fail('source_capture_limits');
}
