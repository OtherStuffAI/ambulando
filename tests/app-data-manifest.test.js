import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ACTIVATED_DECLARATIONS, DRAFT_FAMILY_DECLARATIONS, FAMILY_DECLARATIONS, GAPS, HELD_DECLARATIONS, RECORD_FAMILY_INVENTORY, assertAdditive, checksum,
  compileCandidateManifest, compileReleaseManifest, manifestArtefact, migrationStatus, validateManifest,
} from '../src/app-data/index.js';

const clone = value => structuredClone(value);
const reject = (manifest, code, profile = 'v5.2') => expect(() => validateManifest(manifest, { profile })).toThrow(new RegExp(`^${code}`));
const generatedDir = path.resolve(import.meta.dirname, '../src/app-data/generated');
const generated = name => fs.readFileSync(path.join(generatedDir, name), 'utf8');

// Optional integration: point NSTACK_TOWER_REPO at a tower checkout to run its real
// manifest validator over the generated artefacts. Never required for the suite.
const TOWER = process.env.NSTACK_TOWER_REPO;

describe('release manifest', () => {
  const manifest = compileReleaseManifest();

  it('activates exactly resource_view_state as an actor-keyed owner-only table', () => {
    expect(ACTIVATED_DECLARATIONS.map(d => d.id)).toEqual(['resource_view_state']);
    expect(Object.keys(manifest.tables)).toEqual(['resource_view_states']);
    expect(manifest.tables.resource_view_states).toMatchObject({ profile: 'MR', key_scope: 'actor', policy: { mode: 'owner_only' } });
    expect(manifest.tables.resource_view_states.foreign_keys).toBeUndefined();
    expect(manifest.verbs).toEqual({});
  });

  it('holds the families whose typed rows have no truthful original created_at', () => {
    expect(HELD_DECLARATIONS.map(d => d.id).sort()).toEqual(['feed_item_state', 'feed_subscription', 'personal_pin', 'scope_order']);
    for (const declaration of HELD_DECLARATIONS) {
      expect(declaration.gaps).toContain('G11');
      expect(manifest.tables[declaration.table]).toBeUndefined();
    }
  });

  it('declares the watermark as a server-enforced monotonic bigint', () => {
    expect(manifest.tables.resource_view_states.columns.viewed_activity_version).toEqual({ type: 'bigint', default: '0', monotonic: 'increase' });
    expect(manifest.tables.resource_view_states.unique).toEqual([['created_by_actor_id', 'resource_type', 'resource_id']]);
  });

  it('is rejected by the original v5 contract, which has no key_scope or column rules', () => {
    reject(manifest, 'bad_table', 'v5');
  });

  it('is deterministic and matches the generated artefacts checked into the repo', () => {
    expect(generated('ambulando-app-data.release.v5.2.json')).toBe(`${JSON.stringify(manifestArtefact(), null, 2)}\n`);
    expect(generated('ambulando-app-data.candidate.v5.2.json')).toBe(`${JSON.stringify(manifestArtefact({ candidate: true }), null, 2)}\n`);
    expect(checksum(compileReleaseManifest())).toBe(checksum(manifest));
    expect(JSON.parse(generated('ambulando-app-data.release.v5.2.json')).checksum).toBe(checksum(manifest));
  });

  it('pins the contract source the grammar mirrors', () => {
    expect(manifestArtefact().contract).toEqual({ id: 'app-data-v5', source: '76e9762', profile: 'v5.2' });
  });
});

