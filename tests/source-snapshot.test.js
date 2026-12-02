import { describe, expect, it, vi } from 'vitest';
import { SOURCE_CAPTURE_SESSION, captureSourceSnapshot, freshFileSource, sourceSnapshotRequest, verifySourceSelection } from '../src/app-data/source-snapshot.js';
const id = '11111111-1111-4111-8111-111111111111';
const child = '22222222-2222-4222-8222-222222222222';
const context = { workspaceId: id, appNpub: 'npub1qqqqqqqq' };
// Isolated fixture identity; never an installation proposal or release pin.
const selection = { alias: 'fixture', profileVersion: '99', profileChecksum: 'fixture-only' };
const row = (source_role = 'parent', revision = '1', source_id = id, deleted = false) => ({ source_role, revision, source_id, parent_id: id, deleted });
const page = (rows, extra = {}) => ({ status: 200, body: { head: 'opaque-head', rows, after: null, complete: true, completeness: 'complete_retained', recovery: 'full_recapture', ...extra } });
const capture = (pages, extra = {}) => captureSourceSnapshot({ context, selection, parentId: id, send: vi.fn().mockImplementation(async () => pages.shift()), ...extra });

describe('generic retained source capture', () => {
  it('sums exact parent plus every child including cascade tombstones and cross-role UUID collisions', async () => {
    const result = await capture([page([row('parent', '9007199254740993')], { complete: false, after: 'next' }), page([row('child', '4', id, true), row('child', '3', child, true)])]);
    expect(result.activityVersion).toBe('9007199254741000');
    expect(result.rows).toHaveLength(3);
  });
  it('recaptures all revisions after delete cascades and reconnect, without reusing the head as a cursor', async () => {
    const send = vi.fn(async request => { expect(JSON.parse(request.body).after).toBeUndefined(); return page([row('parent', '2'), row('child', '5', child, true)]); });
    for (let reconnect = 0; reconnect < 2; reconnect++) expect((await capture([], { send })).activityVersion).toBe('7');
    expect(send).toHaveBeenCalledTimes(2);
  });
  it.each(['0', '-1', '01', '1.0', '1e3', '9223372036854775808', 1, null])('rejects nonexact/out-of-range revision %s', async value => {
    await expect(capture([page([row('parent', value)])])).rejects.toThrow();
  });
  it('accepts signed64 maximum and rejects sum overflow', async () => {
    expect((await capture([page([row('parent', '9223372036854775807')])])).activityVersion).toBe('9223372036854775807');
    await expect(capture([page([row('parent', '9223372036854775807'), row('child', '1', child)])])).rejects.toThrow('source_revision_overflow');
  });
  it.each([
    [page([row()], { complete: false, after: 'next' }), page([], { head: 'different' })],
    [page([row(), row()])],
    [page([row('child', '1', child)])],
    [page([row()], { completeness: 'partial' })],
    [page([row()], { recovery: 'delta' })],
    [page([row()], { complete: false, after: null })],
    [page([row()], { complete: true, after: 'next' })],
  ])('rejects malformed or partial capture %#', async (...pages) => {
    await expect(capture(pages)).rejects.toThrow();
  });
  it.each([404, 409, 413, 429, 503])('fails closed on status %s after a partial page', async status => {
    const pending = { request: 'original immutable bytes' };
    await expect(capture([page([row()], { complete: false, after: 'next' }), { status, body: { code: 'expired_or_revoked' } }])).rejects.toThrow();
    expect(pending.request).toBe('original immutable bytes');
  });
  it('bounds pages, rows and repeated cursors', async () => {
    await expect(capture([page([row()], { complete: false, after: 'next' })], { maxPages: 1 })).rejects.toThrow('source_capture_limits');
    await expect(capture([page([row(), row('child', '1', child)])], { maxRows: 1 })).rejects.toThrow('source_capture_limits');
    await expect(capture([page([row()], { complete: false, after: 'next' }), page([], { complete: false, after: 'next' })])).rejects.toThrow('source_cursor_stalled');
  });
  it.each(['actor', 'workspace', 'profile', 'generation'])('holds a persisted witness after %s switch', field => {
    const ctx = { key: 'actor-workspace', generation: 1 };
    const source = { contextKey: ctx.key, generation: 1, expiresAt: 200, selection, monotonicExpiresAt: performance.now() + 30000, captureSession: SOURCE_CAPTURE_SESSION };
    const state = { fileSourcesFresh: true, sourceSelection: selection, fileSources: { [id]: source } };
    expect(freshFileSource(state, id, ctx, 100, [selection])).toBe(source);
    if (field === 'profile') state.sourceSelection = { ...selection, profileVersion: '100' };
    else if (field === 'generation') ctx.generation++;
    else ctx.key += field;
    expect(freshFileSource(state, id, ctx, 100, [selection])).toBeNull();
  });
  it('holds an expired/revoked witness and fences a context switch during transport', async () => {
    const ctx = { key: 'actor-workspace', generation: 1 };
    const state = { fileSourcesFresh: true, sourceSelection: selection, fileSources: { [id]: { contextKey: ctx.key, generation: 1, expiresAt: 200, selection, monotonicExpiresAt: performance.now() + 30000, captureSession: SOURCE_CAPTURE_SESSION } } };
    expect(freshFileSource(state, id, ctx, 200, [selection])).toBeNull();
    expect(freshFileSource(state, id, null, 100, [selection])).toBeNull();
    state.fileSources[id].captureSession = 'prior-process';
    expect(freshFileSource(state, id, ctx, 100, [selection])).toBeNull();
    state.fileSourcesFresh = false;
    expect(freshFileSource(state, id, ctx, 100, [selection])).toBeNull();
    let active = true;
    await expect(capture([], { current: () => active, send: async () => { active = false; return page([row()]); } })).rejects.toThrow('source_context_changed');
  });
  it('honors abort and validates request identity', async () => {
    const controller = new AbortController(); controller.abort();
    await expect(capture([], { signal: controller.signal })).rejects.toThrow();
    expect(sourceSnapshotRequest(context, selection, id).headers['x-nstack-app-data-manifest-version']).toBe('99');
    expect(() => sourceSnapshotRequest(context, selection, 'wrong')).toThrow();
    expect(() => sourceSnapshotRequest(context, { ...selection, alias: 'a'.repeat(64) }, id)).toThrow();
    expect(sourceSnapshotRequest(context, { ...selection, alias: 'a'.repeat(63) }, id)).toBeTruthy();
  });
  it('holds every profile without an explicitly reviewed release selection', () => {
    const caps = { contract: 'app-data-v5', ready: true, manifest_version: '99', manifest_sha256: 'fixture-only', storage_manifest_version: '99', storage_manifest_sha256: 'fixture-only', read_profile: { verified: true, version: '99' } };
    expect(() => verifySourceSelection(caps, selection)).toThrow('source_selection_held');
    expect(verifySourceSelection(caps, selection, [selection])).toEqual(selection);
    expect(() => verifySourceSelection({ ...caps, storage_manifest_sha256: 'different' }, selection, [selection])).toThrow();
  });
});

it('holds a witness on monotonic lease expiry despite a backwards wall clock and on a newer source hint', () => {
  const ctx = { key: 'lease', generation: 1, sourceEpoch: 0 };
  const source = { contextKey: ctx.key, generation: 1, sourceEpoch: 0, expiresAt: 1000, monotonicExpiresAt: 200, selection, captureSession: SOURCE_CAPTURE_SESSION };
  const state = { fileSourcesFresh: true, sourceSelection: selection, fileSources: { [id]: source } };
  expect(freshFileSource(state, id, ctx, 100, [selection], 199)).toBe(source);
  expect(freshFileSource(state, id, ctx, 1, [selection], 200)).toBeNull();
  expect(freshFileSource(state, id, { ...ctx, sourceEpoch: 1 }, 100, [selection], 199)).toBeNull();
});
