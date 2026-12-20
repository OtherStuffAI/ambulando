// Generates the shared chain-selection, status and access-rule vectors for
// Ambulando Agents r3 (contract draft 3 selection section). Expected outcomes
// are stated by hand here; sol tests/agents-channel.test.js checks the
// reference rules against them, and the Mac/Android ports consume the same file.
//   node scripts/generate-agents-selection-vectors.mjs tests/fixtures/agents-channel/vectors.json   (merges keys in place)
import { readFileSync, writeFileSync } from 'node:fs';

const id = n => { const d = String(n % 10); const h = String.fromCharCode(97 + Math.floor(n / 10)); return `${h}${d.repeat(7)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`; };
const OWNER = id(7), DELEGATE = id(6), STRANGER = id(5), OTHER_OWNER = id(4);
const AGENT = id(1), HOME = id(2), BINDING = id(3), OTHER_BINDING = id(13);
const NPUB_A = 'npub10xlxvlhemja6c4dqv22uapctqupfhlxm9h8z3k2e72q4k9hcz7vqpkge6d';
const MAX = 2147483647;

let clock = 0;
function edition(n, { by = OWNER, owner = OWNER, kind = 'create', rev = 1, base = '', binding = BINDING, instructors = [NPUB_A], folders, internet = 'off' } = {}) {
  clock += 1;
  return {
    id: id(n), owner_id: owner, created_by_actor_id: by, created_at: `2026-12-20T00:00:${String(clock).padStart(2, '0')}Z`,
    payload: {
      schema: 'ambulando.agent-edition.v1', agent_id: AGENT, revision_no: rev, kind, base_edition_id: base,
      home_workspace_id: HOME, machine_binding_id: binding, name: 'Researcher', harness: 'claude_code', model_id: '',
      instructors, internet, folders: folders ?? [{ path: '/agents/researcher', mode: 'read_write' }],
      template: { ref: 'ambulando-agent', version: '1' },
    },
  };
}
const c = (name, note, rows, { delegates = [DELEGATE], applied = '' }, expected) => {
  clock = 0;
  return { name, note, owner_id: OWNER, agent_id: AGENT, delegates, applied_edition_id: applied, editions: rows(), expected };
};

