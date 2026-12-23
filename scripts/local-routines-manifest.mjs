import { readFileSync } from 'node:fs';
import { localRoutinesRelease } from '../src/app-data/routines-local.js';

const source = new URL('../tests/fixtures/agents-channel/release-9.json', import.meta.url);
const release = localRoutinesRelease(JSON.parse(readFileSync(source, 'utf8')));
process.stdout.write(JSON.stringify(release, null, 2) + '\n');
