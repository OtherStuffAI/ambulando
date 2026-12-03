import { resetE1PlaintextCaches } from './memory-caches.js';
import { nip19 } from 'nostr-tools';
import { getE1IdentityProvider } from '../auth/nostr.js';
import {
  createTowerPgEncryptedWorkspace,
  getTowerPgE1InviteAnchor,
  getTowerPgE1Receipt,
  getTowerPgWorkspaceDescriptor,
  getTowerPgE1State,
  listTowerPgE1Grants,
  listTowerPgE1RecipientProofs,
  submitTowerPgE1Grant,
  submitTowerPgE1Instruction,
  submitTowerPgE1InviteAnchor,
  submitTowerPgE1Policy,
  submitTowerPgE1RecipientProof,
} from '../api.js';
import { createWorkspaceDb, getCurrentWorkspaceDbKey, hasWorkspaceDb } from '../db.js';
import { createTowerPgWorkspaceMember } from '../tower-command-intents.js';
import { resolveTowerPgWorkspaceContext } from '../pg-workspace-context.js';
import { FLIGHT_DECK_PG_APP_NPUB } from '../app-identity.js';
import { isWorkspaceStartupPending } from '../workspace-startup-readiness.js';
import { getE1KeyStore, isE1PilotEnabled } from './gate.js';
import {
  acceptE1Invite,
  countPendingE1RollGrants,
  previewE1Rotation,
  shareE1CurrentKey,
  confirmE1Access,
  createE1Invite,
  createEncryptedWorkspace,
  decodeE1InviteToken,
  inviteLinkFor,
  inviteTokenFromHash,
  listPendingE1Access,
  retryPendingE1Change,
  rotateE1WorkspaceKey,
  syncE1WorkspaceAccess,
} from './governance.js';
import { lockE1Custody, purgeE1PlaintextInMemory, purgeE1PlaintextValue } from './purge.js';
import { createTowerE1Transport } from './transport.js';
import { E1_WORKSPACE_STATES, isE1WorkspaceExpectedSync, resolveWorkspaceE1State, sessionIdentityHex } from './workspace-mode.js';
import { npubToCanonicalHex, randomUuidV4 } from './sdk.js';

// Existing-app UI for the encrypted workspace pilot: create from Connect,
// invite/confirm access from the Members panel, join from an invite link,
// rotate, lock/unlock, and recovery backup/restore. Everything goes through the
// shared keyring custody and governance flows; nothing here touches key bytes.

const E1_API = Object.freeze({
  getTowerPgE1State, submitTowerPgE1Policy, submitTowerPgE1Grant, listTowerPgE1Grants, submitTowerPgE1InviteAnchor,
  getTowerPgE1InviteAnchor, submitTowerPgE1RecipientProof, listTowerPgE1RecipientProofs, submitTowerPgE1Instruction, getTowerPgE1Receipt,
});

// Actions that encrypted workspaces refuse in this pilot (before any private byte leaves).
const E1_UNSUPPORTED_ACTIONS = Object.freeze({
  comment: 'Comments',
  file: 'File uploads',
  audio: 'Voice notes',
  reaction: 'Reactions',
  invocation: 'Agent invocations',
  assignment: 'Task assignment',
  schedule: 'Schedules',
  thread: 'Starting a thread here',
  delete: 'Deleting',
  move: 'Moving',
  search: 'Server search',
  rename: 'Renaming',
});

const E1_STARTUP_PENDING_MESSAGE = 'The workspace is still loading. Check access again once it has finished.';

// The verification markers e1RowAttrs may produce; syncE1RowAttrs sets or removes exactly these.
const E1_ROW_MARKERS = Object.freeze(['data-record-id', 'data-e1-state', 'data-author-npub', 'data-creator-npub', 'data-creator-verified']);

function e1ErrorMessage(error, fallback) {
  return String(error?.message || fallback || 'Something went wrong.');
}

