// Offline release candidate. Execution and trust decisions stay on the host.
import { checksum } from './grammar.js';

const storageNine = '3e9873ce354fb553d1c301665ec2d81e663a3fddb7ed1b9e2ef3022932b970b3';

export function localRoutinesRelease({ manifest, manifest_version, manifest_sha256 }) {
  if (manifest_version !== 9 || manifest.version !== 9 || manifest_sha256 !== storageNine ||
      checksum(manifest) !== storageNine) throw new Error('Expected exact Ambulando storage 9');

  const next = structuredClone(manifest);
  next.version = 10;
  // Keep application JSON opaque. The byte limit includes JSON string escaping.
  const records = (profile, policy) => ({
    profile, indexes: [['id']], policy: structuredClone(policy),
    columns: {
      id: { type: 'uuid' },
      payload: { type: 'json', max_bytes: 65536, schema: { type: 'string', maxLength: 65536 } },
    },
  });
  next.tables.routine_declarations = records('MR', next.tables.routines.policy);
  next.tables.routine_history = records('IH', next.tables.routine_editions.policy);
  return {
    manifest_version: next.version, manifest_sha256: checksum(next),
    install_from: [{ manifest_version, manifest_sha256 }], manifest: next,
  };
}