describe('candidate manifest', () => {
  const candidate = compileCandidateManifest();

  it('compiles every declared family under the same v5.2 grammar with metadata as opaque text', () => {
    expect(Object.keys(candidate.tables)).toEqual(expect.arrayContaining(['personal_pins', 'scope_orders', 'feed_subscriptions', 'feed_item_states', 'tasks', 'task_comments', 'task_assignments', 'threads', 'messages', 'doc_comments', 'file_folders']));
    for (const declaration of DRAFT_FAMILY_DECLARATIONS) expect(candidate.tables[declaration.table].columns.metadata_json?.type ?? 'text').toBe('text');
    expect(Object.values(candidate.tables).every(table => Object.values(table.columns).every(column => column.type !== 'json' || column.schema.type))).toBe(true);
  });

  it('references the feed subscription from item state with an engine-enforced actor-scoped key', () => {
    expect(candidate.tables.feed_item_states.foreign_keys).toEqual([{ columns: ['subscription_id'], table: 'feed_subscriptions', references: ['id'], on_delete: 'restrict' }]);
    expect(candidate.tables.feed_item_states.key_scope).toBe('actor');
    expect(candidate.tables.feed_subscriptions.key_scope).toBe('actor');
  });

  it('draft policies alias only existing channel-anchored permissions', () => {
    for (const alias of Object.values(candidate.verbs)) expect(alias).toMatch(/^(channel|task|doc|file|comment|audio_note)\./);
    for (const forbidden of ['channel.manage', 'channel.grant', 'workspace.manage', 'scope.read']) {
      const bad = clone(candidate);
      bad.verbs['ambulando.channel_read'] = forbidden;
      reject(bad, 'bad_verb');
    }
  });

  it('is never what is approved: the release manifest is a strict subset', () => {
    const release = compileReleaseManifest();
    expect(Object.keys(release.tables).every(name => name in candidate.tables)).toBe(true);
    expect(Object.keys(candidate.tables).length).toBeGreaterThan(Object.keys(release.tables).length);
  });
});