export const e1WorkspaceManagerMixin = {
  connectCreateEncrypted: false,
  e1CurrentState: '',
  e1CurrentStatus: null,
  e1PanelBusy: false,
  e1PanelError: '',
  e1PanelNotice: '',
  e1PendingAccess: [],
  e1InviteLink: '',
  e1InviteNpub: '',
  e1InviteKind: 'human',
  e1JoinToken: null,
  e1JoinState: '',
  e1BackupPassphrase: '',
  e1BackupText: '',
  e1RestoreText: '',
  e1ShareHistory: true,
  e1SecurityAlert: '',
  e1PendingGenesisWorkspaceId: '',
  e1RotationPreview: null,
  e1ReshareCandidates: [],
  e1PendingRollGrants: 0,

  get e1PilotEnabled() {
    return isE1PilotEnabled();
  },

  get e1WorkspaceEncrypted() {
    return this.e1CurrentState === E1_WORKSPACE_STATES.ENCRYPTED;
  },

  /** Clear reason an action is unavailable in the selected encrypted workspace, or ''. */
  e1ActionUnavailable(action) {
    if (!this.e1WorkspaceEncrypted) return '';
    const label = E1_UNSUPPORTED_ACTIONS[action];
    return label ? `${label} ${label.endsWith('s') ? 'are' : 'is'} not available in encrypted workspaces yet.` : '';
  },

  e1Context() {
    const context = resolveTowerPgWorkspaceContext(this);
    return { ...context, transport: createTowerE1Transport(context, E1_API) };
  },

  async e1Custody() {
    const custody = getE1KeyStore();
    const identityHex = sessionIdentityHex(this.session?.npub);
    if (!identityHex) throw new Error('Sign in to use encrypted workspaces.');
    await custody.ensureIdentity(identityHex);
    return custody;
  },

  async e1Identity() {
    const identity = await getE1IdentityProvider();
    if (identity.pubkeyHex !== sessionIdentityHex(this.session?.npub)) throw new Error('Your signer is not the signed-in account. Sign in again.');
    return identity;
  },

  async e1Run(label, fn) {
    if (this.e1PanelBusy) return null;
    this.e1PanelBusy = true;
    this.e1PanelError = '';
    this.e1PanelNotice = '';
    try {
      return await fn();
    } catch (error) {
      if (error?.details?.security_alert) this.e1SecurityAlert = e1ErrorMessage(error);
      this.e1PanelError = e1ErrorMessage(error, `${label} failed.`);
      return null;
    } finally {
      this.e1PanelBusy = false;
    }
  },

  /** Refreshes the encryption state of the selected workspace (public status only). */
  async refreshE1WorkspaceStatus() {
    const context = resolveTowerPgWorkspaceContext(this);
    if (!context.workspaceId) {
      this.e1CurrentState = '';
      this.e1CurrentStatus = null;
      return null;
    }
    const resolved = await resolveWorkspaceE1State(context).catch(() => ({ state: E1_WORKSPACE_STATES.UNKNOWN }));
    this.e1CurrentState = resolved.state;
    this.e1CurrentStatus = resolved.state === E1_WORKSPACE_STATES.ENCRYPTED
      ? await getE1KeyStore().status(context.workspaceId).catch(() => null)
      : null;
    this.e1PendingRollGrants = this.e1CurrentStatus?.state === 'unlocked'
      ? await countPendingE1RollGrants({ custody: getE1KeyStore(), workspaceId: context.workspaceId }).catch(() => 0)
      : 0;
    return this.e1CurrentStatus;
  },

  /** Connect → Create workspace with "Encrypted workspace (pilot)" selected. */
  async connectCreateEncryptedWorkspace() {
    if (!this.e1PilotEnabled) return null;
    const baseUrl = this.connectHostUrl || this.backendUrl;
    if (!baseUrl) {
      this.connectWorkspacesError = 'Connect to a Tower PG host before creating a workspace.';
      return null;
    }
    this.connectCreatingWorkspace = true;
    this.connectWorkspacesError = null;
    try {
      const custody = await this.e1Custody();
      const identity = await this.e1Identity();
      const options = { baseUrl, appNpub: FLIGHT_DECK_PG_APP_NPUB };
      // An unconfirmed genesis is retried with the same workspace id and frozen bytes.
      const workspaceId = this.e1PendingGenesisWorkspaceId || randomUuidV4();
      let response;
      try {
        ({ response } = await createEncryptedWorkspace({
          custody, identity, workspaceId,
          createWorkspace: (body) => createTowerPgEncryptedWorkspace(body, options),
          getState: (id) => getTowerPgE1State(id, options),
        }));
      } catch (error) {
        this.e1PendingGenesisWorkspaceId = error?.code === 'e1_outcome_unconfirmed' ? workspaceId : '';
        throw error;
      }
      this.e1PendingGenesisWorkspaceId = '';
      // A genesis reconciled from server state (409 race) has no create response body.
      if (!response?.descriptor && response?.reconciled) response = { ...response, descriptor: await getTowerPgWorkspaceDescriptor(workspaceId, options) };
      if (!response?.descriptor) throw new Error('Tower did not return a workspace descriptor');
      const workspace = await this.connectWithPgDescriptor(JSON.stringify({ ...response.descriptor, tower_base_url: response.descriptor.tower_base_url || baseUrl }), {
        closeModal: true,
        selectWorkspaceOptions: { openWorkspaceHome: true },
      });
      this.connectCreateEncrypted = false;
      await this.refreshE1WorkspaceStatus();
      return workspace;
    } catch (error) {
      this.connectWorkspacesError = e1ErrorMessage(error, 'Failed to create the encrypted workspace');
      return null;
    } finally {
      this.connectCreatingWorkspace = false;
    }
  },

  /** Invite an existing or new member to hold the workspace key (any authorised holder). */
  async e1InviteMember() {
    return this.e1Run('Invite', async () => {
      const recipientNpub = String(this.e1InviteNpub || '').trim();
      const recipientPubkey = npubToCanonicalHex(recipientNpub);
      const context = this.e1Context();
      const kind = this.e1InviteKind === 'agent' ? 'agent' : 'human';
      const existing = (this.pgWorkspaceMembers || []).find((member) => member.npub === recipientNpub);
      if (!existing) {
        // The existing membership route admits them first, with the kind the holder chose explicitly
        // (agents must be members of kind 'agent' so mentions become agent instructions).
        await createTowerPgWorkspaceMember(this, context.workspaceId, { member_npub: recipientNpub, role: 'member', kind }, context);
        await this.refreshTowerPgWorkspaceMembers?.({ reason: 'mutation', force: true });
      } else if ((existing.kind === 'agent' ? 'agent' : 'human') !== kind) {
        throw new Error(`This npub is already a member as ${existing.kind === 'agent' ? 'an agent' : 'a person'}. Choose that option, or change the member first.`);
      }
      const { token } = await createE1Invite({
        custody: await this.e1Custody(), transport: context.transport, identity: await this.e1Identity(),
        workspaceId: context.workspaceId, recipientPubkey, towerBaseUrl: new URL(context.baseUrl).origin,
      });
      this.e1InviteLink = inviteLinkFor(globalThis.location?.href || 'https://flightdeck.invalid/', token);
      this.e1InviteNpub = '';
      this.e1InviteKind = 'human';
      this.e1PanelNotice = 'Send this link to them privately (not by email through this server). They open it while signed in, then you confirm them here.';
      return this.e1InviteLink;
    });
  },

  async refreshE1PendingAccess() {
    return this.e1Run('Refresh', async () => {
      const context = this.e1Context();
      this.e1PendingAccess = await listPendingE1Access({ custody: await this.e1Custody(), transport: context.transport, identity: await this.e1Identity(), workspaceId: context.workspaceId });
      return this.e1PendingAccess;
    });
  },

  /** The holder deliberately confirms the exact recipient; history is shared unless unticked. */
  async confirmE1PendingAccess(item) {
    return this.e1Run('Share access', async () => {
      const context = this.e1Context();
      await confirmE1Access({
        custody: await this.e1Custody(), transport: context.transport, identity: await this.e1Identity(), workspaceId: context.workspaceId,
        invitationUuid: item.invitationUuid, confirmedRecipientPubkey: item.recipientPubkey, shareHistory: this.e1ShareHistory !== false,
      });
      this.e1PendingAccess = (this.e1PendingAccess || []).filter((entry) => entry.invitationUuid !== item.invitationUuid);
      this.e1PanelNotice = 'Access shared. They can open the workspace after their device verifies it.';
      return true;
    });
  },

  /** Captures `#e1-invite=` from the address bar once, then removes it from the URL. */
  captureE1InviteFromLocation() {
    const token = inviteTokenFromHash(globalThis.location?.hash || '');
    if (!token) return null;
    try {
      this.e1JoinToken = decodeE1InviteToken(token);
      this.e1JoinState = 'ready';
    } catch (error) {
      this.e1JoinToken = null;
      this.e1JoinState = 'invalid';
      this.e1PanelError = e1ErrorMessage(error);
    }
    try {
      globalThis.history?.replaceState?.(null, '', `${globalThis.location.pathname}${globalThis.location.search}`);
    } catch {
      // Leaving the fragment in place only affects this tab's address bar.
    }
    return this.e1JoinToken;
  },

  /** The invitee accepts: pins first, then a recipient proof signed by their own identity. */
  async acceptE1InviteFromLink() {
    return this.e1Run('Join', async () => {
      const token = this.e1JoinToken;
      if (!token) throw new Error('Open the invite link again.');
      const context = resolveTowerPgWorkspaceContext(this);
      const transport = createTowerE1Transport({ baseUrl: token.tower_base_url || context.baseUrl, appNpub: FLIGHT_DECK_PG_APP_NPUB }, E1_API);
      const result = await acceptE1Invite({ custody: await this.e1Custody(), transport, identity: await this.e1Identity(), token });
      this.e1JoinState = result.state;
      this.e1PanelNotice = 'Waiting for the person who invited you to confirm. This workspace stays locked on this device until then.';
      return result;
    });
  },

  /**
   * Verifies and installs any access or key changes for the selected workspace,
   * or for the workspace of a pending invite link.
   */
  async syncE1Access() {
    // Startup re-selects the workspace, which aborts a full sync begun before it; wait for it to settle.
    // Refusing (rather than awaiting startup) cannot deadlock a startup flow and leaves no hidden pending action.
    if (isWorkspaceStartupPending(this)) {
      this.e1PanelError = E1_STARTUP_PENDING_MESSAGE;
      return null;
    }
    return this.e1Run('Check access', async () => {
      const join = this.e1JoinToken;
      const selected = this.e1Context();
      const workspaceId = join?.workspace_id || selected.workspaceId;
      const transport = join
        ? createTowerE1Transport({ baseUrl: join.tower_base_url || selected.baseUrl, appNpub: FLIGHT_DECK_PG_APP_NPUB }, E1_API)
        : selected.transport;
      const result = await syncE1WorkspaceAccess({ custody: await this.e1Custody(), transport, identity: await this.e1Identity(), workspaceId });
      if (result.state === 'current' && join) {
        this.e1JoinToken = null;
        this.e1JoinState = '';
      }
      this.e1PanelNotice = {
        current: 'This device holds the current workspace key.',
        waiting_for_access: 'Still waiting for a key holder to confirm your access.',
        waiting_for_key: 'A newer workspace key has not been shared with this device yet. Ask a key holder to share it again, or restore a recent recovery backup.',
        missing_key: 'This device has no access to this workspace yet. Ask a key holder to invite you.',
      }[result.state] || '';
      await this.refreshE1WorkspaceStatus();
      if (result.state === 'current') this.syncNow?.();
      return result;
    });
  },

  /**
   * Stable non-secret test hooks for a rendered message/task/document row.
   * `data-author-npub` is the verified latest-revision author only. The creator
   * is verified only when the latest revision is the create (otherwise it is the
   * server's claim, flagged by `data-creator-verified="false"`).
   */
  e1RowAttrs(row) {
    if (!row?.record_id) return {};
    const attrs = { 'data-record-id': row.record_id };
    if (!row.e1_state) return attrs;
    const verified = row.e1_state === 'decrypted';
    attrs['data-e1-state'] = verified ? 'verified' : (row.e1_state === 'locked' ? 'locked' : 'unverifiable');
    attrs['data-author-npub'] = verified ? (row.e1_author_npub || '') : '';
    if (row.pg_created_by_actor_npub) {
      attrs['data-creator-npub'] = verified ? row.pg_created_by_actor_npub : '';
      attrs['data-creator-verified'] = String(verified && row.e1_revision?.operation === 'create');
    }
    return attrs;
  },

  /**
   * Reactive projection of e1RowAttrs onto a row element, for `x-effect`. Alpine evaluates an object
   * `x-bind` only once, so markers bound that way go stale when a reused (keyed) element's row later
   * decrypts, changes author, locks or fails. This only mirrors e1RowAttrs: it writes DOM attributes
   * (never reactive state), so the effect cannot re-trigger itself.
   */
  syncE1RowAttrs(el, row) {
    const attrs = this.e1RowAttrs(row);
    if (!el || typeof el.setAttribute !== 'function') return attrs;
    for (const name of E1_ROW_MARKERS) {
      const value = attrs[name];
      if (value === undefined || value === null) el.removeAttribute(name);
      else if (el.getAttribute(name) !== String(value)) el.setAttribute(name, String(value));
    }
    return attrs;
  },

  /** Composers stay disabled in an encrypted workspace until this device holds the current key. */
  get e1ComposerLocked() {
    return this.e1WorkspaceEncrypted && this.e1CurrentStatus?.state !== 'unlocked';
  },

  get e1UnsupportedSummary() {
    return this.e1WorkspaceEncrypted
      ? 'Not available in encrypted workspaces yet: comments, file uploads, voice notes, reactions, agent invocations, task assignment, schedules, starting threads from here, deleting, moving and server search.'
      : '';
  },

  /** Display npub for a verified pubkey (never a server-supplied label). */
  e1PubkeyLabel(pubkeyHex) {
    try {
      return nip19.npubEncode(String(pubkeyHex || ''));
    } catch {
      return '';
    }
  },

  /** Step 1 of rotation: show who will and will not receive the new key. */
  async previewE1KeyRotation() {
    return this.e1Run('Rotation preview', async () => {
      const context = this.e1Context();
      this.e1RotationPreview = await previewE1Rotation({ custody: await this.e1Custody(), transport: context.transport, identity: await this.e1Identity(), workspaceId: context.workspaceId });
      return this.e1RotationPreview;
    });
  },

  cancelE1KeyRotation() {
    this.e1RotationPreview = null;
  },

  /** Verified holders who are still members: the only people a current-key re-share may go to. */
  async loadE1ReshareCandidates() {
    return this.e1Run('Load members', async () => {
      const context = this.e1Context();
      const preview = await previewE1Rotation({ custody: await this.e1Custody(), transport: context.transport, identity: await this.e1Identity(), workspaceId: context.workspaceId });
      this.e1ReshareCandidates = preview.recipients;
      return preview.recipients;
    });
  },

  /** Step 2: the holder confirms after reading the preview. */
  async rotateE1Key() {
    if (!this.e1RotationPreview) return this.previewE1KeyRotation();
    return this.e1Run('Rotate key', async () => {
      const context = this.e1Context();
      const identity = await this.e1Identity();
      const result = await rotateE1WorkspaceKey({ custody: await this.e1Custody(), transport: context.transport, identity, workspaceId: context.workspaceId });
      this.e1RotationPreview = null;
      const notes = ['Key rotated. New items use the new key; people who were removed cannot read them.'];
      // A rotation also shares the new key with this account's other devices; that pending grant is not another member.
      const otherMembers = result.unshared.filter((entry) => entry.recipientPubkey !== identity.pubkeyHex);
      if (otherMembers.length) notes.push(`${otherMembers.length} member(s) have not received the new key yet. It is kept on this device; use Retry sharing new key.`);
      if (otherMembers.length !== result.unshared.length) notes.push('Your other devices have not received the new key yet. It is kept on this device; use Retry sharing new key.');
      if (result.unverifiedMembers.length) notes.push(`${result.unverifiedMembers.length} member(s) were not verified by this device and did not receive the new key. A key holder who verified them can use Share current key.`);
      this.e1PanelNotice = notes.join(' ');
      await this.refreshE1WorkspaceStatus();
      return result;
    });
  },

  /** Deliberate re-share of the current key with a verified holder who missed a rotation. */
  async shareE1CurrentKeyWith(recipientPubkey) {
    return this.e1Run('Share current key', async () => {
      const context = this.e1Context();
      await shareE1CurrentKey({ custody: await this.e1Custody(), transport: context.transport, identity: await this.e1Identity(), workspaceId: context.workspaceId, recipientPubkey });
      this.e1PanelNotice = 'Current key shared. They can open new items after their device checks access.';
      return true;
    });
  },

  async retryE1PendingChange() {
    return this.e1Run('Retry', async () => {
      const context = this.e1Context();
      const options = { baseUrl: context.baseUrl, appNpub: context.appNpub };
      const result = await retryPendingE1Change({
        custody: await this.e1Custody(), transport: context.transport, identity: await this.e1Identity(), workspaceId: context.workspaceId,
        createWorkspace: (body) => createTowerPgEncryptedWorkspace(body, options),
      });
      const left = result.delivery?.remaining?.length || 0;
      this.e1PanelNotice = left ? `${left} member(s) still have not received the new key. It stays on this device for another retry.` : 'Done. Nothing is waiting on this device.';
      await this.refreshE1WorkspaceStatus();
      return result;
    });
  },

  /**
   * Clears decrypted E1 text held in memory for this store: rows (purgeE1PlaintextInMemory), the
   * channel presentation cache, registered store-keyed derived caches (memory-caches.js), the
   * mention index and the open editor. Used by Lock and on an identity change.
   */
  resetE1PlaintextMemory() {
    purgeE1PlaintextInMemory(this);
    this.chatPresentationCache?.clear?.();
    resetE1PlaintextCaches(this);
    // Accepted write results kept for command idempotency hold the accepted plaintext row.
    this._towerSyncService?.purgeCompletedResults?.(purgeE1PlaintextValue);
    // Text attachment previews (not an E1 family; cleared as defense in depth).
    this._textPreviewCache?.clear?.();
    this._mentionDocumentIndexLoaded = false;
    this._mentionDocumentIndexLoadedAt = 0;
    this.clearSelectedDocE1Plaintext?.();
  },

  /** Lock: keys leave memory in every tab and decrypted local copies are cleared. */
  async lockE1Workspaces() {
    return this.e1Run('Lock', async () => {
      const custody = await this.e1Custody();
      const db = hasWorkspaceDb() ? createWorkspaceDb(getCurrentWorkspaceDbKey()) : null;
      let drafts = null;
      try {
        const workspaceId = String(this.currentWorkspace?.workspaceId || '');
        if (db) await lockE1Custody({ keyring: custody, db, reportDrafts: (result) => { drafts = result; },
          expectedWorkspaceId: isE1WorkspaceExpectedSync(workspaceId) ? workspaceId : '' });
        else await custody.lock();
      } finally {
        db?.close?.();
        // Memory too, immediately (no live query needed): rows, caches, mention index, open editor.
        this.resetE1PlaintextMemory();
      }
      await this.refreshE1WorkspaceStatus();
      // Unattributable earlier-build drafts are kept as they are and never claimed cleared.
      this.e1PanelNotice = drafts?.unmigrated || drafts?.failed
        ? `Encrypted workspaces are locked on this device. ${drafts.unmigrated || 'Some'} unsaved document draft(s) from an earlier version could not be protected and remain on this device.`
        : 'Encrypted workspaces are locked on this device.';
      return true;
    });
  },

  async unlockE1Workspaces() {
    return this.e1Run('Unlock', async () => {
      const custody = getE1KeyStore();
      await custody.unlock(sessionIdentityHex(this.session?.npub));
      const context = resolveTowerPgWorkspaceContext(this);
      // Unlock re-imports protected state under the stored floor, then re-verifies against the server.
      if (context.workspaceId && this.e1WorkspaceEncrypted) {
        await syncE1WorkspaceAccess({ custody, transport: this.e1Context().transport, identity: await this.e1Identity(), workspaceId: context.workspaceId }).catch((error) => {
          if (error?.details?.security_alert) this.e1SecurityAlert = e1ErrorMessage(error);
        });
      }
      await this.refreshE1WorkspaceStatus();
      this.syncNow?.();
      return true;
    });
  },

  async exportE1RecoveryBackup() {
    return this.e1Run('Backup', async () => {
      const context = resolveTowerPgWorkspaceContext(this);
      this.e1BackupText = await (await this.e1Custody()).exportRecoveryBackup(context.workspaceId, this.e1BackupPassphrase);
      this.e1BackupPassphrase = '';
      this.e1PanelNotice = 'Store this backup and its passphrase somewhere safe and separate. Anyone with both can read this workspace.';
      return true;
    });
  },

  async restoreE1RecoveryBackup() {
    return this.e1Run('Restore', async () => {
      const custody = await this.e1Custody();
      const { workspaceId } = await custody.importRecoveryBackup(String(this.e1RestoreText || '').trim(), this.e1BackupPassphrase);
      this.e1RestoreText = '';
      this.e1BackupPassphrase = '';
      await custody.markEncryptedExpected(custody.currentIdentity(), workspaceId, 'recovery_backup');
      const context = resolveTowerPgWorkspaceContext(this);
      if (context.workspaceId === workspaceId) {
        await syncE1WorkspaceAccess({ custody, transport: this.e1Context().transport, identity: await this.e1Identity(), workspaceId }).catch((error) => {
          if (error?.details?.security_alert) this.e1SecurityAlert = e1ErrorMessage(error);
        });
      }
      await this.refreshE1WorkspaceStatus();
      this.e1PanelNotice = 'Backup restored on this device. It was checked against the workspace before use.';
      return true;
    });
  },
};
