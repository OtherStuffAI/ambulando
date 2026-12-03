import { getWorkspaceDb } from '../db.js';
import { runE1DecryptPass, quarantineUnsignedE1Rows } from './materialize.js';
import { getE1KeyStore, isE1PilotEnabled } from './gate.js';
import { purgeE1Plaintext } from './purge.js';
import { sealLegacyE1DocumentDrafts } from './document-drafts.js';
import { purgeLegacyE1TaskDrafts } from './task-drafts.js';
import { persistE1Observations, sessionIdentityHex } from './workspace-mode.js';

// Full-table sweeps run once per custody state, not per bundle: later bundles
// are quarantined by the mappers before Dexie and decrypt as `pending` rows.
let lastSweepKey = '';

/**
 * Runs inside the materialisation worker after each committed bundle.
 *
 * In every build (flag on or off):
 * - E1 rows seen by the mappers become a sticky expectation for this identity;
 * - unsigned rows of qualified families in an expected workspace are quarantined;
 * - decrypted rows from another identity, or from a locked custody, are purged.
 * Devices with no E1 state at all skip this work entirely.
 *
 * Only the pilot build verifies and decrypts, off the main thread.
 */
export async function runE1PassAfterMaterialization(store = {}, { env, keyring = getE1KeyStore(), db = null } = {}) {
  const identityHex = sessionIdentityHex(store?.session?.npub);
  if (!identityHex) return null;
  const workspaceId = String(store?.currentWorkspace?.workspaceId || '');
  try {
    await persistE1Observations(identityHex, { store: keyring });
    if (!(await keyring.hasAnyState())) return null;
    const workspaceDb = db || getWorkspaceDb();
    const unlocked = await keyring.ensureIdentity(identityHex);
    const expected = workspaceId ? await keyring.expectsEncryption(identityHex, workspaceId) : false;
    const sweepKey = JSON.stringify([workspaceDb.name, identityHex, workspaceId, unlocked, expected]);
    let purged = 0;
    let quarantined = 0;
    if (sweepKey !== lastSweepKey) {
      // Restart/worker account switch: plaintext decrypted under another reader or behind a lock never stays.
      // Earlier builds' plaintext drafts of this reader are sealed while unlocked; others stay unmigrated, never deleted.
      if (unlocked) await sealLegacyE1DocumentDrafts({ db: workspaceDb, keyring }).catch(() => null);
      // Plaintext encrypted-task drafts from earlier builds are removed, never sealed.
      await purgeLegacyE1TaskDrafts({ db: workspaceDb, expectedWorkspaceId: expected ? workspaceId : '' }).catch(() => null);
      purged = await purgeE1Plaintext(workspaceDb, unlocked ? { keepReader: identityHex } : {});
      quarantined = expected ? await quarantineUnsignedE1Rows({ db: workspaceDb, workspaceId }) : 0;
      lastSweepKey = sweepKey;
    }
    if (!isE1PilotEnabled(env) || !expected) return { purged, quarantined, decrypted: 0, unavailable: 0 };
    // Locked custody still runs the pass so rows show the locked state.
    const counts = await runE1DecryptPass({ db: workspaceDb, keyring, workspaceId, readerHex: identityHex });
    return { purged, quarantined, ...counts };
  } catch {
    // Problems leave rows in their fail-closed states; materialisation itself succeeded.
    return null;
  }
}

export function resetE1WorkerPassForTests() {
  lastSweepKey = '';
}
