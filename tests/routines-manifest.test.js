import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isActivated, routinesRelease } from '../src/app-data/compile.js';
import { assertAdditive, checksum, ROUTINES_CONTRACT, validateManifest } from '../src/app-data/grammar.js';
import { INBOX_COMPATIBILITY } from '../src/app-data/inbox-protocol.js';

const bytes = version => readFileSync(new URL('../src/app-data/generated/ambulando-app-data.release.v5.' + version + '.json', import.meta.url), 'utf8');
const release = routinesRelease();
const validate = m => validateManifest(m, ROUTINES_CONTRACT);
const fresh = () => structuredClone(release.manifest);

describe('Routines release', () => {
  it('reproduces the release bytes and preserves the frozen read profiles', () => {
    const first = JSON.parse(bytes(2)), prior = JSON.parse(bytes(3));
    expect(bytes(4)).toBe(JSON.stringify(routinesRelease(), null, 2) + '\n');
    expect(release.checksum).toBe('20134c7c260698fca28a896c02b8bcec4ddf3822cf72a770b947c078945b98dc');
    for (const item of [first, prior, release]) {
      expect(checksum(item.manifest)).toBe(item.checksum);
      validateManifest(item.manifest, item.contract);
      assertAdditive(item.manifest, release.manifest);
    }
    expect(release.manifest).toMatchObject({ version: 3, legacy_read_version: 1 });
    for (const [table, definition] of Object.entries(prior.manifest.tables)) expect(release.manifest.tables[table]).toEqual(definition);
    expect(() => validateManifest(release.manifest, prior.contract)).toThrow();
    expect(INBOX_COMPATIBILITY.some(pair => pair.storageChecksum === release.checksum)).toBe(false);
    const held = release.families.filter(f => f.activation === 'held');
    expect(held).toHaveLength(12);
    for (const f of held) expect(isActivated(f.family)).toBe(false);
  });

  it('keeps explicit approval authority separate from proposal writes', () => {
    const { tables, verbs } = release.manifest;
    expect(verbs[tables.routine_approvals.policy.insert]).toBe('resource.manage');
    expect(verbs[tables.routine_approvals.policy.delete_any]).toBe('resource.manage');
    expect(verbs[tables.routine_versions.policy.insert]).toBe('resource.write');
    expect(tables.routines.resource_key).toBe(true);
    expect(tables.run_jobs.columns.fence.monotonic).toBe('increase');
  });

  it.each([
    ['bad_read_profile', m => { m.legacy_read_version = 3; }],
    ['bad_verb', m => { m.verbs['ambulando.routine_approve'] = 'channel.manage'; }],
    ['bad_policy_verb', m => { m.tables.routines.policy.read = 'ambulando.routine_approve'; }],
    ['bad_policy_verb', m => { m.tables.routines.policy.insert = 'ambulando.routine_read'; }],
    ['bad_resource_key', m => { m.tables.devices.resource_key = true; }],
    ['bad_edit_session_requirement', m => { m.tables.devices.edit_session_required = true; }],
    ['bad_revision_history', m => { m.tables.run_events.revision_history = true; }],
    ['bad_signed_envelopes', m => { m.tables.routines.signed_envelopes = []; }],
    ['bad_foreign_key', m => { m.tables.run_events.foreign_keys[0].same_creator = true; }],
    ['bad_json_schema', m => { m.tables.routine_steps.columns.permissions.schema.items.maxLength = -1; }],
    ['bad_identifier', m => { m.tables.schema_migrations = m.tables.devices; }],
    ['bad_table', m => { m.tables.devices.unknown = false; }],
  ])('refuses %s', (code, mutate) => {
    const m = fresh();
    mutate(m);
    expect(() => validate(m)).toThrow(code);
  });

  it('validates envelope scope and protects existing storage constraints', () => {
    const m = fresh(), table = m.tables.routines;
    table.edit_session_required = true;
    table.revision_history = true;
    table.signed_envelopes = [{
      event_column: 'description', content_column: 'name', kind: 123,
      tags: { w: { context: 'workspace_id' }, a: { context: 'app_npub' }, r: { context: 'record_id' } },
    }];
    m.tables.routine_steps.foreign_keys[0].same_creator = true;
    validate(m);
    for (const key of ['resource_key', 'edit_session_required', 'revision_history', 'signed_envelopes']) {
      const changed = structuredClone(m);
      delete changed.tables.routines[key];
      expect(() => assertAdditive(m, changed)).toThrow('non_additive');
    }
    table.signed_envelopes[0].tags.r.context = 'resource_id';
    expect(() => validate(m)).toThrow('signed_envelope_scope_required');
  });
});
