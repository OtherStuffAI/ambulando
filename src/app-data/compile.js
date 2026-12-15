import inboxRelease from './generated/ambulando-app-data.release.v5.3.json' with { type: 'json' };
import { ROUTINE_VERBS, routinesTables } from './routines.js';
import { ACTIVATION, APP_SLUG, DRAFT_FAMILY_DECLARATIONS, DRAFT_VERBS, FAMILY_DECLARATIONS } from './declarations.js';
import { APP_DATA_CONTRACT, ROUTINES_CONTRACT, assertAdditive, checksum, validateManifest } from './grammar.js';

// Frozen browser release and candidate. Later storage releases have separate activation gates.
export const MANIFEST_VERSION = 1;

export const ACTIVATED_DECLARATIONS = Object.freeze(FAMILY_DECLARATIONS.filter(d => d.activation === ACTIVATION.ACTIVATED));
export const HELD_DECLARATIONS = Object.freeze(FAMILY_DECLARATIONS.filter(d => d.activation !== ACTIVATION.ACTIVATED));

function compileTable(declaration) {
  const table = {
    profile: declaration.profile,
    ...(declaration.key_scope ? { key_scope: declaration.key_scope } : {}),
    columns: structuredClone(declaration.columns),
    indexes: structuredClone(declaration.indexes || []),
    policy: { ...declaration.policy },
  };
  if (declaration.unique?.length) table.unique = structuredClone(declaration.unique);
  if (declaration.foreign_keys?.length) table.foreign_keys = structuredClone(declaration.foreign_keys);
  for (const key of ['resource_key', 'edit_session_required', 'revision_history', 'signed_envelopes']) {
    if (Object.hasOwn(declaration, key)) table[key] = structuredClone(declaration[key]);
  }
  return table;
}

function compile(declarations, verbs, version) {
  return {
    version,
    app_slug: APP_SLUG,
    verbs: { ...verbs },
    tables: Object.fromEntries(declarations.map(d => [d.table, compileTable(d)])),
  };
}

// The release manifest: only ACTIVATED families. Held and draft families are not
// part of what NStack is asked to approve, so approval of this manifest cannot be
// mistaken for a migration of them.
export function compileReleaseManifest(version = MANIFEST_VERSION) {
  return validateManifest(compile(ACTIVATED_DECLARATIONS, {}, version), { profile: APP_DATA_CONTRACT.profile });
}

// Every declared family (activated + held + stage-2 drafts) in one manifest. Used as
// the grammar acceptance fixture and the review artefact for future activation; it is
// never staged. Free-form metadata is bounded opaque text, so the same v5.2 grammar
// accepts it (no open-JSON profile).
export function compileCandidateManifest(version = MANIFEST_VERSION) {
  return validateManifest(compile([...FAMILY_DECLARATIONS, ...DRAFT_FAMILY_DECLARATIONS], DRAFT_VERBS, version), { profile: APP_DATA_CONTRACT.profile });
}

const familyEntry = d => ({
  family: d.id, table: d.table, typed_family: d.typed.family, typed_table: d.typed.table, stage: d.stage,
  activation: d.activation ?? 'draft', policy: d.policy.mode, gaps: d.gaps,
});

// Versioned, checksum-pinned artefact handed to provisioning and native clients.
// `checksum` is sha-256 over the canonical (sorted-key) manifest JSON, the same
// value NStack reports as manifest_sha256 from GET .../capabilities.
export function manifestArtefact({ candidate = false } = {}) {
  const manifest = candidate ? compileCandidateManifest() : compileReleaseManifest();
  return {
    format: 'ambulando_app_data_manifest',
    contract: APP_DATA_CONTRACT,
    kind: candidate ? 'candidate' : 'release',
    manifest_version: manifest.version,
    checksum: checksum(manifest),
    families: (candidate ? [...FAMILY_DECLARATIONS, ...DRAFT_FAMILY_DECLARATIONS] : ACTIVATED_DECLARATIONS).map(familyEntry),
    manifest,
  };
}

export const declarationForFamily = id => [...FAMILY_DECLARATIONS, ...DRAFT_FAMILY_DECLARATIONS].find(d => d.id === id) || null;
export const declarationForTable = table => [...FAMILY_DECLARATIONS, ...DRAFT_FAMILY_DECLARATIONS].find(d => d.table === table) || null;
export const isActivated = id => ACTIVATED_DECLARATIONS.some(d => d.id === id);

// Separate from the browser activation registry. The inbox discovers storage
// through read 1, including after a successor adds explicit read profiles.
export function routinesRelease() {
  const base = inboxRelease.manifest;
  if (base.version !== 2 || base.app_slug !== APP_SLUG || checksum(base) !== inboxRelease.checksum) throw Error('invalid_inbox_release');
  const manifest = structuredClone(base);
  manifest.version++;
  for (const [verb, alias] of Object.entries(ROUTINE_VERBS)) {
    if (Object.hasOwn(manifest.verbs, verb)) throw Error('routine_verb_collision');
    manifest.verbs[verb] = alias;
  }
  const families = structuredClone(inboxRelease.families);
  for (const [table, declaration] of Object.entries(routinesTables())) {
    if (Object.hasOwn(manifest.tables, table)) throw Error('routine_table_collision');
    // These declarations are already wire-shaped. Never drop an unknown
    // constraint during compilation before validation gets to see it.
    manifest.tables[table] = declaration;
    families.push({ family: table, table, activation: 'held', policy: declaration.policy.mode });
  }
  validateManifest(manifest, ROUTINES_CONTRACT);
  for (const table of Object.keys(manifest.tables)) {
    if (!Object.hasOwn(base.tables, table)) manifest.tables[table] = compileTable(manifest.tables[table]);
  }
  assertAdditive(base, manifest);
  return {
    format: inboxRelease.format,
    contract: ROUTINES_CONTRACT,
    kind: 'release',
    manifest_version: manifest.version,
    checksum: checksum(manifest),
    families,
    manifest,
  };
}
