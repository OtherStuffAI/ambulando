import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestArtefact, routinesRelease } from '../src/app-data/compile.js';

// Writes (or with --check verifies) the generated App Data manifest artefacts.
// The declarations in src/app-data are the source of truth; the JSON is what
// provisioning and native clients read.
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputs = {
  'src/app-data/generated/ambulando-app-data.release.v5.4.json': routinesRelease(),
  'src/app-data/generated/ambulando-app-data.release.v5.2.json': manifestArtefact(),
  'src/app-data/generated/ambulando-app-data.candidate.v5.2.json': manifestArtefact({ candidate: true }),
};
const check = process.argv.includes('--check');
let stale = false;
for (const [file, artefact] of Object.entries(outputs)) {
  const target = path.join(root, file);
  const next = `${JSON.stringify(artefact, null, 2)}\n`;
  if (check) {
    if (!fs.existsSync(target) || fs.readFileSync(target, 'utf8') !== next) { console.error(`stale: ${file}`); stale = true; }
  } else {
    fs.writeFileSync(target, next);
    console.log(`wrote ${file} checksum=${artefact.checksum}`);
  }
}
if (stale) process.exit(1);