describe('grammar acceptance', () => {
  const base = () => clone(compileCandidateManifest());

  it('rejects unsupported or unsafe declarations', () => {
    let m = base(); m.tables.personal_pins.columns.created_at = { type: 'timestamptz' }; reject(m, 'reserved_column');
    m = base(); m.tables.scope_orders.columns.scope_ids.schema = { type: 'array', items: { type: 'string' } }; reject(m, 'unbounded_json_array');
    m = base(); m.tables.feed_subscriptions.columns.source.schema.additionalProperties = true; reject(m, 'json_schema_must_be_closed');
    m = base(); m.tables.personal_pins.columns.resource_type.max_len = 0; reject(m, 'bad_text_bound');
    m = base(); m.tables.personal_pins.columns.id = { type: 'int' }; reject(m, 'bad_columns');
    m = base(); m.tables.personal_pins.indexes = [['missing']]; reject(m, 'bad_index');
    m = base(); m.tables.personal_pins.key_scope = 'tenant'; reject(m, 'bad_key_scope');
    m = base(); m.tables.personal_pins.policy = { mode: 'owner_only', read: 'ambulando.x' }; reject(m, 'owner_only_takes_no_verbs');
    m = base(); m.tables.personal_pins.policy.mode = 'workspace_members'; reject(m, 'unsupported_policy');
  });

  it('allows actor-to-actor foreign keys only', () => {
    let m = base();
    m.tables.feed_item_states.key_scope = 'global';
    reject(m, 'actor_key_scope_unsupported');
    m = base();
    m.tables.feed_subscriptions.key_scope = 'global';
    reject(m, 'actor_key_scope_unsupported');
    m = base();
    m.tables.personal_pins.policy.update_any = 'ambulando.x';
    reject(m, 'actor_key_scope_unsupported');
  });

  it('validates column rules like the engine', () => {
    let m = base(); m.tables.resource_view_states.columns.viewed_activity_version.monotonic = 'sideways'; reject(m, 'bad_monotonic');
    m = base(); m.tables.resource_view_states.columns.resource_type.monotonic = 'increase'; reject(m, 'bad_monotonic');
    m = base(); m.tables.tasks.columns.state.transitions = { new: ['nonexistent'] }; reject(m, 'bad_transitions');
    m = base(); m.tables.tasks.columns.state.initial = ['nonexistent']; reject(m, 'bad_initial');
    m = base(); m.tables.tasks.columns.activity_version = { type: 'bigint', server: 'counter', nullable: true }; reject(m, 'bad_server_column');
    m = base(); m.tables.tasks.columns.touched = { type: 'timestamptz', server: 'now' };
    expect(() => validateManifest(m, { profile: 'v5.2' })).not.toThrow();
    m = base(); m.tables.tasks.columns.touched = { type: 'text', max_len: 8, server: 'now' }; reject(m, 'bad_server_column');
    m = base(); m.tables.personal_pins.columns.note = { type: 'text', max_len: 8, nullable: true, monotonic: 'increase' }; reject(m, 'bad_monotonic');
  });

  it('accepts owner_or_grant only through the closed adapter or an app-owned grants table', () => {
    const owned = () => {
      const m = clone(compileReleaseManifest());
      m.tables.grants = { profile: 'MR', columns: { id: { type: 'uuid' }, grantee_id: { type: 'uuid', immutable: true }, can_write: { type: 'bool', default: false } }, indexes: [], policy: { mode: 'owner_only' } };
      m.tables.notes = { profile: 'MR', columns: { id: { type: 'uuid' }, owner_id: { type: 'uuid', immutable: true }, body: { type: 'text', max_len: 64 } }, indexes: [], policy: { mode: 'owner_or_grant', owner_column: 'owner_id', grants: { table: 'grants', grantee_column: 'grantee_id', write_column: 'can_write' } } };
      return m;
    };
    expect(() => validateManifest(owned(), { profile: 'v5.2' })).not.toThrow();
    let m = owned(); m.tables.notes.policy.delegation = 'daily_scope'; reject(m, 'bad_owner_or_grant_policy');
    m = owned(); delete m.tables.notes.policy.grants; m.tables.notes.policy.delegation = 'unknown'; reject(m, 'bad_owner_or_grant_policy');
    m = owned(); delete m.tables.notes.policy.grants; m.tables.notes.policy.delegation = 'daily_scope';
    expect(() => validateManifest(m, { profile: 'v5.2' })).not.toThrow();
    m = owned(); m.tables.grants.policy = { mode: 'owner_or_grant', owner_column: 'grantee_id', delegation: 'daily_scope' }; reject(m, 'bad_grants_table');
    m = owned(); m.tables.notes.policy.grants.read_column = undefined; m.tables.notes.policy.grants.write_column = undefined; reject(m, 'bad_grants_table');
    m = owned(); m.tables.notes.policy.grants.write_column = 'grantee_id'; reject(m, 'bad_grants_table');
  });

  it('is additive-only across manifest versions', () => {
    const v1 = compileReleaseManifest(1);
    const added = clone(v1); added.version = 2;
    added.tables.resource_view_states.columns.note = { type: 'text', max_len: 64, nullable: true };
    expect(() => assertAdditive(v1, added)).not.toThrow();
    const withTable = clone(added); withTable.tables.scope_orders = clone(compileCandidateManifest().tables.scope_orders);
    expect(() => assertAdditive(added, withTable)).not.toThrow();

    const mutate = fn => { const next = clone(v1); next.version = 2; fn(next); return next; };
    expect(() => assertAdditive(v1, mutate(m => { delete m.tables.resource_view_states; }))).toThrow(/^non_additive/);
    expect(() => assertAdditive(v1, mutate(m => { delete m.tables.resource_view_states.columns.scope_id; }))).toThrow(/^non_additive/);
    expect(() => assertAdditive(v1, mutate(m => { m.tables.resource_view_states.columns.resource_type.enum = ['thread']; }))).toThrow(/^non_additive/);
    expect(() => assertAdditive(v1, mutate(m => { m.tables.resource_view_states.key_scope = 'global'; }))).toThrow(/^non_additive/);
    expect(() => assertAdditive(v1, mutate(m => { delete m.tables.resource_view_states.columns.viewed_activity_version.monotonic; }))).toThrow(/^non_additive/);
    expect(() => assertAdditive(v1, mutate(m => { m.tables.resource_view_states.columns.extra = { type: 'bool' }; }))).toThrow(/^new_column_needs_default/);
  });
});

