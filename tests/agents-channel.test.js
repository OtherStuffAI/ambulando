import { describe, expect, it } from 'vitest';
import Ajv from 'ajv';
import { agentsRelease, channelAgentsDeclaration, STORAGE_SIX } from '../src/app-data/agents-channel.js';
import { authorAuthority, consentEnables, consentEvent, expandsAccess, payloadDigest, requestedEdition } from '../src/app-data/agents-contract.js';
import { channelRoutinesDeclaration } from '../src/app-data/routines-channel.js';
import { checksum } from '../src/app-data/grammar.js';
import five from './fixtures/routines-channel/shipped-5.json';
import six from './fixtures/routines-channel/shipped-6.json';
import release from './fixtures/agents-channel/release-7.json';
import vectors from './fixtures/agents-channel/vectors.json';

const ADDED = ['agent_decisions', 'agent_delegations', 'agent_editions', 'agent_status', 'routine_trigger_consents'];
const id = n => `${String(n).repeat(8)}-${String(n).repeat(4)}-4${String(n).repeat(3)}-8${String(n).repeat(3)}-${String(n).repeat(12)}`;
const edition = (over = {}) => ({
  schema: 'ambulando.agent-edition.v1', agent_id: id(1), revision_no: 1, kind: 'create', base_edition_id: '',
  home_workspace_id: id(2), machine_binding_id: id(3), name: 'Researcher', harness: 'claude_code',
  model_id: 'claude-opus-5-5', instructors: ['npub10xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqpkge6d'],
  internet: 'off', folders: [{ path: '/agents/researcher', mode: 'read_write' }],
  template: { ref: 'ambulando-agent', version: '1' }, ...over,
});

describe('Agents storage 7', () => {
  it('builds on the exact shipped storage 6, itself reproducible from storage 5', () => {
    expect(checksum({ version: 6, ...channelRoutinesDeclaration(five.manifest) })).toBe(STORAGE_SIX);
    expect(checksum(six.manifest)).toBe(STORAGE_SIX);
    expect(six.manifest_sha256).toBe(STORAGE_SIX);
    expect(six.install_from).toEqual([{ manifest_version: 5, manifest_sha256: five.manifest_sha256 }]);
    expect(() => channelAgentsDeclaration(five.manifest)).toThrow('storage 6');
    expect(() => channelAgentsDeclaration({ ...six.manifest, verbs: {} })).toThrow('storage 6');
  });

  it('matches the committed release fixture and only adds tables and verbs', () => {
    const original = structuredClone(six.manifest);
    const result = agentsRelease(six.manifest);
    expect(result).toEqual(release.manifest);
    expect(release.manifest_sha256).toBe(checksum(result));
    expect(release.install_from).toEqual([{ manifest_version: 6, manifest_sha256: STORAGE_SIX }]);
    expect(result.version).toBe(7);
    expect(result.legacy_read_version).toBe(original.legacy_read_version);
    for (const [name, table] of Object.entries(original.tables)) expect(result.tables[name]).toEqual(table);
    expect(Object.keys(result.tables).filter(n => !(n in original.tables)).sort()).toEqual(ADDED);
    expect(result.verbs).toEqual({ ...original.verbs,
      'ambulando.agent_read': 'channel.read', 'ambulando.agent_write': 'channel.write' });
    result.tables.agent_editions.profile = 'changed';
    expect(six.manifest).toEqual(original);
  });

  it('keeps editions portable and closed', () => {
    const { tables } = agentsRelease(six.manifest);
    const { agent_editions: editions, agent_status: status } = tables;
    expect(Object.keys(editions.columns)).toEqual(['id', 'payload']);
    const ajv = new Ajv({ strict: true });
    const valid = ajv.compile(editions.columns.payload.schema);
    expect(valid(edition())).toBe(true);
    for (const extra of ['purpose', 'personality', 'agents_md', 'nsec', 'api_key', 'skills', 'harness_version', 'memory'])
      expect(valid(edition({ [extra]: 'x' }))).toBe(false);
    expect(valid(edition({ harness: 'autopilot' }))).toBe(false);
    expect(valid(edition({ internet: 'forever' }))).toBe(false);
    expect(valid(edition({ folders: [{ path: '/a', mode: 'admin' }] }))).toBe(false);
    expect(valid(edition({ template: { ref: 'other', version: '1' } }))).toBe(false);
    const { required, properties } = editionSchemaOf(editions);
    expect(required).toEqual(Object.keys(properties));
    expect(ajv.compile(status.columns.payload.schema)({
      schema: 'ambulando.agent-status.v1', agent_id: id(1), machine_binding_id: id(3), requested_edition_id: id(4),
      requested_revision_no: 2, applied_edition_id: id(5), applied_revision_no: 1, state: 'blocked',
      reason: 'owner_approval_required', agent_npub: '' })).toBe(true);
  });

  it('declares the approval pair and a server-verified consent envelope', () => {
    const { tables } = agentsRelease(six.manifest);
    expect(tables.agent_delegations.policy.approval).toEqual({ kind: 'grant', decisions: 'agent_decisions' });
    expect(tables.agent_decisions.policy.approval).toEqual({ kind: 'decision', grants: 'agent_delegations', versions: 'agent_editions' });
    const [rule] = tables.routine_trigger_consents.signed_envelopes;
    expect(rule.kind).toBe(33358);
    expect(Object.keys(rule.tags)).toEqual(['workspace', 'app', 'record', 'channel', 'routine', 'version', 'decision', 'binding', 'sha']);
    for (const column of Object.values(tables.routine_trigger_consents.columns).slice(1)) expect(column.immutable).toBe(true);
  });
});

