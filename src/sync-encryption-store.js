/**
 * Workspace sync encryption (nstack-sync-v1): membership, key sharing, rotation, out-of-band invitations and
 * encrypted display names for the Alpine store. Pure orchestration; the protocol lives in
 * `sync-encryption-runtime.js` and the transport in `api.js`.
 *
 * Deliberately NOT a `*-manager.js` and NOT routed through `tower-command-intents.js`: that registry journals and
 * can replay command arguments, and these calls carry wrapped keys, invite secrets and proofs that must never be
 * persisted in an outbox. They execute once, live, with the user's signer.
 *
 * Rules enforced here:
 * - Encryption is chosen once, when a workspace is created. There is no conversion control.
 * - The invite secret exists only in memory (and the link the admin copies). It is never stored, logged or sent
 *   to a server; the URL fragment is stripped from the address bar as soon as it is read.
 * - A member who has no key yet waits; nothing here ever falls back to plaintext.
 */

import {
  createTowerPgSyncEncryptionInvite, getTowerPgSyncEncryptionProfiles, putTowerPgSyncEncryptionProfile,
  redeemTowerPgSyncEncryptionInvite, revokeTowerPgSyncEncryptionInvite, rotateTowerPgSyncEncryption,
  shareTowerPgSyncEncryptionKeys,
} from './api.js';
import { getSyncEncryptionStatus } from './sync-encryption-runtime.js';
import { parseInviteFragment } from './crypto/sync-encryption.js';
import { resolveTowerPgWorkspaceContext } from './pg-workspace-context.js';

const EMPTY = Object.freeze({
  workspaceId: '', enabled: false, epoch: null, rotationRequired: false, membersMissingKey: [], pinned: false, loaded: false,
});

function errorText(error, fallback) {
  const code = error?.code;
  if (code === 'sync_downgrade_refused') return 'This workspace was encrypted before, but the server now reports it as not encrypted. Nothing will be sent. Check the server.';
  if (code === 'encryption_rotation_required') return 'A member was removed. A workspace manager must rotate the key before anyone can write.';
  if (code === 'rotation_incomplete') return 'The new key must cover every current member and agent. Refresh the member list and try again.';
  if (code === 'rotation_conflict') return 'The key changed while rotating. Refresh and try again.';
  if (code === 'invite_not_found') return 'This invitation is no longer valid. Ask for a new one.';
  return error?.message || fallback;
}