const selection = [
  c('empty', 'no rows: nothing requested, the first edition is revision 1 with no base',
    () => [], {}, { edition: '', path: [], rejected: [], conflicts: [], ignored: [], baseline: '', next: { base_edition_id: '', revision_no: 1 } }),
  c('max-int untrusted', 'unauthorised rows at the maximum integer and at the valid next number reserve nothing',
    () => [edition(10), edition(11, { by: STRANGER, kind: 'edit', rev: MAX, base: id(10) }), edition(12, { by: STRANGER, kind: 'edit', rev: 2, base: id(10) }),
      edition(13, { by: DELEGATE, kind: 'edit', rev: MAX, base: id(10) }), edition(14, { kind: 'edit', rev: 2, base: id(10) })],
    {}, { edition: id(14), path: [id(10), id(14)], rejected: [id(12)], conflicts: [], ignored: [id(11), id(13)], baseline: id(14),
      next: { base_edition_id: id(14), revision_no: 3 } }),
  c('max-int base chain', 'a chain grown from an ignored maximum-integer row stays ignored',
    () => [edition(10), edition(11, { kind: 'edit', rev: MAX, base: id(10) }), edition(12, { kind: 'edit', rev: 2, base: id(11) })],
    {}, { edition: id(10), path: [id(10)], rejected: [], conflicts: [], ignored: [id(11), id(12)], baseline: id(10),
      next: { base_edition_id: id(10), revision_no: 2 } }),
  c('revoke after applied', 'revocation keeps the applied delegate edition and rejects its pending child; nothing rolls back',
    () => [edition(10), edition(11, { by: DELEGATE, kind: 'edit', rev: 2, base: id(10) }), edition(12, { by: DELEGATE, kind: 'edit', rev: 3, base: id(11) })],
    { delegates: [], applied: id(11) }, { edition: id(11), path: [id(10), id(11)], rejected: [id(12)], conflicts: [], ignored: [], baseline: id(11),
      next: { base_edition_id: id(11), revision_no: 3 } }),
  c('revoked grantee max-int', 'a grantee squats the maximum revision while authorised, then is revoked: the applied edit stays, the squat reserves nothing and the owner continues from the chain head',
    () => [edition(10), edition(11, { by: DELEGATE, kind: 'edit', rev: 2, base: id(10) }), edition(12, { by: DELEGATE, kind: 'edit', rev: MAX, base: id(11) }),
      edition(13, { by: DELEGATE, kind: 'edit', rev: 3, base: id(11) }), edition(14, { kind: 'edit', rev: 3, base: id(11) }),
      edition(15, { kind: 'edit', rev: MAX, base: id(11) })],
    { delegates: [], applied: id(11) }, { edition: id(14), path: [id(10), id(11), id(14)], rejected: [id(13)], conflicts: [], ignored: [id(12), id(15)],
      baseline: id(14), next: { base_edition_id: id(14), revision_no: 4 } }),
  c('revoke before applied', 'a revoked delegate edition that was never applied is rejected; the owner chain stands',
    () => [edition(10), edition(11, { by: DELEGATE, kind: 'edit', rev: 2, base: id(10) })],
    { delegates: [] }, { edition: id(10), path: [id(10)], rejected: [id(11)], conflicts: [], ignored: [], baseline: id(10),
      next: { base_edition_id: id(10), revision_no: 2 } }),
  c('stale sibling', 'two authorised edits on the same base: owner over delegate; the loser is a surfaced conflict and its child is stale',
    () => [edition(10), edition(11, { by: DELEGATE, kind: 'edit', rev: 2, base: id(10) }), edition(12, { kind: 'edit', rev: 2, base: id(10) }),
      edition(13, { by: DELEGATE, kind: 'edit', rev: 3, base: id(11) })],
    {}, { edition: id(12), path: [id(10), id(12)], rejected: [], conflicts: [{ id: id(11), base_edition_id: id(10), winner_id: id(12) }],
      ignored: [id(13)], baseline: id(12), next: { base_edition_id: id(12), revision_no: 3 } }),
  c('stale base', 'an edit whose base is an older chain edition conflicts with the existing child; a wrong number is ignored',
    () => [edition(10), edition(11, { kind: 'edit', rev: 2, base: id(10) }), edition(12, { kind: 'edit', rev: 3, base: id(11) }),
      edition(13, { by: DELEGATE, kind: 'edit', rev: 2, base: id(10) }), edition(14, { by: DELEGATE, kind: 'edit', rev: 4, base: id(11) })],
    {}, { edition: id(12), path: [id(10), id(11), id(12)], rejected: [], conflicts: [{ id: id(13), base_edition_id: id(10), winner_id: id(11) }],
      ignored: [id(14)], baseline: id(12), next: { base_edition_id: id(12), revision_no: 4 } }),
  c('applied sibling wins', 'the applied path outranks an earlier owner sibling',
    () => [edition(10), edition(11, { kind: 'edit', rev: 2, base: id(10) }), edition(12, { kind: 'edit', rev: 2, base: id(10) })],
    { applied: id(12) }, { edition: id(12), path: [id(10), id(12)], rejected: [], conflicts: [{ id: id(11), base_edition_id: id(10), winner_id: id(12) }],
      ignored: [], baseline: id(12), next: { base_edition_id: id(12), revision_no: 3 } }),
  c('equal authority siblings', 'same authority: the earliest server time wins',
    () => [edition(10), edition(11, { by: DELEGATE, kind: 'edit', rev: 2, base: id(10) }), edition(12, { by: DELEGATE, kind: 'edit', rev: 2, base: id(10) })],
    {}, { edition: id(11), path: [id(10), id(11)], rejected: [], conflicts: [{ id: id(12), base_edition_id: id(10), winner_id: id(11) }],
      ignored: [], baseline: id(10), next: { base_edition_id: id(11), revision_no: 3 } }),
  c('foreign and invalid rows', 'rows of another owner and rows failing the consumer checks are dropped before selection',
    () => [edition(10), edition(11, { owner: OTHER_OWNER, by: OTHER_OWNER, kind: 'edit', rev: 2, base: id(10) }),
      edition(12, { kind: 'edit', rev: 2, base: id(10), instructors: [NPUB_A.toUpperCase()] }),
      edition(13, { kind: 'edit', rev: 2, base: id(10), folders: [{ path: '/a/../b', mode: 'read_only' }] })],
    {}, { edition: id(10), path: [id(10)], rejected: [], conflicts: [], ignored: [], baseline: id(10), next: { base_edition_id: id(10), revision_no: 2 } }),
  c('edit must keep binding', 'an edit naming another binding does not follow the root',
    () => [edition(10), edition(11, { kind: 'edit', rev: 2, base: id(10), binding: OTHER_BINDING })],
    {}, { edition: id(10), path: [id(10)], rejected: [], conflicts: [], ignored: [id(11)], baseline: id(10), next: { base_edition_id: id(10), revision_no: 2 } }),
  c('delegate promote', 'promote is owner-only: a delegate promote is rejected, the owner promote follows the backup',
    () => [edition(10, { kind: 'backup' }), edition(11, { by: DELEGATE, kind: 'promote', rev: 2, base: id(10) }), edition(12, { kind: 'promote', rev: 2, base: id(10) })],
    {}, { edition: id(12), path: [id(10), id(12)], rejected: [id(11)], conflicts: [], ignored: [], baseline: id(12), next: { base_edition_id: id(12), revision_no: 3 } }),
  c('backup only', 'a passive backup is never requested, but the next writer extends it',
    () => [edition(10, { kind: 'backup' })],
    {}, { edition: '', path: [id(10)], rejected: [], conflicts: [], ignored: [], baseline: '', next: { base_edition_id: id(10), revision_no: 2 } }),
];

