// Regenerates the offline v7 Agents release fixture from the shipped storage 6.
// Usage: bun scripts/generate-agents-release.mjs [--check]
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { agentsRelease, STORAGE_SIX } from '../src/app-data/agents-channel.js';
import { checksum } from '../src/app-data/grammar.js';

const root = resolve(import.meta.dir, '..');
const shippedPath = resolve(root, 'tests/fixtures/routines-channel/shipped-6.json');
const releasePath = resolve(root, 'tests/fixtures/agents-channel/release-7.json');
const shipped = JSON.parse(readFileSync(shippedPath, 'utf8'));
if (checksum(shipped.manifest) !== STORAGE_SIX || shipped.manifest_sha256 !== STORAGE_SIX)
  throw new Error('shipped-6 fixture does not match storage 6');
const manifest = agentsRelease(shipped.manifest);
const release = {
  manifest_version: 7, manifest_sha256: checksum(manifest),
  install_from: [{ manifest_version: 6, manifest_sha256: STORAGE_SIX }], manifest,
};
const text = `${JSON.stringify(release, null, 2)}\n`;
if (process.argv.includes('--check')) {
  if (readFileSync(releasePath, 'utf8') !== text) throw new Error('release-7 fixture is stale');
  console.log(`release-7 up to date ${release.manifest_sha256}`);
} else {
  writeFileSync(releasePath, text);
  console.log(`wrote release-7 ${release.manifest_sha256}`);
}
