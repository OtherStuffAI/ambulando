import { describe, expect, it } from 'vitest';
import Ajv from 'ajv';
import { channelRoutinesDeclaration } from '../src/app-data/routines-channel.js';
import { checksum } from '../src/app-data/grammar.js';
import { INBOX_COMPATIBILITY } from '../src/app-data/inbox-protocol.js';
import first from '../src/app-data/generated/ambulando-app-data.release.v5.2.json';
import second from '../src/app-data/generated/ambulando-app-data.release.v5.3.json';
import held from '../src/app-data/generated/ambulando-app-data.release.v5.4.json';
import inbox from './fixtures/routines-channel/shipped-3.json';
import chief from './fixtures/routines-channel/shipped-4.json';
import shipped from './fixtures/routines-channel/shipped-5.json';

describe('offline channel declaration', () => {
  it('verifies every shipped edge and distinguishes both competing drafts', () => {
    let previous;
    for (const [index, item] of [first, second, inbox, chief, shipped].entries()) {
      const digest = checksum(item.manifest);
      expect(digest).toBe(item.checksum ?? item.manifest_sha256);
      expect(item.manifest.version).toBe(index + 1);
      if (index >= 2) {
        expect(item.manifest_version).toBe(index + 1);
        expect(item.install_from).toEqual([previous]);
      }
      previous = { manifest_version: index + 1, manifest_sha256: digest };
    }
    const provider = INBOX_COMPATIBILITY.find(p => p.storageVersion === '3');
    expect(provider.storageChecksum).toBe('835d0fa72e64f168213251594d6dfe12c0a6b0e94b7f4a9290cda34617adadbc');
    expect(new Set([provider.storageChecksum, checksum(held.manifest), inbox.manifest_sha256]).size).toBe(3);
    for (const base of [held.manifest, chief.manifest, inbox.manifest, { ...shipped.manifest, verbs: {} }])
      expect(() => channelRoutinesDeclaration(base)).toThrow('storage 5');
  });

  it('returns an independent unnumbered extension without changing prior contracts', () => {
    const original = structuredClone(shipped.manifest);
    const result = channelRoutinesDeclaration(shipped.manifest);
    expect(result).not.toHaveProperty('version');
    expect(result.legacy_read_version).toBe(1);
    expect(Object.keys(original.tables)).toHaveLength(14);
    for (const [name, table] of Object.entries(original.tables)) expect(result.tables[name]).toEqual(table);
    expect(result.verbs).toEqual({ ...original.verbs,
      'ambulando.routine_read': 'channel.read', 'ambulando.routine_write': 'channel.write' });
    expect(result.tables.routines.columns).not.toHaveProperty('active_approval_id');
    expect(result.tables).not.toHaveProperty('routine_approvals');
    expect(result.tables.routine_runs.foreign_keys).toContainEqual(expect.objectContaining({ table: 'routine_decisions' }));
    result.tables.cos_topics.profile = 'changed';
    result.tables.routine_editions.columns.id.type = 'changed';
    expect(shipped.manifest).toEqual(original);
    expect(channelRoutinesDeclaration(original).tables.routine_editions.columns.id.type).toBe('uuid');
  });

  it('requires all review fields recursively and bounds executable content', () => {
    const tables = channelRoutinesDeclaration(shipped.manifest).tables;
    const edition = tables.routine_editions;
    expect(edition.profile).toBe('IH');
    const { max_bytes, schema } = edition.columns.payload;
    expect(max_bytes).toBe(65536);
    new Ajv({ strict: true }).compile(schema);
    for (const object of [schema, schema.properties.steps.items, schema.properties.triggers.items]) {
      expect(object.additionalProperties).toBe(false);
      expect(object.required).toEqual(Object.keys(object.properties));
    }
    expect(schema.required).toEqual(expect.arrayContaining(['version_id', 'version_no', 'routine_id',
      'assigned_device_id', 'permissions', 'inputs_json', 'outputs_json', 'steps', 'triggers']));
    expect(schema.properties.steps.items.required).toEqual(expect.arrayContaining([
      'permissions', 'depends_on', 'config_json', 'function_source', 'kind']));
    expect(tables.routine_decisions.policy).toEqual({ mode: 'container', read: 'ambulando.routine_read',
      approval: { kind: 'decision', grants: 'routine_assignments', versions: 'routine_editions' } });
  });
});