clock = 0;
const status = (n, { by = OWNER, owner = OWNER, agent = AGENT, payloadAgent = agent, state = 'applied' } = {}) => {
  clock += 1;
  return { id: id(n), owner_id: owner, created_by_actor_id: by, created_at: `2026-12-20T00:01:${String(clock).padStart(2, '0')}Z`, agent_id: agent,
    payload: { schema: 'ambulando.agent-status.v1', agent_id: payloadAgent, machine_binding_id: BINDING, requested_edition_id: id(10), requested_revision_no: 1,
      applied_edition_id: state === 'applied' ? id(10) : '', applied_revision_no: state === 'applied' ? 1 : 0, state, reason: '', agent_npub: '' } };
};
const statusSelection = [
  { name: 'forged status', note: 'only the newest owner-written row in the owner scope counts; delegate, stranger, foreign-owner and mismatched rows never do',
    owner_id: OWNER, agent_id: AGENT,
    rows: [status(20, { state: 'awaiting_local_approval' }), status(21, { by: DELEGATE }), status(22, { by: STRANGER }), status(23, { owner: OTHER_OWNER, by: OTHER_OWNER }),
      status(24, { payloadAgent: id(19) })],
    expected: id(20) },
  { name: 'no owner status', note: 'forged rows alone show no status', owner_id: OWNER, agent_id: AGENT,
    rows: [status(21, { by: DELEGATE }), status(22, { by: STRANGER })], expected: '' },
];

const settings = (folders, instructors = [NPUB_A], internet = 'off') => ({ internet, folders, instructors });
const NPUB_B = 'npub1ccz8l9zpa47k6vz9gphftsrumpw80rjt3nhnefat4symjhrsnmjs38mnyd'; // approved synthetic fixture npub
const accessRules = [
  { name: 'trailing and repeated slashes are the same folder', applied: settings([{ path: '/a', mode: 'read_write' }]), next: settings([{ path: '//a/', mode: 'read_write' }]), expected: false },
  { name: 'sub-folder of an applied folder is a new folder', applied: settings([{ path: '/a', mode: 'read_write' }]), next: settings([{ path: '/a/b', mode: 'read_only' }]), expected: true },
  { name: 'parent of an applied folder is a new folder', applied: settings([{ path: '/a/b', mode: 'read_write' }]), next: settings([{ path: '/a', mode: 'read_only' }]), expected: true },
  { name: 'read_only to read_write after normalisation', applied: settings([{ path: '/a/b/', mode: 'read_only' }]), next: settings([{ path: '/a//b', mode: 'read_write' }]), expected: true },
  { name: 'folders are case-sensitive', applied: settings([{ path: '/A', mode: 'read_write' }]), next: settings([{ path: '/a', mode: 'read_only' }]), expected: true },
  { name: 'reordered instructors are not new', applied: settings([], [NPUB_A, NPUB_B]), next: settings([], [NPUB_B, NPUB_A]), expected: false },
  { name: 'removing an instructor is not an expansion', applied: settings([], [NPUB_A, NPUB_B]), next: settings([], [NPUB_B]), expected: false },
  { name: 'replacing an instructor is an expansion', applied: settings([], [NPUB_A]), next: settings([], [NPUB_B]), expected: true },
  { name: 'dot-dot component is invalid', applied: settings([]), next: settings([{ path: '/a/../b', mode: 'read_only' }]), expected: 'invalid' },
  { name: 'relative path is invalid', applied: settings([]), next: settings([{ path: 'a', mode: 'read_only' }]), expected: 'invalid' },
  { name: 'duplicate folders after normalisation are invalid', applied: settings([]), next: settings([{ path: '/a', mode: 'read_only' }, { path: '/a/', mode: 'read_write' }]), expected: 'invalid' },
  { name: 'uppercase instructor npub is invalid', applied: settings([]), next: settings([], [NPUB_A.toUpperCase()]), expected: 'invalid' },
  { name: 'instructor with a non-bech32 character is invalid', applied: settings([]), next: settings([], [`${NPUB_A.slice(0, -1)}b`]), expected: 'invalid' },
  { name: 'truncated instructor npub is invalid', applied: settings([]), next: settings([], [NPUB_A.slice(0, -1)]), expected: 'invalid' },
  { name: 'duplicate instructors are invalid', applied: settings([]), next: settings([], [NPUB_A, NPUB_A]), expected: 'invalid' },
];