describe('Agents contract rules', () => {
  it('detects access expansion per the shared vectors', () => {
    for (const v of vectors.expands_access) expect([v.name, expandsAccess(v.applied, v.next)]).toEqual([v.name, v.expands]);
  });

  it('recognises only the owner and live explicit delegates', () => {
    expect(authorAuthority('o', 'o', new Set())).toBe('owner');
    expect(authorAuthority('r', 'o', new Set(['r']))).toBe('delegate');
    expect(authorAuthority('x', 'o', new Set(['r']))).toBe(null);
  });

  it('follows the base chain and reports sibling conflicts', () => {
    const at = (n, payload) => ({ id: id(n), created_at: `2026-12-20T00:00:0${n}Z`, payload });
    const root = at(1, edition());
    const a = at(2, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1), model_id: 'a' }));
    const b = at(3, edition({ kind: 'edit', revision_no: 2, base_edition_id: id(1), model_id: 'b' }));
    const moved = at(4, edition({ kind: 'edit', revision_no: 3, base_edition_id: id(2), machine_binding_id: id(9) }));
    expect(requestedEdition([b, moved, a, root])).toEqual({ edition: a, conflicts: [id(3)] });
    expect(requestedEdition([a]).edition).toBe(null);
    expect(payloadDigest(root.payload)).toMatch(/^[0-9a-f]{64}$/);
  });

  it('builds the exact consent event and matches every pin', () => {
    expect(consentEvent(vectors.consent_event.input)).toEqual(vectors.consent_event.event);
    const pins = { routine_id: id(1), version_id: id(2), decision_id: id(3), binding_id: id(4), payload_sha256: 'f'.repeat(64) };
    const consent = { ...pins, consent: 'ambulando.routine-trigger-consent.v1' };
    expect(consentEnables(consent, pins, 'owner')).toBe(true);
    expect(consentEnables(consent, pins, null)).toBe(false);
    for (const key of Object.keys(pins)) expect(consentEnables(consent, { ...pins, [key]: 'other' }, 'delegate')).toBe(false);
  });
});

function editionSchemaOf(table) {
  return table.columns.payload.schema;
}
