import { ACTIVATION, APP_SLUG, DRAFT_FAMILY_DECLARATIONS, DRAFT_VERBS, FAMILY_DECLARATIONS } from './declarations.js';
import { APP_DATA_CONTRACT, checksum, validateManifest } from './grammar.js';

// Bump when a released manifest changes. Every released version must stay an
// additive successor of the previous one (see assertAdditive in grammar.js).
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