// Delegates: live owner-created grants with read and write, to a current workspace member only.
// members null means the caller has no member set: no delegates (fail closed, "error").
const grant = (n, grantee, over = {}) => ({ id: id(n), grantee_id: grantee, created_by_actor_id: OWNER, can_read: true, can_write: true, deleted_at: null, ...over });
const delegateCases = [
  { name: 'current member with a live owner grant', owner_id: OWNER, members: [OWNER, DELEGATE], grants: [grant(30, DELEGATE)], expected: [DELEGATE] },
  { name: 'removed member keeps no active grant', owner_id: OWNER, members: [OWNER], grants: [grant(30, DELEGATE)], expected: [] },
  { name: 'member set missing', owner_id: OWNER, members: null, grants: [grant(30, DELEGATE)], expected: 'error' },
  { name: 'grant from anyone but the owner', owner_id: OWNER, members: [OWNER, DELEGATE, STRANGER], grants: [grant(30, DELEGATE, { created_by_actor_id: STRANGER })], expected: [] },
  { name: 'read-only grant', owner_id: OWNER, members: [OWNER, DELEGATE], grants: [grant(30, DELEGATE, { can_write: false })], expected: [] },
  { name: 'tombstoned grant', owner_id: OWNER, members: [OWNER, DELEGATE], grants: [grant(30, DELEGATE, { deleted_at: '2026-12-20T00:00:00Z' })], expected: [] },
  { name: 'only current members of several grantees', owner_id: OWNER, members: [OWNER, DELEGATE], grants: [grant(30, DELEGATE), grant(31, STRANGER)], expected: [DELEGATE] },
];

// Consent dedup: one consent per owner, author and exact assignment pins (channel, routine, version, decision,
// binding, payload_sha256); the earliest by server time, then id, is kept.
const consentBase = { owner_id: OWNER, created_by_actor_id: DELEGATE, channel_id: id(40), routine_id: id(41), version_id: id(42),
  decision_id: id(43), binding_id: BINDING, payload_sha256: 'f'.repeat(64) };
const consent = (n, second, over = {}) => ({ ...consentBase, id: id(n), created_at: `2026-12-20T00:02:${String(second).padStart(2, '0')}Z`, ...over });
const consentDedup = [
  { name: 'equal consents keep the earliest', consents: [consent(50, 3), consent(51, 1), consent(52, 2)], expected: [id(51)] },
  { name: 'equal time keeps the lower id', consents: [consent(52, 1), consent(51, 1)], expected: [id(51)] },
  ...['channel_id', 'routine_id', 'version_id', 'decision_id', 'binding_id'].map(pin => ({
    name: `different ${pin} is a different assignment`, consents: [consent(50, 1), consent(51, 2, { [pin]: id(49) })], expected: [id(50), id(51)] })),
  { name: 'different payload_sha256 is a different edition', consents: [consent(50, 1), consent(51, 2, { payload_sha256: 'e'.repeat(64) })], expected: [id(50), id(51)] },
  { name: 'different author is kept', consents: [consent(50, 1), consent(51, 2, { created_by_actor_id: OWNER })], expected: [id(50), id(51)] },
  { name: 'different owner is kept', consents: [consent(50, 1), consent(51, 2, { owner_id: OTHER_OWNER })], expected: [id(50), id(51)] },
];

const file = process.argv[2];
const vectors = JSON.parse(readFileSync(file, 'utf8'));
Object.assign(vectors, { contract: 'ambulando-agents-r3 draft 5 (frozen schema), C1 rules, selection draft 3', selection, status_selection: statusSelection, access_rules: accessRules, delegates: delegateCases, consent_dedup: consentDedup });
writeFileSync(file, `${JSON.stringify(vectors, null, 2)}\n`);
console.log(`selection ${selection.length}, status_selection ${statusSelection.length}, access_rules ${accessRules.length}`);
