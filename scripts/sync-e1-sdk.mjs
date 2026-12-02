#!/usr/bin/env node
// Reproducible vendoring of the shared NStack workspace-encryption-e1 SDK and a
// fixture subset for the isolated web pilot. Production bundles must never import
// sibling checkouts, so the SDK is copied byte-for-byte and pinned by digest.
//
//   node scripts/sync-e1-sdk.mjs --source <tower-checkout> --commit <sha> [--write]
//   node scripts/sync-e1-sdk.mjs --check
//
// --check (no source needed) verifies the vendored files still match PROVENANCE.json.
// With --source and without --write it also verifies the source still matches.
// Bytes are read from the named commit (git show), never from the working tree,
// so uncommitted work in the source checkout cannot leak into the bundle.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const vendorDir = path.join(rootDir, 'src/e1/vendor');
const provenancePath = path.join(vendorDir, 'PROVENANCE.json');
const SDK_SOURCE = 'src/crypto/workspace-e1.ts';
const KEYRING_SOURCE = 'src/crypto/workspace-e1-keyring.ts';
const FIXTURE_SOURCE = 'docs/contract/fixtures/workspace-encryption-e1-vectors.json';
const SDK_TARGET = 'workspace-e1.ts';
const KEYRING_TARGET = 'workspace-e1-keyring.ts';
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

function resolveCommit(source, ref) {
  if (!ref) throw new Error('--commit <sha> is required with --source');
  return execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: source }).toString().trim();
}

function readAtCommit(source, commit, file) {
  return execFileSync('git', ['show', `${commit}:${file}`], { cwd: source, maxBuffer: 64 * 1024 * 1024 });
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

const commit = resolveCommit(source, argValue('--commit'));
const sdkBytes = readAtCommit(source, commit, SDK_SOURCE);
const keyringBytes = readAtCommit(source, commit, KEYRING_SOURCE);
const fixtureBytes = readAtCommit(source, commit, FIXTURE_SOURCE);
const subsetBytes = fixtureSubset(fixtureBytes);
if (!process.argv.includes('--write')) {
  const { provenance } = check();
  const drift = [];
  for (const [target, file, bytes] of [[SDK_TARGET, SDK_SOURCE, sdkBytes], [KEYRING_TARGET, KEYRING_SOURCE, keyringBytes], [FIXTURE_TARGET, FIXTURE_SOURCE, fixtureBytes]]) {
    const entry = provenance.files.find((item) => item.target === target);
    if (!entry) drift.push(`${target} is not vendored`);
    else if (sha256(bytes) !== entry.source_sha256) drift.push(`${file}@${commit} ${sha256(bytes)} != pinned ${entry.source_sha256}`);
  }
  if (drift.length) {
    console.error(`Shared E1 source drifted from the vendored pin (rerun with --write after review):\n- ${drift.join('\n- ')}`);
    process.exit(1);
  }
  console.log('Shared E1 source matches the vendored pin');
  process.exit(0);
}

writeFileSync(path.join(vendorDir, SDK_TARGET), sdkBytes);
writeFileSync(path.join(vendorDir, KEYRING_TARGET), keyringBytes);
writeFileSync(path.join(vendorDir, FIXTURE_TARGET), subsetBytes);
const provenance = {
  contract: 'workspace-encryption-e1',
  note: 'Byte copy of the shared NStack SDK for the isolated web pilot. Do not edit vendored files; resync with scripts/sync-e1-sdk.mjs.',
  source_repository: 'tower',
  source_commit: commit,
  files: [
    {
      target: SDK_TARGET,
      source_path: SDK_SOURCE,
      source_tracked_at_commit: true,
      source_sha256: sha256(sdkBytes),
      vendored_sha256: sha256(sdkBytes),
    },
    {
      target: KEYRING_TARGET,
      source_path: KEYRING_SOURCE,
      source_tracked_at_commit: true,
      source_sha256: sha256(keyringBytes),
      vendored_sha256: sha256(keyringBytes),
    },
    {
      target: FIXTURE_TARGET,
      source_path: FIXTURE_SOURCE,
      source_tracked_at_commit: true,
      source_sha256: sha256(fixtureBytes),
      vendored_sha256: sha256(subsetBytes),
      subset: { keys: FIXTURE_KEYS, named_negatives: NEGATIVE_KEYS },
    },
  ],
};
writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`);
console.log(`Vendored E1 SDK ${provenance.files[0].source_sha256} and keyring ${provenance.files[1].source_sha256} from ${commit}`);