export const syncEncryptionStoreMixin = {
  syncEnc: { ...EMPTY },
  syncEncBusy: false,
  syncEncError: '',
  syncEncNotice: '',
  syncEncInvite: null, // { inviteId, link, expiresAt } — in memory only
  syncEncInviteCopied: false,
  syncEncPendingInvite: null, // parsed fragment { workspaceId, inviteId, secret, towerUrl } — in memory only
  syncEncRedeemError: '',
  syncEncRedeeming: false,
  syncEncProfiles: {}, // npub -> { display_name, actor_id, row_version }

  get syncEncEnabled() {
    return this.syncEnc?.enabled === true;
  },

  get syncEncMembersMissingKey() {
    const missing = new Set(this.syncEnc?.membersMissingKey || []);
    return (this.pgWorkspaceMembers || []).filter((member) => missing.has(member.npub));
  },

  get syncEncCanManage() {
    return this.syncEncEnabled && Boolean(this.canAdminWorkspace);
  },

  /** Learn (and pin) whether the selected workspace is encrypted. Legacy workspaces stay untouched. */
  async refreshSyncEncryption({ force = false } = {}) {
    const context = resolveTowerPgWorkspaceContext(this);
    if (!context.workspaceId || !context.baseUrl) { this.syncEnc = { ...EMPTY }; return null; }
    const workspaceId = context.workspaceId;
    try {
      const state = await getSyncEncryptionStatus(workspaceId, { refresh: force, baseUrl: context.baseUrl, appNpub: context.appNpub });
      if (resolveTowerPgWorkspaceContext(this).workspaceId !== workspaceId) return null;
      this.syncEnc = {
        workspaceId, enabled: state.enabled === true, epoch: state.epoch ?? null, rotationRequired: state.rotation_required === true,
        membersMissingKey: [...(state.members_missing_key || [])], pinned: state.pinned === true, loaded: true,
      };
      if (state.enabled) this.syncEncError = '';
      return state;
    } catch (error) {
      // Fail closed: an unknown or contradicted status keeps the guard on and shows why.
      if (error?.code === 'sync_downgrade_refused') this.syncEnc = { ...this.syncEnc, workspaceId, enabled: true, pinned: true, loaded: true };
      this.syncEncError = errorText(error, 'Could not read the workspace encryption state.');
      return null;
    }
  },

  /** Give new members (people or agents) every retained epoch's key. They wait, seeing nothing, until then. */
  async shareSyncEncryptionKeys(npubs = null) {
    if (this.syncEncBusy) return false;
    const context = resolveTowerPgWorkspaceContext(this);
    const targets = [...new Set((npubs || this.syncEnc?.membersMissingKey || []).filter(Boolean))];
    if (!context.workspaceId || targets.length === 0) return true;
    this.syncEncBusy = true;
    this.syncEncError = '';
    try {
      await shareTowerPgSyncEncryptionKeys(context.workspaceId, targets, context);
      this.syncEncNotice = targets.length === 1 ? 'Key shared. They can read the workspace now.' : `Keys shared with ${targets.length} members.`;
      await this.refreshSyncEncryption({ force: true });
      return true;
    } catch (error) {
      this.syncEncError = errorText(error, 'Could not share the workspace key.');
      return false;
    } finally { this.syncEncBusy = false; }
  },

  /** Wrap a fresh key to exactly the current members and agents (required after a removal). */
  async rotateSyncEncryption() {
    if (this.syncEncBusy) return false;
    const context = resolveTowerPgWorkspaceContext(this);
    if (!context.workspaceId) return false;
    this.syncEncBusy = true;
    this.syncEncError = '';
    try {
      const members = await this.refreshTowerPgWorkspaceMembers?.({ reason: 'mutation', force: true, limit: 200 }) || this.pgWorkspaceMembers || [];
      const npubs = [...new Set(members.map((member) => member?.npub).filter(Boolean))];
      if (npubs.length === 0) throw new Error('The member list is not available yet. Try again in a moment.');
      await rotateTowerPgSyncEncryption(context.workspaceId, npubs, context);
      this.syncEncNotice = 'Workspace key rotated. Removed members cannot read anything written from now on.';
      await this.refreshSyncEncryption({ force: true });
      return true;
    } catch (error) {
      this.syncEncError = errorText(error, 'Could not rotate the workspace key.');
      return false;
    } finally { this.syncEncBusy = false; }
  },

  /** A single-person secret link. The secret is only in the link; the server stores public keys and wraps. */
  async createSyncEncryptionInvite() {
    if (this.syncEncBusy) return null;
    const context = resolveTowerPgWorkspaceContext(this);
    if (!context.workspaceId) return null;
    this.syncEncBusy = true;
    this.syncEncError = '';
    this.syncEncInviteCopied = false;
    try {
      const result = await createTowerPgSyncEncryptionInvite(context.workspaceId, context);
      const origin = typeof window === 'undefined' ? '' : `${window.location.origin}${window.location.pathname}`;
      this.syncEncInvite = {
        inviteId: result.inviteId, link: `${origin}${result.fragment}`, expiresAt: result.response?.expires_at || null,
      };
      return this.syncEncInvite;
    } catch (error) {
      this.syncEncError = errorText(error, 'Could not create the invitation.');
      return null;
    } finally { this.syncEncBusy = false; }
  },

  async copySyncEncryptionInvite() {
    if (!this.syncEncInvite?.link) return;
    try {
      await navigator.clipboard.writeText(this.syncEncInvite.link);
      this.syncEncInviteCopied = true;
    } catch { this.syncEncError = 'Copy failed. Select the link and copy it manually.'; }
  },

  async revokeSyncEncryptionInvite() {
    const invite = this.syncEncInvite;
    const context = resolveTowerPgWorkspaceContext(this);
    if (!invite || !context.workspaceId || this.syncEncBusy) return;
    this.syncEncBusy = true;
    try {
      await revokeTowerPgSyncEncryptionInvite(context.workspaceId, invite.inviteId, context);
      this.syncEncInvite = null;
      this.syncEncNotice = 'Invitation revoked.';
    } catch (error) {
      this.syncEncError = errorText(error, 'Could not revoke the invitation.');
    } finally { this.syncEncBusy = false; }
  },

  clearSyncEncryptionInvite() {
    this.syncEncInvite = null;
    this.syncEncInviteCopied = false;
  },

  // ---- Invitee side -------------------------------------------------------

  /** Read a `#nssync-invite=` fragment once, hold the secret in memory only, and strip it from the address bar. */
  detectSyncEncryptionInviteLink() {
    if (typeof window === 'undefined') return null;
    const parsed = parseInviteFragment(window.location.hash);
    if (!parsed) return null;
    this.syncEncPendingInvite = parsed;
    window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    return parsed;
  },

  dismissSyncEncryptionInvite() {
    if (this.syncEncRedeeming) return;
    this.syncEncPendingInvite = null;
    this.syncEncRedeemError = '';
  },

  async redeemPendingSyncEncryptionInvite() {
    const invite = this.syncEncPendingInvite;
    if (!invite || this.syncEncRedeeming) return null;
    if (!this.session?.npub) { this.syncEncRedeemError = 'Sign in first, then join.'; return null; }
    const baseUrl = invite.towerUrl || this.backendUrl;
    if (!baseUrl) { this.syncEncRedeemError = 'This invitation does not say which server hosts the workspace. Connect to it first.'; return null; }
    this.syncEncRedeeming = true;
    this.syncEncRedeemError = '';
    try {
      await redeemTowerPgSyncEncryptionInvite({ workspaceId: invite.workspaceId, inviteId: invite.inviteId, secret: invite.secret, baseUrl });
      this.syncEncPendingInvite = null; // the secret is spent; drop it
      this.syncEncNotice = 'You joined an encrypted workspace.';
      await this.connectSelectPgWorkspace?.({ workspaceId: invite.workspaceId, directHttpsUrl: baseUrl });
      return true;
    } catch (error) {
      this.syncEncRedeemError = errorText(error, 'Could not join with this invitation.');
      return null;
    } finally { this.syncEncRedeeming = false; }
  },

  // ---- Encrypted display names (contract 4.9) ------------------------------

  /** Overlay decrypted per-workspace names on the member directory. A missing key leaves the neutral label. */
  async overlaySyncEncryptionDisplayNames(members, context = resolveTowerPgWorkspaceContext(this)) {
    if (!context.workspaceId || !Array.isArray(members)) return members;
    await this.refreshSyncEncryption({ force: false });
    if (!this.syncEnc?.enabled || this.syncEnc.workspaceId !== context.workspaceId) return members;
    let profiles = [];
    try { profiles = await getTowerPgSyncEncryptionProfiles(context.workspaceId, context); } catch { return members; }
    const byNpub = Object.fromEntries(profiles.map((profile) => [profile.npub, profile]));
    this.syncEncProfiles = byNpub;
    return members.map((member) => (byNpub[member.npub]?.display_name
      ? { ...member, display_name: byNpub[member.npub].display_name }
      : { ...member, display_name: null }));
  },

  /** Save a name as an encrypted per-workspace profile; the global actor name is never written. */
  async saveSyncEncryptionProfile(member, displayName) {
    const context = resolveTowerPgWorkspaceContext(this);
    const actorId = String(member?.actor_id || member?.id || '').trim();
    if (!context.workspaceId || !actorId) throw new Error('Workspace member is not ready');
    const current = this.syncEncProfiles?.[member.npub];
    const result = await putTowerPgSyncEncryptionProfile(context.workspaceId, actorId, displayName, { rowVersion: current?.row_version || null, ...context });
    this.syncEncProfiles = { ...(this.syncEncProfiles || {}), [member.npub]: { display_name: displayName, actor_id: actorId, row_version: result?.row_version || result?.profile?.row_version || (current?.row_version || 0) + 1 } };
    return displayName;
  },
};
