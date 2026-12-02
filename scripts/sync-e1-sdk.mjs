#!/usr/bin/env node
// Reproducible vendoring of the shared NStack workspace-encryption-e1 SDK and a
// fixture subset for the isolated web pilot. Production bundles must never import
// sibling checkouts, so the SDK is copied byte-for-byte and pinned by digest.
//
//   node scripts/sync-e1-sdk.mjs --source <tower-checkout> [--write]
//   node scripts/sync-e1-sdk.mjs --check
//
// --check (no source needed) verifies the vendored files still match PROVENANCE.json.
// With --source and without --write it also verifies the source still matches.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vendorDir = path.join(rootDir, 'src/e1/vendor');
const provenancePath = path.join(vendorDir, 'PROVENANCE.json');
const SDK_SOURCE = 'src/crypto/workspace-e1.ts';
const FIXTURE_SOURCE = 'docs/contract/fixtures/workspace-encryption-e1-vectors.json';
const SDK_TARGET = 'workspace-e1.ts';
const FIXTURE_TARGET = 'workspace-e1-fixture-subset.json';
// Only content-path vectors the web client consumes. Identity secret keys are never copied.
const FIXTURE_KEYS = ['constants', 'inline_message_root', 'inline_message_unthreaded', 'binary_doc_body'];
const NEGATIVE_KEYS = ['neg_tampered_ciphertext_bit', 'neg_wrong_workspace_context', 'neg_trailing_bytes', 'neg_noncanonical_b64url'];

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function argValue(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : '';
}

function fixtureSubset(fixtureBytes) {
  const all = JSON.parse(fixtureBytes.toString('utf8'));
  const subset = { contract: all.contract, version: all.version, spec_revision: all.spec_revision };
  for (const key of FIXTURE_KEYS) {
    if (!(key in all)) throw new Error(`fixture is missing ${key}`);
    subset[key] = all[key];
  }
  subset.named_negatives = Object.fromEntries(NEGATIVE_KEYS.map((key) => {
    if (!all.named_negatives?.[key]) throw new Error(`fixture is missing named_negatives.${key}`);
    return [key, all.named_negatives[key]];
  }));
  return Buffer.from(`${JSON.stringify(subset, null, 2)}\n`);
}

function sourceCommit(source) {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source }).toString().trim();
  } catch {
    return '';
  }
}

function sourceFileTracked(source, file) {
  try {
    execFileSync('git', ['ls-files', '--error-unmatch', file], { cwd: source, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function check() {
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
  const failures = [];
  for (const entry of provenance.files) {
    const target = path.join(vendorDir, entry.target);
    if (!existsSync(target)) failures.push(`${entry.target} missing`);
    else if (sha256(readFileSync(target)) !== entry.vendored_sha256) failures.push(`${entry.target} digest changed`);
  }
  return { provenance, failures };
}

const source = argValue('--source');
if (process.argv.includes('--check') || !source) {
  const { failures } = check();
  if (failures.length) {
    console.error(`E1 vendored SDK provenance check failed:\n- ${failures.join('\n- ')}`);
    process.exit(1);
  }
  if (!source) {
    console.log('E1 vendored SDK matches PROVENANCE.json');
    process.exit(0);
  }
}

const sdkBytes = readFileSync(path.join(source, SDK_SOURCE));
const fixtureBytes = readFileSync(path.join(source, FIXTURE_SOURCE));
const subsetBytes = fixtureSubset(fixtureBytes);
if (!process.argv.includes('--write')) {
  const { provenance } = check();
  const sdk = provenance.files.find((entry) => entry.target === SDK_TARGET);
  const fixture = provenance.files.find((entry) => entry.target === FIXTURE_TARGET);
  const drift = [];
  if (sha256(sdkBytes) !== sdk.source_sha256) drift.push(`${SDK_SOURCE} ${sha256(sdkBytes)} != pinned ${sdk.source_sha256}`);
  if (sha256(fixtureBytes) !== fixture.source_sha256) drift.push(`${FIXTURE_SOURCE} ${sha256(fixtureBytes)} != pinned ${fixture.source_sha256}`);
  if (drift.length) {
    console.error(`Shared E1 source drifted from the vendored pin (rerun with --write after review):\n- ${drift.join('\n- ')}`);
    process.exit(1);
  }
  console.log('Shared E1 source matches the vendored pin');
  process.exit(0);
}

writeFileSync(path.join(vendorDir, SDK_TARGET), sdkBytes);
writeFileSync(path.join(vendorDir, FIXTURE_TARGET), subsetBytes);
const commit = sourceCommit(source);
const provenance = {
  contract: 'workspace-encryption-e1',
  note: 'Byte copy of the shared NStack SDK for the isolated web pilot. Do not edit vendored files; resync with scripts/sync-e1-sdk.mjs.',
  source_repository: 'tower',
  source_commit: commit,
  files: [
    {
      target: SDK_TARGET,
      source_path: SDK_SOURCE,
      source_tracked_at_commit: sourceFileTracked(source, SDK_SOURCE),
      source_sha256: sha256(sdkBytes),
      vendored_sha256: sha256(sdkBytes),
    },
    {
      target: FIXTURE_TARGET,
      source_path: FIXTURE_SOURCE,
      source_tracked_at_commit: sourceFileTracked(source, FIXTURE_SOURCE),
      source_sha256: sha256(fixtureBytes),
      vendored_sha256: sha256(subsetBytes),
      subset: { keys: FIXTURE_KEYS, named_negatives: NEGATIVE_KEYS },
    },
  ],
};
writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
console.log(`Vendored E1 SDK ${provenance.files[0].source_sha256} from ${commit || 'uncommitted source'}`);
