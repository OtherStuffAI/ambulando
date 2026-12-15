import { describe, expect, it } from 'vitest';
import fixtures from './fixtures/app-data/inbox-commands.v1.json';
import { inboxCounter, joinInboxSource, planInboxCommand } from '../src/app-data/inbox-commands.js';
import { INBOX_PROFILE, inboxPlanRequest, prepareInboxAttempt, rebaseInboxAttempt, readInboxSnapshot, verifyInboxCapabilities } from '../src/app-data/inbox-protocol.js';
const ctx = { baseUrl: 'https://offline.invalid', actorId: 'actor', workspaceId: '2e5caefd-dd65-45d2-b747-ee874e8e5fc9', appNpub: 'npub1hd37reqgfcnz3pvzj4grknd2nkzc94p9ercmunrxx22razr2rfxsw6dns5' };
const fixture = name => fixtures.vectors.find(v => v.name === name);
describe('language-neutral inbox command vectors v1', () => {
  for (const vector of fixtures.vectors) it(vector.name, () => {
    const before = JSON.stringify(vector.input);
    expect(planInboxCommand(vector.input)).toEqual(vector.expected);
    expect(JSON.stringify(vector.input)).toBe(before);
  });
  it('rejects rounded values and bigint overflow', () => {
    for (const value of [9007199254740992, -1, '01', '', null, true, '9223372036854775808']) expect(() => inboxCounter(value)).toThrow();
    expect(inboxCounter('9223372036854775807')).toBe('9223372036854775807');
  });
  it('retains the original request bytes on uncertain retry, requires a fresh ID on rebase', () => {
    const command = fixture('dismiss-preserves-read-and-override').input;
    const attempt = prepareInboxAttempt(ctx, command, command.existing);
    const persisted = JSON.parse(JSON.stringify(attempt));
    expect(persisted.request).toEqual(attempt.request);
    expect(inboxPlanRequest(ctx, persisted.plan)).toEqual(attempt.request);
    expect(() => rebaseInboxAttempt(ctx, attempt, command.existing, command.mutationId)).toThrow('rebase_requires_new_mutation_id');
    const next = rebaseInboxAttempt(ctx, attempt, { ...command.existing, row_version: '9007199254740996', viewed_activity_version: '9007199254740994' }, 'golden.rebased');
    expect(next.plan.expectedRowVersion).toBe('9007199254740996');
    expect(next.plan.data).not.toHaveProperty('viewed_activity_version');
    expect(next.request.headers['x-nstack-app-data-manifest-version']).toBe('2');
    const conflicted = rebaseInboxAttempt(ctx, attempt, { ...command.existing, inbox_version: 3 }, 'golden.conflict');
    expect(conflicted.plan.op).toBe('conflict');
    expect(conflicted.request).toBeNull();
  });
  it('recovers an insert race at the same natural key', () => {
    const command = fixture('insert-dismiss').input;
    const attempt = prepareInboxAttempt(ctx, command, null);
    const canonical = { ...attempt.plan.data, id: attempt.plan.key, row_version: '1' };
    expect(rebaseInboxAttempt(ctx, attempt, canonical, 'race.new').plan.op).toBe('conflict');
    const watermarkOnly = { ...canonical, inbox_version: 0, inbox_dismissed_activity_version: null };
    const next = rebaseInboxAttempt(ctx, attempt, watermarkOnly, 'race.new');
    expect(next.plan.op).toBe('update');
    expect(next.plan.key).toBe(attempt.plan.key);
  });
});

describe('source authorization and presentation', () => {
  const now = Date.parse('2026-12-02T00:00:00Z');
  const source = { authorized: true, resource_type: 'task', resource_id: 'x', scope_id: 's', activity_at: '2026-11-27T00:00:00Z', activity_version: '9007199254740994', attention_activity_version: '9007199254740993' };
  const state = { resource_type: 'task', resource_id: 'x', viewed_activity_version: '9007199254740993', inbox_dismissed_activity_version: '9007199254740993', inbox_unread_activity_version: null };
  it('resurfaces newer activity independently of attention', () => {
    expect(joinInboxSource(source, state, { now, scopeId: 's' })).toMatchObject({ inbox_dismissed: false, inbox_unread: false });
    expect(joinInboxSource(source, { ...state, inbox_unread_activity_version: '0' }, { now })).toMatchObject({ inbox_unread: true });
  });
  it('never treats private state as source ACL, and enforces exact five-day boundary', () => {
    for (const changed of [null, { ...source, authorized: false }, { ...source, deleted_at: 'x' }, { ...source, archived_at: 'x' }, { ...source, scope_id: 'other' }, { ...source, activity_at: '2026-11-26T23:59:59.999Z' }]) expect(joinInboxSource(changed, state, { now, scopeId: 's' })).toBeNull();
    expect(joinInboxSource(source, state, { now, scopeId: 's' })).not.toBeNull();
  });
});

describe('profile2 bounded snapshots', () => {
  it('requires the verified exact profile and both actor-owned bindings', () => {
    const caps = { contract: 'app-data-v5', features: ['manifest_read_profiles_v1'], app_slug: 'ambulando', ready: true, manifest_version: '2', manifest_sha256: INBOX_PROFILE.checksum, storage_manifest_version: '2', storage_manifest_sha256: INBOX_PROFILE.checksum, read_profile: { selection: 'x-nstack-app-data-manifest-version', version: '2', verified: true }, tables: ['resource_view_states','file_resource_view_states'].map(name => ({ name, key_scope: 'actor', policy_mode: 'owner_only', binding: { state: 'active', verified: true } })) };
    expect(verifyInboxCapabilities(caps)).toBe(true);
    for (const bad of [{ ...caps, manifest_version: '1' }, { ...caps, storage_manifest_sha256: 'unknown' }, { ...caps, tables: caps.tables.slice(0, 1) }, { ...caps, read_profile: { selection: 'x-nstack-app-data-manifest-version', version: '2', verified: false } }]) expect(() => verifyInboxCapabilities(bad)).toThrow();
  });
  it('pages both partitions; a failed last partition rejects the whole snapshot', async () => {
    const requests = [];
    const send = async request => { requests.push(request); const after = JSON.parse(request.body).after; return { status: 200, body: { rows: [{id: requests.length}], has_more: !after, after: after ? null : 'page2' } }; };
    expect(await readInboxSnapshot(ctx, send)).toHaveLength(4);
    expect(requests.map(r => r.path.split('/tables/')[1])).toEqual(['resource_view_states/query','resource_view_states/query','file_resource_view_states/query','file_resource_view_states/query']);
    await expect(readInboxSnapshot(ctx, async r => r.path.includes('file_resource') ? { status: 413, body: { code: 'snapshot_limit' } } : { status: 200, body: { rows: [], has_more: false } })).rejects.toThrow('snapshot_limit');
    await expect(readInboxSnapshot(ctx, async () => ({ status: 200, body: { rows: [], has_more: true, after: 'same' } }))).rejects.toThrow('inbox_cursor_stalled');
  });
});

import joinVectors from './fixtures/app-data/inbox-joins.v1.json';
describe('language-neutral source joins v1', () => {
  for (const vector of joinVectors.vectors) it(vector.name, () => {
    const joined = joinInboxSource(vector.source, vector.state, { now: joinVectors.now, scopeId: joinVectors.scopeId });
    if (vector.expected === null) expect(joined).toBeNull();
    else expect(joined).toMatchObject(vector.expected);
  });
});