describe('inventory', () => {
  it('declares exactly the families classified generic, held or draft, and their gaps agree', () => {
    const declared = id => [...FAMILY_DECLARATIONS, ...DRAFT_FAMILY_DECLARATIONS].find(d => d.id === id);
    for (const entry of RECORD_FAMILY_INVENTORY) {
      for (const gap of entry.gaps) expect(GAPS[gap], `${entry.family} ${gap}`).toBeTruthy();
      if (['generic', 'held', 'draft'].includes(entry.disposition)) {
        const declaration = declared(entry.family);
        expect(declaration, entry.family).toBeTruthy();
        expect(declaration.typed.table).toBe(entry.table);
        expect(declaration.gaps, entry.family).toEqual(entry.gaps);
        expect(declaration.stage).toBe(entry.disposition === 'draft' ? 2 : 1);
        expect(declaration.activation === 'activated', entry.family).toBe(entry.disposition === 'generic');
      } else {
        expect(declared(entry.family), entry.family).toBeFalsy();
      }
    }
  });

  it('never reports a full migration and accounts for all 23 record families', () => {
    const status = migrationStatus();
    expect(status.total_record_families).toBe(23);
    expect(status.generic).toEqual(['resource_view_state']);
    expect(status.held).toHaveLength(4);
    expect(status.draft).toHaveLength(7);
    expect(status.typed_compat.length).toBeGreaterThan(0);
    expect(status.generic.length + status.held.length + status.draft.length + status.typed_compat.length + status.authority.length).toBe(23);
    expect(status.full_migration).toBe(false);
  });

  it.skipIf(!TOWER)('covers every record family the configured tower checkout syncs', () => {
    const source = fs.readFileSync(path.join(TOWER, 'src/services/flightdeck-record-families.ts'), 'utf8');
    const tower = Object.entries(JSON.parse(source.slice(source.indexOf('{'), source.lastIndexOf('}') + 1)));
    expect(RECORD_FAMILY_INVENTORY.map(f => f.family).sort()).toEqual(tower.map(([family]) => family).sort());
    for (const [family, table] of tower) expect(RECORD_FAMILY_INVENTORY.find(f => f.family === family).table).toBe(table);
  });
});

describe('tower validator parity (optional integration)', () => {
  it.skipIf(!TOWER)('the configured tower checkout accepts every generated artefact with the same checksum', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-data-tower-'));
    const script = path.join(root, 'validate.ts');
    fs.writeFileSync(script, [
      `import { validateManifest } from ${JSON.stringify(path.join(TOWER, 'src/app-data/manifest.ts'))};`,
      `import { nativeDigest } from ${JSON.stringify(path.join(TOWER, 'src/services/app-db-native.ts'))};`,
      "import fs from 'node:fs';",
      'const out = [];',
      'for (const file of process.argv.slice(2)) { const a = JSON.parse(fs.readFileSync(file, "utf8")); validateManifest(a.manifest); out.push([a.kind, a.manifest.version, nativeDigest(a.manifest) === a.checksum]); }',
      'console.log(JSON.stringify(out));',
    ].join('\n'));
    const env = {
      ...process.env, NSTACK_SETUP_DIRECTORY: '/nonexistent-validator-only', STORAGE_S3_ACCESS_KEY: 'x', STORAGE_S3_SECRET_KEY: 'x', DB_USER: 'x', DB_PASSWORD: 'x',
      DB_HOST: '127.0.0.1', DB_NAME: 'x', DB_PORT: '1', FLIGHT_DECK_PG_APP_NPUB: 'npub1x',
    };
    const files = fs.readdirSync(generatedDir).filter(f => f.endsWith('.json')).sort().map(f => path.join(generatedDir, f));
    const result = spawnSync('bun', [script, ...files], { cwd: TOWER, env, encoding: 'utf8' });
    fs.rmSync(root, { recursive: true, force: true });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual([
      ['candidate', 1, true], ['release', 1, true], ['release', 2, true], ['release', 3, true],
    ]);
  });
});
