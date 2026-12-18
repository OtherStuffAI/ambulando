import { readableIdentityLabel } from './profile-identity.js';
import { channelMoveMixin } from './channel-move-ui.js';
/**
 * Channel and group management methods extracted from app.js.
 *
 * Pure utility functions are exported individually for direct testing.
 * The channelsManagerMixin object contains methods that use `this` (the Alpine store)
 * and should be spread into the store definition.
 */

import {
  getChannelsByOwner,
  upsertChannel,
  upsertGroup,
  deleteGroupById,
  getAddressBookPeople,
  getWorkspaceMembers,
  getMessagePresentationWindowByChannel,
  upsertAddressBookPerson,
  replaceWorkspaceMembers,
  hasWorkspaceDb,
} from './db.js';
import {
  createGroup,
  addGroupMember,
  rotateGroup,
  deleteGroupMember,
  updateGroup,
  getGroups,
  getGroupKeys,
  deleteGroup,
  getTowerPgChannelGrants,
  getTowerPgWorkspaceGroups,
  getTowerPgWorkspaceMembers,
} from './api.js';
import {
  addTowerPgWorkspaceChildGroup,
  addTowerPgWorkspaceGroupMember,
  createTowerPgWorkspaceGroup,
  createTowerPgWorkspaceScope,
  createTowerPgWorkspaceMember,
  createTowerPgChannelGrant,
  createTowerPgScopeChannel,
  deleteTowerPgChannelGrant,
  removeTowerPgWorkspaceChildGroup,
  removeTowerPgWorkspaceGroupMember,
  reorderTowerPgChannel,
  updateTowerPgChannel,
  updateTowerPgChannelGrant,
  updateTowerPgWorkspaceMemberProfile,
  queueTowerPendingWrite,
} from './tower-command-intents.js';
import {
  outboundChannel,
  recordFamilyHash,
} from './translators/chat.js';
import {
  moveChannelInOrder,
  moveChannelToScopePosition,
  normalizeChannelOrder,
  sortChannelsByOrder,
  sortChannelsByScopePosition,
} from './channel-order.js';
import {
  bootstrapWrappedGroupKeys,
  buildWrappedMemberKeys,
  cacheGroupKey,
  createGroupIdentity,
  getLastGroupKeyBootstrapDiagnostics,
  wrapKnownGroupKeyForMember,
} from './crypto/group-keys.js';
import { sameListBySignature, toRaw } from './utils/state-helpers.js';
import { isTaskUnscoped, matchesTaskBoardScope } from './task-board-scopes.js';
import { buildSuperBasedConnectionToken } from './superbased-token.js';
import { APP_NPUB } from './app-identity.js';
import { flightDeckLog, flightDeckTrace } from './logging.js';
import { isTowerPgBackendMode } from './backend-mode.js';
import {
  DM_SCOPE_ID,
  buildDmChannelDescription,
  findExistingDmChannel,
  isDmChannel,
  isDmScope,
  resolveDmScope,
} from './dm-scope.js';
import {
  hydrateTowerPgAudioNotes,
  mapPgChannelToLocal,
  resolveTowerPgWorkspaceContext,
} from './pg-read-hydrator.js';
import { buildPgChannelTaskBoardId, parsePgTaskBoardId } from './pg-record-context.js';
import { readAgentChatConfig, writeAgentChatConfig } from './agent-direct-chat.js';
import {
  beginNavigationTiming,
  formatNavigationTimings,
  markNavigationTiming,
  publishNavigationTiming,
  recordNavigationPointer,
  waitForNavigationPaint,
} from './navigation-paint.js';
import {
  buildSidebarActiveChannelIds,
  buildSidebarScopeChannelGroups,
  buildSidebarUnreadChannels,
} from './sidebar-navigation.js';

// ---------------------------------------------------------------------------

const FULL_NPUB_PATTERN = /^npub1[023456789acdefghjklmnpqrstuvwxyz]{50,}$/i;
const SYSTEM_SCOPE_IDS = new Set(['__all__', '__recent__', '__unscoped__']);
const mentionRosterRequests = new WeakMap();
const sidebarProjectionCache = new WeakMap();

function memoizedSidebarProjection(store, key, references, build) {
  let cache = sidebarProjectionCache.get(store);
  if (!cache) {
    cache = new Map();
    sidebarProjectionCache.set(store, cache);
  }
  const previous = cache.get(key);
  const unchanged = previous
    && previous.references.length === references.length
    && references.every((value, index) => Object.is(value, previous.references[index]));
  if (unchanged) return previous.value;
  const value = build();
  cache.set(key, { references: [...references], value });
  return value;
}

function refreshPgChannelInBackground(store, channelId) {
  const key = String(channelId || '').trim();
  if (!key) return Promise.resolve();
  return store.requestTowerSyncFamily?.('channel-messages', key, { freshMs: 15_000 }) ?? Promise.resolve();
}

function channelSelectionNow() {
  return globalThis.performance?.now?.() ?? Date.now();
}

function traceChannelSelection(store, message, details = {}) {
  store.traceFlightDeckTiming?.('channel selection', { message, ...details });
  flightDeckTrace('channel-selection', message, details);
}
// Pure utility functions (no `this` dependency)
// ---------------------------------------------------------------------------

/**
 * Filter channels to only those the viewer should see.
 * The workspace owner sees all channels. Guest viewers see channels when
 * their real user npub is either listed as a participant or belongs to one of
 * the channel delivery groups.
 */
export function filterChannelsForViewer(channels, viewerNpub, workspaceOwnerNpub, groups = []) {
  // Self conversations never inherit visibility from workspace ownership or
  // cached delivery groups when identities switch on the same browser.
  channels = channels.filter(channel => {
    const participants = [...new Set(channel?.participant_npubs || [])];
    return !isDmChannel(channel) || participants.length !== 1 || participants[0] === viewerNpub;
  });
  if (!viewerNpub || viewerNpub === workspaceOwnerNpub) return channels;
  const accessibleGroupRefs = new Set();
  for (const group of Array.isArray(groups) ? groups : []) {
    const members = Array.isArray(group?.member_npubs) ? group.member_npubs : [];
    if (!members.includes(viewerNpub)) continue;
    if (group.group_id) accessibleGroupRefs.add(String(group.group_id));
    if (group.group_npub) accessibleGroupRefs.add(String(group.group_npub));
  }

  return channels.filter((ch) => {
    const participants = ch.participant_npubs;
    if (Array.isArray(participants) && participants.includes(viewerNpub)) return true;

    const channelGroupRefs = Array.isArray(ch.group_ids)
      ? ch.group_ids.map((ref) => String(ref || '').trim()).filter(Boolean)
      : [];
    if (channelGroupRefs.some((ref) => accessibleGroupRefs.has(ref))) return true;

    if (!Array.isArray(participants) || participants.length === 0) return true;
    return false;
  });
}

export function filterChannelsByScope(channels, selectedBoardId, selectedBoardScope, scopesMap = new Map()) {
  const liveChannels = (Array.isArray(channels) ? channels : [])
    .filter((channel) => channel && channel.record_state !== 'deleted');
  if (!selectedBoardId || selectedBoardId === '__all__' || selectedBoardId === '__recent__') {
    return liveChannels;
  }
  if (isDmScope(selectedBoardId) || isDmScope(selectedBoardScope)) {
    return liveChannels.filter((channel) => isDmChannel(channel));
  }
  if (selectedBoardId === '__unscoped__') {
    return liveChannels.filter((channel) => !isDmChannel(channel) && isTaskUnscoped(channel, scopesMap));
  }
  if (!selectedBoardScope) return liveChannels;
  return liveChannels.filter((channel) =>
    !isDmChannel(channel)
    && matchesTaskBoardScope(channel, selectedBoardScope, scopesMap, { includeDescendants: true }),
  );
}

function getChannelScopeId(channel) {
  return String(
    channel?.scope_id
    || channel?.scope_l5_id
    || channel?.scope_l4_id
    || channel?.scope_l3_id
    || channel?.scope_l2_id
    || channel?.scope_l1_id
    || '',
  ).trim();
}

export function findExistingNamedChannel(channels = [], title = '', scopeId = '') {
  const targetTitle = String(title || '').trim().toLowerCase();
  const targetScopeId = String(scopeId || '').trim();
  if (!targetTitle || !targetScopeId) return null;
  return (Array.isArray(channels) ? channels : [])
    .find((channel) =>
      channel?.record_state !== 'deleted'
      && String(channel.title || channel.name || '').trim().toLowerCase() === targetTitle
      && String(channel.scope_id || channel.scope_l1_id || '').trim() === targetScopeId,
    ) || null;
}

function groupSignature(group) {
  return [
    String(group?.group_id || ''),
    String(group?.group_npub || ''),
    String(group?.owner_npub || ''),
    String(group?.name || ''),
    String(group?.group_kind || ''),
    String(group?.private_member_npub || ''),
    String(group?.current_epoch || ''),
    [...(group?.member_npubs || [])].map(String).join(','),
    [...(group?.child_group_ids || [])].map(String).join(','),
    [...(group?.effective_member_npubs || [])].map(String).join(','),
  ].join('|');
}

function towerPgErrorCode(error) {
  const text = String(error?.responseText || error?.message || '');
  const jsonStart = text.indexOf('{');
  if (jsonStart < 0) return '';
  try {
    return String(JSON.parse(text.slice(jsonStart))?.code || '').trim();
  } catch {
    return '';
  }
}

function mapTowerPgActor(actor = {}) {
  const actorId = String(actor.actor_id || actor.id || '').trim();
  const npub = String(actor.npub || '').trim();
  if (!actorId && !npub) return null;
  return {
    actor_id: actorId,
    id: actorId,
    npub,
    kind: String(actor.kind || '').trim() || null,
    display_name: String(actor.display_name || '').trim() || null,
    picture: String(actor.picture || actor.image || actor.avatar_url || actor.avatar || '').trim() || null,
  };
}

function actorKindForGroupMember(store, member = {}) {
  const npub = String(member?.npub || '').trim();
  const authoritative = (store.pgWorkspaceMembers || []).find((candidate) => candidate?.npub === npub);
  return String(
    member?.kind
    || member?.actor_kind
    || member?.actor?.kind
    || authoritative?.kind
    || authoritative?.actor_kind
    || 'human',
  ).trim().toLowerCase() || 'human';
}

function mapTowerPgGroupEntry(group = {}, { workspaceOwnerNpub = '' } = {}) {
  const members = Array.isArray(group.members)
    ? group.members.map(mapTowerPgActor).filter(Boolean)
    : [];
  const effectiveMembers = Array.isArray(group.effective_members)
    ? group.effective_members.map(mapTowerPgActor).filter(Boolean)
    : members;
  const memberNpubs = Array.isArray(group.member_npubs)
    ? group.member_npubs.map((member) => String(member || '').trim()).filter(Boolean)
    : members.map((member) => member.npub).filter(Boolean);
  const effectiveMemberNpubs = Array.isArray(group.effective_member_npubs)
    ? group.effective_member_npubs.map((member) => String(member || '').trim()).filter(Boolean)
    : effectiveMembers.map((member) => member.npub).filter(Boolean);
  const groupId = String(group.group_id || group.id || '').trim();
  return {
    group_id: groupId,
    group_npub: groupId,
    current_epoch: 1,
    owner_npub: workspaceOwnerNpub,
    name: String(group.name || '').trim() || 'Untitled group',
    group_kind: String(group.group_kind || group.kind || 'custom').trim() || 'custom',
    private_member_npub: null,
    member_npubs: memberNpubs,
    members,
    child_group_ids: Array.isArray(group.child_group_ids) ? group.child_group_ids.map(String).filter(Boolean) : [],
    parent_group_ids: Array.isArray(group.parent_group_ids) ? group.parent_group_ids.map(String).filter(Boolean) : [],
    effective_member_npubs: effectiveMemberNpubs,
    effective_members: effectiveMembers,
    pg_backend: true,
  };
}

function normalizeGroupMemberNpubs(entries = []) {
  return [...new Set((entries || [])
    .map((entry) => {
      if (typeof entry === 'string') return entry.trim();
      if (entry && typeof entry === 'object') {
        return String(entry.member_npub || entry.npub || '').trim();
      }
      return String(entry || '').trim();
    })
    .filter(Boolean))];
}

/**
 * Normalize a raw group object from the API into a consistent shape.
 */
export function mapGroupEntry(group) {
  const rawMembers = Array.isArray(group.members)
    ? group.members
    : (Array.isArray(group.member_npubs) ? group.member_npubs : []);
  return {
    group_id: group.id ?? group.group_id,
    group_npub: group.group_npub ?? group.group_id ?? group.id,
    current_epoch: Number(group.current_epoch || 1),
    owner_npub: group.owner_npub,
    name: group.name,
    group_kind: group.group_kind || 'shared',
    private_member_npub: group.private_member_npub ?? null,
    member_npubs: normalizeGroupMemberNpubs(rawMembers),
  };
}

/**
 * Map a createGroup API response into the local group shape.
 */
export function mapCreatedGroup(response, name, ownerNpub) {
  const groupNpub = response.group_npub ?? response.group_id ?? response.id;
  return {
    group_id: response.group_id ?? response.id ?? groupNpub,
    group_npub: groupNpub,
    current_epoch: Number(response.current_epoch || 1),
    owner_npub: ownerNpub,
    name: response.name ?? name,
    group_kind: response.group_kind || 'shared',
    private_member_npub: response.private_member_npub ?? null,
    member_npubs: normalizeGroupMemberNpubs(response.members ?? []),
  };
}

/**
 * Map a rotateGroup API response into the local group shape.
 */
export function mapRotatedGroup(response, groupIdentity, group, nextMembers, options) {
  const rawMembers = Array.isArray(response.members) && response.members.length > 0
    ? response.members
    : nextMembers;
  return {
    group_id: response.group_id ?? group.group_id,
    group_npub: response.group_npub ?? groupIdentity.npub,
    current_epoch: Number(response.current_epoch || ((group.current_epoch || 1) + 1)),
    owner_npub: response.owner_npub ?? group.owner_npub,
    name: response.name ?? options.name ?? group.name,
    group_kind: response.group_kind || group.group_kind || 'shared',
    private_member_npub: response.private_member_npub ?? group.private_member_npub ?? null,
    member_npubs: normalizeGroupMemberNpubs(rawMembers),
  };
}

/**
 * Deduplicate and normalize member npubs, ensuring the owner is first.
 */
export function deduplicateMembers(ownerNpub, memberNpubs) {
  return [...new Set([ownerNpub, ...normalizeGroupMemberNpubs(memberNpubs)])];
}

/**
 * Compute added/removed members between desired and existing sets.
 */
export function computeGroupMemberDiff(desiredMembers, existingMembers) {
  const membersToAdd = desiredMembers.filter((m) => !existingMembers.includes(m));
  const membersToRemove = existingMembers.filter((m) => !desiredMembers.includes(m));
  return { membersToAdd, membersToRemove };
}

/**
 * Parse a comma-separated query string and extract valid npub entries.
 */
export function parseGroupMemberQueryNpubs(query) {
  const raw = String(query || '').trim();
  if (!raw) return [];
  const parts = raw.split(',').map((v) => v.trim()).filter(Boolean);
  const seen = new Set();
  const result = [];
  for (const part of parts) {
    if (part.startsWith('npub1') && part.length >= 60 && !seen.has(part)) {
      seen.add(part);
      result.push(part);
    }
  }
  return result;
}

export const PG_CHANNEL_GRANT_CAPACITY_PRESETS = Object.freeze({
  viewer: Object.freeze([
    'channel.read',
    'task.read',
    'doc.read',
    'file.read',
    'audio_note.read',
  ]),
  contributor: Object.freeze([
    'channel.read',
    'channel.write',
    'task.read',
    'task.create',
    'task.update',
    'task.comment',
    'comment.create',
    'doc.read',
    'doc.write',
    'file.read',
    'file.write',
    'audio_note.read',
    'audio_note.write',
  ]),
  manager: Object.freeze([
    'channel.read',
    'channel.write',
    'channel.manage',
    'channel.grants.read',
    'channel.grants.manage',
    'task.read',
    'task.create',
    'task.update',
    'task.comment',
    'comment.create',
    'doc.read',
    'doc.write',
    'file.read',
    'file.write',
    'audio_note.read',
    'audio_note.write',
  ]),
  agent: Object.freeze([
    'channel.read',
    'channel.write',
    'task.read',
    'task.create',
    'comment.create',
    'doc.read',
    'doc.write',
    'file.read',
    'file.write',
    'audio_note.read',
    'audio_note.write',
  ]),
});

export function permissionsForPgChannelCapacity(capacity) {
  const key = String(capacity || '').trim();
  const permissions = PG_CHANNEL_GRANT_CAPACITY_PRESETS[key] || PG_CHANNEL_GRANT_CAPACITY_PRESETS.viewer;
  return [...permissions];
}

function normalizePgChannelCapacity(capacity) {
  const value = String(capacity || '').trim();
  if (value === 'view') return 'viewer';
  if (value === 'contribute') return 'contributor';
  if (value === 'manage') return 'manager';
  return ['viewer', 'contributor', 'manager', 'agent'].includes(value) ? value : 'viewer';
}

function accessLevelForPgChannelCapacity(capacity) {
  const key = String(capacity || '').trim();
  if (key === 'viewer') return 'view';
  if (key === 'contributor') return 'contribute';
  if (key === 'manager') return 'manage';
  return '';
}

function buildPgChannelGrantMutationPayload(capacity) {
  const accessLevel = accessLevelForPgChannelCapacity(capacity);
  return accessLevel
    ? { access_level: accessLevel }
    : { permissions: permissionsForPgChannelCapacity(capacity) };
}

function permissionSetSignature(permissions = []) {
  return [...new Set((permissions || []).map((permission) => String(permission || '').trim()).filter(Boolean))]
    .sort()
    .join('|');
}

const PG_CHANNEL_GRANT_CAPACITY_BY_SIGNATURE = new Map(
  Object.entries(PG_CHANNEL_GRANT_CAPACITY_PRESETS)
    .map(([capacity, permissions]) => [permissionSetSignature(permissions), capacity])
);

async function ensureTowerPgDmScope(store, { workspaceId, workspaceOwnerNpub, baseUrl, appNpub }) {
  const existingScope = resolveDmScope(store.scopes || []);
  if (existingScope?.record_id && existingScope.record_id !== DM_SCOPE_ID) {
    return existingScope.record_id;
  }
  if (store.dmScopeId && store.dmScopeId !== DM_SCOPE_ID) return store.dmScopeId;

  // Tower provisions the DMs scope at workspace setup; refresh before falling
  // back to creating one (older Towers only — creation needs scope.create).
  if (typeof store.refreshScopes === 'function') {
    try {
      await store.refreshScopes();
      const refreshedScope = resolveDmScope(store.scopes || []);
      if (refreshedScope?.record_id && refreshedScope.record_id !== DM_SCOPE_ID) {
        return refreshedScope.record_id;
      }
    } catch {
      // Fall through to the create path below.
    }
  }

  const createdScope = await createTowerPgWorkspaceScope(store, workspaceId, {
    name: 'DMs',
    description: 'Direct message conversations',
    kind: 'dm',
  }, { baseUrl, appNpub });
  const scopeRow = createdScope?.scope ? createdScope.scope : createdScope;
  const scopeId = scopeRow.id || scopeRow.record_id;
  if (!scopeId) throw new Error('Tower PG did not return a DMs scope id.');

  const mappedScope = {
    record_id: scopeId,
    owner_npub: workspaceOwnerNpub,
    title: scopeRow.name || 'DMs',
    description: scopeRow.description || 'Direct message conversations',
    level: 'l1',
    parent_id: null,
    l1_id: scopeId,
    record_state: 'active',
    pg_backend: true,
    pg_kind: 'dm',
  };
  store.scopes = [...(store.scopes || []).filter((scope) => scope.record_id !== scopeId), mappedScope];
  store.selectedBoardId = scopeId;
  store.persistSelectedBoardId?.(scopeId);
  return scopeId;
}

async function ensureTowerPgDmChannelGrant(store, { workspaceId, baseUrl, appNpub, targetNpub, channelId }) {
  // Tower grants both DM participants Manage at channel creation and owns
  // workspace membership; this helper only repairs older asymmetric DMs and
  // never enrolls new members.
  if (!canCurrentActorManageTowerPgChannelGrants(store)) {
    return store.getPgWorkspaceMemberActorId?.(targetNpub) || '';
  }

  let actorId = store.getPgWorkspaceMemberActorId?.(targetNpub) || '';
  if (!actorId) {
    await store.refreshTowerPgWorkspaceMembers?.({ force: true, limit: 200 }).catch(() => []);
    actorId = store.getPgWorkspaceMemberActorId?.(targetNpub) || '';
  }
  if (!actorId) return '';

  await createTowerPgChannelGrant(store, workspaceId, channelId, {
    principal_type: 'actor',
    principal_id: actorId,
    access_level: 'manage',
  }, { baseUrl, appNpub });
  return actorId;
}

async function ensureTowerPgDmChannel(store, targetNpub) {
  const ownerNpub = store.workspaceOwnerNpub;
  const memberNpub = store.session?.npub;
  const cleanTargetNpub = String(targetNpub || '').trim();
  if (!ownerNpub || !memberNpub || !cleanTargetNpub) return null;

  const { workspaceId, workspaceOwnerNpub, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(store);
  if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected.');

  // Covers the new-DM picker, profile/agent shortcuts, existing-DM repair and
  // send preparation. Cached conversations remain readable but are not proof
  // that their former participant still belongs to this workspace.
  if (cleanTargetNpub !== memberNpub && !(store.pgWorkspaceMembers || []).some(member => member.npub === cleanTargetNpub)) {
    const error = new Error('This identity is no longer in this workspace. Ask the owner to add the exact npub before starting or sending a DM.');
    error.code = 'dm_participant_not_member';
    throw error;
  }

  const existing = findExistingDmChannel(store.channels || [], [memberNpub, cleanTargetNpub]);
  if (existing?.record_id) {
    if (memberNpub === cleanTargetNpub) return existing;
    await ensureTowerPgDmChannelGrant(store, {
      workspaceId,
      baseUrl,
      appNpub,
      targetNpub: cleanTargetNpub,
      channelId: existing.record_id,
    });
    return existing;
  }

  const scopeId = await ensureTowerPgDmScope(store, { workspaceId, workspaceOwnerNpub, baseUrl, appNpub });
  if (!scopeId || scopeId === DM_SCOPE_ID) throw new Error('Select the DMs scope before creating a DM.');

  const dmDescription = buildDmChannelDescription([memberNpub, cleanTargetNpub]);
  const result = await createTowerPgScopeChannel(store, workspaceId, scopeId, {
    name: `DM: ${cleanTargetNpub}`,
    description: dmDescription,
    kind: 'dm',
    participant_npubs: [...new Set([memberNpub, cleanTargetNpub])],
  }, { baseUrl, appNpub });
  const channelRow = {
    ...mapPgChannelToLocal(result.channel, { workspaceOwnerNpub }),
    description: result.channel?.description || dmDescription,
    channel_type: 'dm',
  };
  if (!findExistingDmChannel([channelRow], [memberNpub, cleanTargetNpub])) {
    throw new Error('Tower returned a DM with missing or different participants. Refresh before opening it.');
  }
  await upsertChannel(channelRow);
  store.channels = [...(store.channels || []).filter((channel) => channel.record_id !== channelRow.record_id), channelRow];
  await store.rememberPeople?.([ownerNpub, cleanTargetNpub], 'chat');
  return channelRow;
}

export function capacityForPgChannelPermissions(permissions = []) {
  const exact = PG_CHANNEL_GRANT_CAPACITY_BY_SIGNATURE.get(permissionSetSignature(permissions));
  if (exact) return exact;
  // Tower's creator bundle also contains the retired channel.grant alias. It is still Manage;
  // retain that concrete permission when editing rather than silently discarding it.
  if (permissions.includes('channel.grant')
    && permissionSetSignature(permissions.filter(permission => permission !== 'channel.grant'))
      === permissionSetSignature(PG_CHANNEL_GRANT_CAPACITY_PRESETS.manager)) return 'manager';
  return 'custom';
}

export function describePgPermissionDenied(error, fallbackAction = 'do this') {
  const permission = String(error?.requiredPermission || '').trim();
  if (permission === 'channel.grants.manage' || permission === 'channel.grants.read' || permission === 'channel.manage') {
    return 'You need Manage access on this channel to do that.';
  }
  if (
    permission === 'channel.write'
    || permission === 'comment.create'
    || permission.startsWith('task.')
    || permission.endsWith('.write')
  ) {
    return 'You need Contribute access on this channel to do that.';
  }
  if (permission.endsWith('.read')) {
    return 'You need View access on this channel to do that.';
  }
  if (permission.startsWith('workspace.') || permission === 'scope.create' || permission === 'scope.manage') {
    return 'Only workspace admins can do that.';
  }
  return `You do not have permission to ${fallbackAction}.`;
}

export function aggregatePgChannelGrants(grants = []) {
  const byPrincipal = new Map();
  for (const grant of Array.isArray(grants) ? grants : []) {
    const rawPrincipalType = String(grant?.principal_type || grant?.stored_principal_type || '').trim();
    const principalType = rawPrincipalType === 'person' ? 'actor' : rawPrincipalType;
    const principalId = String(
      grant?.principal_id
      || grant?.principal?.actor_id
      || grant?.principal?.group_id
      || grant?.principal?.group_npub
      || grant?.principal?.id
      || ''
    ).trim();
    if (!principalType || !principalId) continue;
    const key = `${principalType}:${principalId}`;
    const existing = byPrincipal.get(key) || {
      key,
      principal_type: principalType,
      principal_id: principalId,
      permissions: [],
      grants: [],
      created_at: grant?.created_at || null,
      updated_at: grant?.updated_at || grant?.created_at || null,
      principal_npub: String(grant?.principal_npub || grant?.actor_npub || grant?.npub || '').trim(),
      inherited_from_scope_id: String(grant?.inherited_from_scope_id || '').trim() || undefined,
      source: grant?.source || (grant?.inherited_from_scope_id ? 'scope' : 'channel'),
    };
    const grantPrincipalNpub = String(grant?.principal_npub || grant?.actor_npub || grant?.npub || grant?.principal?.npub || '').trim();
    if (grantPrincipalNpub) existing.principal_npub = grantPrincipalNpub;
    const grantPermissions = pgChannelGrantPermissionNames(grant);
    existing.permissions = [
      ...new Set([
        ...existing.permissions,
        ...grantPermissions.map((permission) => String(permission || '').trim()).filter(Boolean),
      ]),
    ].sort();
    existing.grants.push(grant);
    existing.updated_at = grant?.updated_at || grant?.created_at || existing.updated_at;
    byPrincipal.set(key, existing);
  }
  return [...byPrincipal.values()].map((entry) => ({
    ...entry,
    capacity: capacityForPgChannelPermissions(entry.permissions),
  }));
}

// Shared by the bulk-access preview and write path so both classify a channel
// identically: custom grants are never rewritten and matching grants are left alone.
export function planPgChannelBulkGrantChange(grants = [], principalKey = '', capacity = '') {
  const existing = aggregatePgChannelGrants(grants).find((grant) => grant?.key === principalKey) || null;
  if (!existing) return { action: 'create', currentCapacity: '' };
  if (existing.capacity === 'custom') return { action: 'custom', currentCapacity: 'custom' };
  if (existing.capacity === capacity) return { action: 'unchanged', currentCapacity: existing.capacity };
  // An update replaces the preset, so flag changes that take abilities away
  // (for example Contributor -> Viewer) for the preview to call out.
  const next = new Set(permissionsForPgChannelCapacity(capacity));
  const reduces = (PG_CHANNEL_GRANT_CAPACITY_PRESETS[existing.capacity] || []).some((permission) => !next.has(permission));
  return { action: 'update', currentCapacity: existing.capacity, reduces };
}

function normalizePgChannelGrantLikeAccessRow(row = {}, { inheritedScopeId = '' } = {}) {
  const normalized = normalizeNewChannelAccessRow(row);
  if (!normalized) return null;
  return {
    principal_type: normalized.principal_type,
    principal_id: normalized.principal_id,
    access_level: accessLevelForPgChannelCapacity(normalized.capacity) || normalized.capacity,
    permissions: permissionsForPgChannelCapacity(normalized.capacity),
    inherited_from_scope_id: inheritedScopeId || undefined,
    source: inheritedScopeId ? 'scope' : 'channel',
  };
}

function normalizePgChannelGrantLikeRow(row = {}, { inheritedScopeId = '' } = {}) {
  const rawPrincipalType = String(row?.principal_type || row?.stored_principal_type || '').trim();
  const principalType = rawPrincipalType === 'person' ? 'actor' : rawPrincipalType;
  const principalId = String(
    row?.principal_id
    || row?.principal?.actor_id
    || row?.principal?.group_id
    || row?.principal?.group_npub
    || row?.principal?.id
    || ''
  ).trim();
  if (!['actor', 'group'].includes(principalType) || !principalId) return null;
  return {
    ...row,
    principal_type: principalType,
    principal_id: principalId,
    permissions: pgChannelGrantPermissionNames(row),
    inherited_from_scope_id: inheritedScopeId || row?.inherited_from_scope_id || undefined,
    source: inheritedScopeId || row?.inherited_from_scope_id ? 'scope' : (row?.source || 'channel'),
  };
}

function scopeChannelAccessSourceArrays(scope = {}) {
  const metadata = scope?.metadata && typeof scope.metadata === 'object' && !Array.isArray(scope.metadata)
    ? scope.metadata
    : {};
  return [
    scope?.default_channel_access_rows,
    scope?.scope_channel_access_rows,
    scope?.channel_access_rows,
    scope?.default_access_rows,
    scope?.access_rows,
    metadata?.default_channel_access_rows,
    metadata?.scope_channel_access_rows,
    metadata?.channel_access_rows,
    metadata?.default_access_rows,
    scope?.default_channel_grants,
    scope?.scope_channel_grants,
    scope?.channel_grants,
    scope?.grants,
    metadata?.default_channel_grants,
    metadata?.scope_channel_grants,
    metadata?.channel_grants,
  ].filter(Array.isArray);
}

export function scopeChannelAccessRows(scope = {}) {
  const scopeId = String(scope?.record_id || scope?.id || '').trim();
  const byPrincipal = new Map();
  for (const rows of scopeChannelAccessSourceArrays(scope)) {
    for (const row of rows) {
      const hasPermissionShape = Array.isArray(row?.permissions) || Boolean(row?.permission);
      const normalized = hasPermissionShape
        ? (
          normalizePgChannelGrantLikeRow(row, { inheritedScopeId: scopeId })
          || normalizePgChannelGrantLikeAccessRow(row, { inheritedScopeId: scopeId })
        )
        : (
          normalizePgChannelGrantLikeAccessRow(row, { inheritedScopeId: scopeId })
          || normalizePgChannelGrantLikeRow(row, { inheritedScopeId: scopeId })
        );
      if (!normalized) continue;
      byPrincipal.set(`${normalized.principal_type}:${normalized.principal_id}`, normalized);
    }
  }
  return [...byPrincipal.values()];
}

function cloneScopeChannelAccessRowsForDraft(scope = {}) {
  return scopeChannelAccessRows(scope).map((row) => {
    const detectedCapacity = capacityForPgChannelPermissions(row.permissions);
    return {
      id: crypto.randomUUID(),
      principal_type: row.principal_type,
      principal_id: row.principal_id,
      capacity: detectedCapacity,
      ...(detectedCapacity === 'custom' ? { permissions: [...row.permissions] } : {}),
    };
  });
}

function overlayInheritedScopeGrants({ directGrants = [], inheritedGrants = [] } = {}) {
  const directRows = aggregatePgChannelGrants(directGrants).map((row) => ({
    ...row,
    inherited: false,
    source: 'channel',
  }));
  const rowsByKey = new Map(directRows.map((row) => [row.key, row]));
  for (const row of aggregatePgChannelGrants(inheritedGrants)) {
    if (rowsByKey.has(row.key)) continue;
    rowsByKey.set(row.key, {
      ...row,
      key: `scope:${row.inherited_from_scope_id || 'scope'}:${row.key}`,
      inherited: true,
      source: 'scope',
    });
  }
  return [...rowsByKey.values()];
}

function embeddedChannelGrants(channel = {}) {
  return [
    ...(Array.isArray(channel?.channel_grants) ? channel.channel_grants : []),
    ...(Array.isArray(channel?.grants) ? channel.grants : []),
    ...(Array.isArray(channel?.access_grants) ? channel.access_grants : []),
  ];
}

function pgChannelGrantPermissionNames(grant) {
  const permissions = Array.isArray(grant?.permissions)
    ? grant.permissions
    : [grant?.permission];
  const normalizedPermissions = permissions.map((permission) => String(permission || '').trim()).filter(Boolean);
  if (normalizedPermissions.length > 0) return normalizedPermissions;
  const accessLevel = String(grant?.access_level || grant?.accessLevel || grant?.capacity || '').trim();
  return accessLevel ? permissionsForPgChannelCapacity(normalizePgChannelCapacity(accessLevel)) : [];
}

function groupHasEffectiveMember(group, viewerNpub) {
  if (!group || !viewerNpub) return false;
  const memberNpubs = [
    ...(Array.isArray(group.effective_member_npubs) ? group.effective_member_npubs : []),
    ...(Array.isArray(group.member_npubs) ? group.member_npubs : []),
  ].map((member) => String(member || '').trim()).filter(Boolean);
  return memberNpubs.includes(viewerNpub);
}

export function canManagePgChannelGrantsFromRows({
  grants = [],
  actorId = '',
  viewerNpub = '',
  groups = [],
  canAdminWorkspace = false,
} = {}) {
  if (canAdminWorkspace) return true;
  const normalizedActorId = String(actorId || '').trim();
  const normalizedViewerNpub = String(viewerNpub || '').trim();
  const groupById = new Map(
    (Array.isArray(groups) ? groups : [])
      .filter((group) => group?.group_id || group?.id)
      .map((group) => [String(group.group_id || group.id), group])
  );

  return (Array.isArray(grants) ? grants : []).some((grant) => {
    if (!pgChannelGrantPermissionNames(grant).includes('channel.grants.manage')) return false;
    const rawPrincipalType = String(grant?.principal_type || grant?.stored_principal_type || '').trim();
    const principalType = rawPrincipalType === 'person' ? 'actor' : rawPrincipalType;
    const principalId = String(
      grant?.principal_id
      || grant?.principal?.actor_id
      || grant?.principal?.id
      || ''
    ).trim();
    if (principalType === 'actor') {
      return Boolean(normalizedActorId && principalId === normalizedActorId);
    }
    if (principalType === 'group') {
      return groupHasEffectiveMember(groupById.get(principalId), normalizedViewerNpub);
    }
    return false;
  });
}

export function canManagePgChannelFromRows({
  grants = [],
  actorId = '',
  viewerNpub = '',
  groups = [],
  canAdminWorkspace = false,
} = {}) {
  if (canAdminWorkspace) return true;
  const normalizedActorId = String(actorId || '').trim();
  const normalizedViewerNpub = String(viewerNpub || '').trim();
  const groupById = new Map(
    (Array.isArray(groups) ? groups : [])
      .filter((group) => group?.group_id || group?.id)
      .map((group) => [String(group.group_id || group.id), group])
  );
  return (Array.isArray(grants) ? grants : []).some((grant) => {
    if (!pgChannelGrantPermissionNames(grant).includes('channel.manage')) return false;
    const rawPrincipalType = String(grant?.principal_type || grant?.stored_principal_type || '').trim();
    const principalType = rawPrincipalType === 'person' ? 'actor' : rawPrincipalType;
    const principalId = String(grant?.principal_id || grant?.principal?.actor_id || grant?.principal?.id || '').trim();
    if (principalType === 'actor') return Boolean(normalizedActorId && principalId === normalizedActorId);
    if (principalType === 'group') return groupHasEffectiveMember(groupById.get(principalId), normalizedViewerNpub);
    return false;
  });
}

function canCurrentActorManageTowerPgChannelGrants(store = {}) {
  const { workspace } = resolveTowerPgWorkspaceContext(store);
  const permissions = pgMePermissionNames(workspace);
  if (permissions.includes('channel.grants.manage')) return true;
  if (Boolean(store.canAdminWorkspace)) return true;

  return canManagePgChannelGrantsFromRows({
    grants: Array.isArray(store.channelGrants) ? store.channelGrants : [],
    actorId: pgMeActorId(workspace),
    viewerNpub: pgMeActorNpub(workspace) || store.session?.npub || '',
    groups: (Array.isArray(store.currentWorkspaceGroups) && store.currentWorkspaceGroups.length > 0
      ? store.currentWorkspaceGroups
      : Array.isArray(store.groups) ? store.groups : []),
    canAdminWorkspace: false,
  });
}

function pgMePermissionNames(workspace = {}) {
  return (Array.isArray(workspace?.pgMe?.permissions) ? workspace.pgMe.permissions : [])
    .map((permission) => String(permission || '').trim())
    .filter(Boolean);
}

function pgMeActorId(workspace = {}) {
  return String(
    workspace?.pgMe?.actor?.actor_id
    || workspace?.pgMe?.actor?.id
    || workspace?.pgMe?.actor_id
    || ''
  ).trim();
}

function pgMeActorNpub(workspace = {}) {
  return String(
    workspace?.pgMe?.actor?.npub
    || workspace?.pgSessionNpub
    || ''
  ).trim();
}

function normalizeNewChannelAccessRow(row = {}) {
  const principalType = String(row.principal_type || row.principalType || '').trim();
  const principalId = String(row.principal_id || row.principalId || '').trim();
  const capacity = String(row.capacity || row.access_level || row.accessLevel || '').trim();
  if (!['actor', 'group'].includes(principalType) || !principalId) return null;
  return {
    principal_type: principalType,
    principal_id: principalId,
    capacity: capacity === 'custom' && Array.isArray(row.permissions) && row.permissions.length
      ? 'custom' : normalizePgChannelCapacity(capacity),
    ...(capacity === 'custom' && Array.isArray(row.permissions) ? { permissions: [...row.permissions] } : {}),
  };
}

export function buildChannelAccessGrantPayloads(rows = []) {
  const byPrincipal = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const normalized = normalizeNewChannelAccessRow(row);
    if (!normalized) continue;
    byPrincipal.set(`${normalized.principal_type}:${normalized.principal_id}`, normalized);
  }
  return [...byPrincipal.values()].map((row) => ({
    principal_type: row.principal_type,
    principal_id: row.principal_id,
    ...(row.capacity === 'custom' ? { permissions: [...row.permissions] } : accessLevelForPgChannelCapacity(row.capacity)
      ? { access_level: accessLevelForPgChannelCapacity(row.capacity) }
      : { permissions: permissionsForPgChannelCapacity(row.capacity) }),
  }));
}

// ---------------------------------------------------------------------------
// Mixin — methods that use `this` (the Alpine store)
// ---------------------------------------------------------------------------

// Keep timers outside Alpine's reactive state; one recovery timer per store.
const channelGrantRecovery = new WeakMap();
const channelGrantReads = new WeakMap();

function channelGrantReadContext(store) {
  const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(store);
  return JSON.stringify([workspaceId, baseUrl, appNpub, store.selectedChannelId,
    store.currentWorkspaceKey, store._workspaceSelectionGeneration, store.channelSelectionGeneration]);
}

function transientChannelGrantError(error) {
  if (error?.retryable === false) return false;
  if (error?.status != null) return [408, 429, 500, 502, 503, 504].includes(Number(error.status));
  if (/sign|auth|bunker|permission/i.test(`${error?.code || ''} ${error?.message || ''}`)) return false;
  return /load failed|failed to fetch|network|connection|timeout/i.test(error?.message || '');
}

export const channelsManagerMixin = {
  get newChannelScopeOptions() {
    return (this.scopes || [])
      .filter((scope) => scope?.record_id && scope.record_state !== 'deleted' && !isDmScope(scope))
      .map((scope) => ({
        id: scope.record_id,
        label: this.getScopeBreadcrumb?.(scope.record_id) || scope.title || scope.record_id,
      }));
  },

  get currentConcretePgScopeId() {
    if (!isTowerPgBackendMode()) return '';
    const selectedScopeId = String(this.selectedBoardScope?.record_id || '').trim();
    if (selectedScopeId && !SYSTEM_SCOPE_IDS.has(selectedScopeId) && !isDmScope(selectedScopeId)) return selectedScopeId;
    const board = parsePgTaskBoardId(this.selectedBoardId);
    if (board.type === 'scope' && board.scopeId && !SYSTEM_SCOPE_IDS.has(board.scopeId) && !isDmScope(board.scopeId)) {
      return board.scopeId;
    }
    if (board.type === 'scope') return '';
    const channelScopeId = String(this.selectedChannel?.scope_id || '').trim();
    if (channelScopeId && !SYSTEM_SCOPE_IDS.has(channelScopeId) && !isDmScope(channelScopeId)) return channelScopeId;
    return '';
  },

  openNewChannelScopePicker() {
    this.newChannelScopeId = '';
    this.showNewChannelScopePicker = true;
  },

  closeNewChannelScopePicker() {
    this.showNewChannelScopePicker = false;
    this.newChannelScopeId = '';
  },

  async continueNewChannelWithScope() {
    const scopeId = String(this.newChannelScopeId || '').trim();
    if (!scopeId) {
      this.error = 'Select a scope before creating a channel.';
      return;
    }
    this.showNewChannelScopePicker = false;
    await this.openNewChannelModal({ scopeId });
  },

  // --- channels ---

  async ensureTowerPgDmChannel(targetNpub) {
    return ensureTowerPgDmChannel(this, targetNpub);
  },

  get scopeFilteredChannels() {
    return filterChannelsByScope(
      this.channels,
      this.selectedBoardId,
      this.pgContextScope || this.selectedBoardScope,
      this.scopesMap,
    );
  },

  // Device-only disclosure preferences; no Tower mutation or channel navigation.
  sidebarScopeExpansion: {},

  sidebarScopePreferenceKey(scopeId) {
    const { workspaceId } = resolveTowerPgWorkspaceContext(this);
    return workspaceId && scopeId
      ? `ambulando:scope-channels:${encodeURIComponent(workspaceId)}:${encodeURIComponent(scopeId)}`
      : '';
  },

  isSidebarScopeExpanded(scopeId) {
    const key = this.sidebarScopePreferenceKey(scopeId);
    if (!key) return true;
    if (Object.hasOwn(this.sidebarScopeExpansion, key)) return this.sidebarScopeExpansion[key];
    try {
      // Only the explicit JSON boolean false collapses; malformed values expand.
      return localStorage.getItem(key) !== 'false';
    } catch {
      return true;
    }
  },

  toggleSidebarScope(scopeId) {
    const key = this.sidebarScopePreferenceKey(scopeId);
    if (!key) return;
    const expanded = !this.isSidebarScopeExpanded(scopeId);
    this.sidebarScopeExpansion = { ...this.sidebarScopeExpansion, [key]: expanded };
    try { localStorage.setItem(key, JSON.stringify(expanded)); } catch {
      // Keep the current session usable when browser storage is unavailable.
    }
  },

  get sidebarScopeChannelGroups() {
    return buildSidebarScopeChannelGroups(this.personallyOrderedScopes || this.scopes, this.channels);
  },

  get sidebarActiveChannelIds() {
    const workingResourceKeys = this.deckInboxWorkingResourceKeys;
    return memoizedSidebarProjection(this, 'active-channel-ids', [workingResourceKeys], () => (
      buildSidebarActiveChannelIds(workingResourceKeys)
    ));
  },

  get sidebarUnreadChannels() {
    const activeChannelIds = this.sidebarActiveChannelIds;
    return buildSidebarUnreadChannels(
      this.sidebarScopeChannelGroups,
      (channelId) => this.isChannelUnread?.(channelId) === true,
      (channelId) => activeChannelIds.has(channelId) && !this.isChannelMentionsOnly?.(channelId),
    );
  },

  get dmScope() {
    return resolveDmScope(this.scopes || [], this.workspaceOwnerNpub);
  },

  get dmScopeId() {
    return this.dmScope?.record_id || DM_SCOPE_ID;
  },

  get isDmScopeSelected() {
    return isDmScope(this.selectedBoardId)
      || isDmScope(this.selectedBoardScope)
      || isDmScope(this.pgContextScope);
  },

  get canCreateDmInCurrentScope() {
    return this.isDmScopeSelected;
  },

  canCreateChannelInScope(scopeOrId) {
    const scope = typeof scopeOrId === 'string'
      ? (this.scopesMap?.get?.(scopeOrId) || (this.scopes || []).find((candidate) => candidate?.record_id === scopeOrId))
      : scopeOrId;
    if (!scope?.record_id || scope.record_state === 'deleted') return false;
    if (isDmScope(scope)) return true;
    if (!isTowerPgBackendMode()) return true;
    if (this.canAdminWorkspace || scope.pg_can_manage === true) return true;
    if (scope.pg_can_manage === false) return false;
    const permissions = pgMePermissionNames(this.currentWorkspace || {});
    if (permissions.includes('channel.create')) return true;
    return !this.currentWorkspace?.pgMe;
  },

  ensureSelectedChatChannelInScope({ syncRoute = true } = {}) {
    if (this.pgNavigationRecoveryPending) return this.selectedChannelId;
    const visibleChannels = Array.isArray(this.scopeFilteredChannels) ? this.scopeFilteredChannels : [];
    const selectedVisible = this.selectedChannelId
      && visibleChannels.some((channel) => channel.record_id === this.selectedChannelId);
    if (selectedVisible) return this.selectedChannelId;
    const nextChannelId = visibleChannels[0]?.record_id || null;
    if (nextChannelId) {
      this.selectChannel(nextChannelId, { syncRoute });
      return nextChannelId;
    }
    this.selectedChannelId = null;
    this.closeThread?.({ syncRoute: false });
    this.stopSelectedChannelLiveQuery?.();
    void this.applyMessages?.([], { scrollToLatest: false });
    if (syncRoute) this.syncRoute?.();
    return null;
  },

  async loadLocalChannels(options = {}) {
    const generation = this._workspaceSelectionGeneration;
    const workspaceKey = this.currentWorkspaceKey;
    const ownerNpub = this.workspaceOwnerNpub;
    if (!ownerNpub) return [];
    const channels = await getChannelsByOwner(ownerNpub);
    if (this.currentWorkspaceKey !== workspaceKey || this._workspaceSelectionGeneration !== generation) return [];
    await this.applyChannels(channels, options);
    return channels;
  },

  async refreshChannels() {
    if (isTowerPgBackendMode()) {
      return this.requestTowerSyncFamily?.('channels') ?? [];
    }
    return this.loadLocalChannels();
  },

  scheduleChannelsRefresh(reason = 'background') {
    Promise.resolve()
      .then(() => this.refreshChannels())
      .catch((refreshError) => {
        flightDeckLog('warn', 'settings', `PG channel refresh failed after ${reason}`, {
          error: refreshError?.message || String(refreshError),
        });
      });
  },

  scheduleGroupsRefresh(options = {}, reason = 'background') {
    Promise.resolve()
      .then(() => this.refreshGroups(reason === 'PG group write' ? { ...options, reason: 'mutation' } : options))
      .catch((refreshError) => {
        flightDeckLog('warn', 'groups', `PG group refresh failed after ${reason}`, {
          error: refreshError?.message || String(refreshError),
        });
      });
  },

  ensureChatMentionRoster() {
    const context = resolveTowerPgWorkspaceContext(this);
    const key = JSON.stringify([context.workspaceId, context.baseUrl, context.appNpub,
      this.selectedChannelId, this._workspaceSelectionGeneration, this.channelSelectionGeneration]);
    const previous = mentionRosterRequests.get(this);
    if (previous?.key === key && previous.workspace === this.currentWorkspace && (previous.promise || Date.now() - previous.loadedAt < 30_000)) {
      return previous.promise || Promise.resolve();
    }
    const request = { key, workspace: this.currentWorkspace, loadedAt: 0, promise: null };
    // People and visibility data hydrate independently. A warm member cache
    // alone cannot resolve a person's channel grant, particularly group grants.
    // Reuse the existing fenced readers and directory freshness policy.
    request.promise = Promise.allSettled([
      this.refreshTowerPgWorkspaceMembers({ limit: 200 }),
      this.refreshGroups?.() ?? Promise.resolve(),
      this.refreshChannelGrants?.() ?? Promise.resolve(),
    ])
      .then(results => {
        request.loadedAt = Date.now();
        for (const result of results) {
          if (result.status === 'rejected') flightDeckLog('warn', 'chat', 'mention directory refresh failed', {
            error: result.reason?.message || String(result.reason),
          });
        }
      })
      .finally(() => { request.promise = null; });
    mentionRosterRequests.set(this, request);
    return request.promise;
  },

  async refreshTowerPgWorkspaceMembers(options = {}) {
    const { workspaceId, workspaceOwnerNpub, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
    if (!workspaceId || !baseUrl) return [];
    const workspaceKey = this.currentWorkspaceKey;
    const generation = this._workspaceSelectionGeneration;
    const isCurrent = () => {
      const current = resolveTowerPgWorkspaceContext(this);
      return this.currentWorkspaceKey === workspaceKey && this._workspaceSelectionGeneration === generation
        && current.workspaceOwnerNpub === workspaceOwnerNpub && current.workspaceId === workspaceId
        && current.baseUrl === baseUrl && current.appNpub === appNpub;
    };
    const currentActor = mapTowerPgActor(this.currentWorkspace?.pgMe?.actor || {});
    const selfMember = currentActor?.npub
      ? [{
        ...currentActor,
        workspace_owner_npub: workspaceOwnerNpub,
        role: String(this.currentWorkspace?.pgMe?.membership?.role || '').trim() || 'member',
        joined_at: this.currentWorkspace?.pgMe?.membership?.joined_at || this.currentWorkspace?.pgMe?.membership?.created_at || null,
      }]
      : [];
    let result = { members: [] };
    try {
      result = await getTowerPgWorkspaceMembers(workspaceId, {
        baseUrl,
        appNpub,
        limit: options.limit || 200,
        reason: options.reason,
      });
      if (result?.directory_cache_hit) {
        if (!isCurrent()) return [];
        return hasWorkspaceDb() ? getWorkspaceMembers(workspaceId) : [];
      }
      if (!Array.isArray(result?.members) || result.next_cursor || result.has_more === true) {
        throw new Error('Workspace member directory is incomplete');
      }
    } catch (error) {
      if (selfMember.length === 0) throw error;
      // A failed read is not an authoritative empty directory. In particular,
      // the self fallback must never replace an already downloaded roster.
      if (!isCurrent()) return [];
      const cached = hasWorkspaceDb() ? await getWorkspaceMembers(workspaceId) : [];
      if (!isCurrent()) return [];
      return cached.length > 0 ? cached : selfMember;
    }
    const byNpub = new Map();
    for (const member of selfMember) byNpub.set(member.npub, member);
    for (const entry of result.members || []) {
      const actor = mapTowerPgActor(entry.actor || entry);
      if (!actor?.npub) continue;
      byNpub.set(actor.npub, {
        ...actor,
        workspace_owner_npub: workspaceOwnerNpub,
        role: String(entry.membership?.role || '').trim() || 'member',
        joined_at: entry.membership?.joined_at || entry.membership?.created_at || null,
      });
    }
    let members = [...byNpub.values()];
    if (!isCurrent()) return [];
    // Encrypted workspace: names are sealed per workspace and opened here, before the local directory is written.
    members = await this.overlaySyncEncryptionDisplayNames?.(members, { workspaceId, baseUrl, appNpub }) || members;
    if (!isCurrent()) return [];
    if (hasWorkspaceDb()) {
      const existingMembers = await getWorkspaceMembers(workspaceId);
      if (!isCurrent()) return [];
      const existingByActor = new Map(existingMembers.flatMap((member) => [
        [String(member?.actor_id || member?.id || '').trim(), member],
        [String(member?.npub || '').trim(), member],
      ]).filter(([key]) => key));
      members = members.map((member) => {
        const existing = existingByActor.get(member.actor_id) || existingByActor.get(member.npub) || {};
        return {
          ...existing,
          ...member,
          kind: member.kind || existing.kind || 'human',
          display_name: member.display_name || existing.display_name || null,
          picture: member.picture || existing.picture || existing.avatar_url || existing.image || null,
        };
      });
      await replaceWorkspaceMembers(workspaceId, members);
    }
    if (!isCurrent()) return [];
    if (members.length > 0) {
      for (const member of members) {
        const npub = String(member?.npub || '').trim();
        if (!npub) continue;
        const currentProfile = this.chatProfiles?.[npub] || {};
        const cached = this.getCachedPerson?.(npub) || null;
        const towerName = String(member?.display_name || '').trim() || null;
        const towerPicture = String(member?.picture || member?.image || member?.avatar_url || '').trim() || null;
        this.chatProfiles = {
          ...(this.chatProfiles || {}),
          [npub]: {
            ...currentProfile,
            name: towerName || currentProfile.name || cached?.label || null,
            picture: towerPicture || currentProfile.picture || cached?.avatar_url || null,
          },
        };
        await upsertAddressBookPerson({
          npub,
          label: towerName,
          avatar_url: towerPicture,
          source: 'tower-pg-member',
          last_used_at: new Date().toISOString(),
        });
        if (!towerPicture && !currentProfile.picture && !cached?.avatar_url) {
          this.resolveChatProfile?.(npub, { requirePicture: true });
        }
      }
      this.addressBookPeople = await getAddressBookPeople();
      await this.rememberPeople(members.map((member) => member.npub), 'pg-workspace-member');
    }
    return members;
  },

  canEditPgWorkspaceMemberProfile(member) {
    const actorId = String(member?.actor_id || member?.id || '').trim();
    return Boolean(actorId && (this.canAdminWorkspace || actorId === this.currentPgActorId));
  },

  startPgWorkspaceMemberProfileEdit(member) {
    if (!this.canEditPgWorkspaceMemberProfile(member)) return;
    this.pgWorkspaceMemberProfileEditingActorId = String(member.actor_id || member.id || '').trim();
    this.pgWorkspaceMemberProfileDraft = String(member.display_name || '').trim();
    this.pgWorkspaceMemberProfileError = '';
  },

  cancelPgWorkspaceMemberProfileEdit() {
    this.pgWorkspaceMemberProfileEditingActorId = '';
    this.pgWorkspaceMemberProfileDraft = '';
    this.pgWorkspaceMemberProfileError = '';
  },

  async savePgWorkspaceMemberProfile(member) {
    const actorId = String(member?.actor_id || member?.id || '').trim();
    const displayName = String(this.pgWorkspaceMemberProfileDraft || '').trim();
    if (!actorId || !this.canEditPgWorkspaceMemberProfile(member)) return;
    if (!displayName) {
      this.pgWorkspaceMemberProfileError = 'Enter a display name.';
      return;
    }
    this.pgWorkspaceMemberProfileSaving = true;
    this.pgWorkspaceMemberProfileError = '';
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      if (this.syncEncEnabled) {
        // Encrypted workspace: the name is sealed per workspace and the global actor name is never written.
        await this.saveSyncEncryptionProfile(member, displayName);
        this.pgWorkspaceMembers = (this.pgWorkspaceMembers || []).map((candidate) =>
          String(candidate?.actor_id || candidate?.id || '') === actorId ? { ...candidate, display_name: displayName } : candidate);
        this.pgWorkspaceMemberProfileEditingActorId = '';
        this.pgWorkspaceMemberProfileDraft = '';
        return;
      }
      const result = await updateTowerPgWorkspaceMemberProfile(this,
        workspaceId,
        actorId,
        { display_name: displayName },
        { baseUrl, appNpub },
      );
      const actor = mapTowerPgActor(result?.actor || result?.member?.actor || {});
      if (!actor?.npub) throw new Error('Tower did not return the updated workspace actor');
      const membership = result?.membership || result?.member?.membership || {};
      const updatedMember = {
        ...member,
        ...actor,
        role: String(membership.role || member.role || 'member'),
        joined_at: membership.joined_at || member.joined_at || null,
      };
      this.pgWorkspaceMembers = (this.pgWorkspaceMembers || []).map((candidate) =>
        String(candidate?.actor_id || candidate?.id || '') === actorId ? updatedMember : candidate
      );
      this.chatProfiles = {
        ...(this.chatProfiles || {}),
        [actor.npub]: { ...(this.chatProfiles?.[actor.npub] || {}), name: actor.display_name },
      };
      await upsertAddressBookPerson({
        npub: actor.npub,
        label: actor.display_name,
        source: 'tower-pg-member-profile',
        last_used_at: new Date().toISOString(),
      });
      this.addressBookPeople = await getAddressBookPeople();
      await this.refreshTowerPgWorkspaceMembers({ reason: 'mutation', force: true, limit: 200 });
      this.pgWorkspaceMemberProfileEditingActorId = '';
      this.pgWorkspaceMemberProfileDraft = '';
    } catch (error) {
      this.pgWorkspaceMemberProfileError = error?.message || 'Failed to update workspace member name.';
    } finally {
      this.pgWorkspaceMemberProfileSaving = false;
    }
  },

  get pgChannelGrantCapacityOptions() {
    return [
      { value: 'viewer', label: 'View' },
      { value: 'contributor', label: 'Contribute' },
      { value: 'manager', label: 'Manage' },
      { value: 'agent', label: 'Agent' },
    ];
  },

  get pgChannelGrantActorOptions() {
    const byActorId = new Map();
    for (const member of (this.pgWorkspaceMembers || [])) {
      if (!member?.actor_id || !member?.npub) continue;
      byActorId.set(member.actor_id, member);
    }
    const currentActor = this.currentWorkspace?.pgMe?.actor || {};
    const currentActorId = String(currentActor.actor_id || currentActor.id || '').trim();
    const currentActorNpub = String(currentActor.npub || this.session?.npub || '').trim();
    if (currentActorId && currentActorNpub && !byActorId.has(currentActorId)) {
      byActorId.set(currentActorId, {
        actor_id: currentActorId,
        npub: currentActorNpub,
        display_name: currentActor.display_name || currentActor.name || null,
      });
    }
    return [...byActorId.values()]
      .filter((member) => member?.actor_id && member?.npub)
      .map((member) => ({
        actorId: member.actor_id,
        npub: member.npub,
        label: this.getPgWorkspaceMemberLabel(member),
      }));
  },

  get pgChannelGrantGroupOptions() {
    const sourceGroups = Array.isArray(this.currentWorkspaceGroups) && this.currentWorkspaceGroups.length > 0
      ? this.currentWorkspaceGroups
      : this.groups;
    return (sourceGroups || [])
      .filter((group) => group?.group_id)
      .map((group) => ({
        groupId: group.group_id,
        label: group.name || 'Untitled group',
        subtitle: group.group_kind === 'workspace_admin'
          ? 'Workspace admin group'
          : `${(group.effective_member_npubs || group.member_npubs || []).length} effective members`,
      }));
  },

  get channelGrantRows() {
    return this.getSelectedChannelGrantRows();
  },

  getSelectedChannelGrantRows(channelId = this.selectedChannelId) {
    const selectedId = String(channelId || '').trim();
    const selectedChannel = (this.channels || []).find((channel) => channel?.record_id === selectedId) || null;
    const loadedChannelId = String(this.channelGrantsChannelId || '').trim();
    const hasLoadedRowsForChannel = selectedId && (!loadedChannelId || loadedChannelId === selectedId);
    const directGrants = hasLoadedRowsForChannel
      ? (this.channelGrants || [])
      : embeddedChannelGrants(selectedChannel);
    const scope = this.getScopeForChannelAccessDefaults?.(selectedChannel?.scope_id || selectedChannel?.scope_l1_id || '') || null;
    const inheritedGrants = scope ? scopeChannelAccessRows(scope) : [];
    return overlayInheritedScopeGrants({ directGrants, inheritedGrants });
  },

  getSelectedDirectChannelGrantRows(channelId = this.selectedChannelId) {
    const selectedId = String(channelId || '').trim();
    const selectedChannel = (this.channels || []).find((channel) => channel?.record_id === selectedId) || null;
    const loadedChannelId = String(this.channelGrantsChannelId || '').trim();
    const hasLoadedRowsForChannel = selectedId && (!loadedChannelId || loadedChannelId === selectedId);
    const source = hasLoadedRowsForChannel
      ? (this.channelGrants || [])
      : embeddedChannelGrants(selectedChannel);
    return aggregatePgChannelGrants(source);
  },

  get pgChannelBulkGrantChannelOptions() {
    return (this.channels || [])
      .filter((channel) => channel?.record_id && channel.record_state !== 'deleted' && !isDmChannel(channel))
      .map((channel) => {
        const scopeId = String(channel.scope_id || channel.scope_l1_id || '').trim();
        const scope = scopeId ? this.scopesMap?.get?.(scopeId) : null;
        return {
          id: channel.record_id,
          label: this.getChannelLabel?.(channel) || channel.title || channel.name || channel.record_id,
          scopeId,
          scopeLabel: scopeId ? (scope?.title || this.getScopeBreadcrumb?.(scopeId) || scopeId) : 'No scope',
        };
      })
      .sort((left, right) =>
        String(left.scopeLabel || '').localeCompare(String(right.scopeLabel || ''))
        || String(left.label || '').localeCompare(String(right.label || ''))
      );
  },

  get channelBulkGrantSelectedCount() {
    const selected = new Set(
      (Array.isArray(this.channelBulkGrantSelectedChannelIds) ? this.channelBulkGrantSelectedChannelIds : [])
        .map((channelId) => String(channelId || '').trim())
        .filter(Boolean)
    );
    return this.pgChannelBulkGrantChannelOptions.filter((channel) => selected.has(channel.id)).length;
  },

  get channelBulkGrantAllSelected() {
    const options = this.pgChannelBulkGrantChannelOptions;
    return options.length > 0 && this.channelBulkGrantSelectedCount === options.length;
  },

  get channelBulkGrantSelectedPrincipalKey() {
    const principalType = String(this.channelBulkGrantPrincipalType || '').trim();
    const principalId = this.resolveChannelBulkGrantPrincipalId();
    if (!['actor', 'group'].includes(principalType) || !principalId) return '';
    return `${principalType}:${principalId}`;
  },

  get canApplyChannelBulkGrant() {
    return Boolean(
      this.canManageSelectedPgChannelGrants
      && !this.channelBulkGrantBusy
      && this.channelBulkGrantSelectedCount > 0
      && this.channelBulkGrantSelectedPrincipalKey
    );
  },

  get pgChannelBulkGrantScopeGroups() {
    const query = String(this.channelBulkGrantChannelQuery || '').trim().toLowerCase();
    const selected = new Set(
      (Array.isArray(this.channelBulkGrantSelectedChannelIds) ? this.channelBulkGrantSelectedChannelIds : [])
        .map((channelId) => String(channelId || '').trim())
    );
    const groups = new Map();
    for (const channel of this.pgChannelBulkGrantChannelOptions) {
      const key = channel.scopeId || '__none__';
      const group = groups.get(key) || { key, label: channel.scopeLabel, channels: [], total: 0, selectedCount: 0 };
      group.total += 1;
      if (selected.has(channel.id)) group.selectedCount += 1;
      const matches = !query
        || String(channel.label || '').toLowerCase().includes(query)
        || String(channel.scopeLabel || '').toLowerCase().includes(query);
      if (matches) group.channels.push({ ...channel, selected: selected.has(channel.id) });
      groups.set(key, group);
    }
    return [...groups.values()]
      .filter((group) => group.channels.length > 0)
      .map((group) => ({
        ...group,
        visibleSelectedCount: group.channels.filter((channel) => channel.selected).length,
      }));
  },

  get channelBulkGrantSelectedChannels() {
    const selected = new Set(
      (Array.isArray(this.channelBulkGrantSelectedChannelIds) ? this.channelBulkGrantSelectedChannelIds : [])
        .map((channelId) => String(channelId || '').trim())
    );
    return this.pgChannelBulkGrantChannelOptions.filter((channel) => selected.has(channel.id));
  },

  get channelBulkGrantPrincipalLabel() {
    const principalId = this.resolveChannelBulkGrantPrincipalId();
    if (!principalId) return '';
    if (this.channelBulkGrantPrincipalType === 'group') {
      return this.pgChannelGrantGroupOptions.find((group) => group.groupId === principalId)?.label || principalId;
    }
    return this.pgChannelGrantActorOptions.find((member) => member.actorId === principalId)?.label || principalId;
  },

  get channelBulkGrantSummary() {
    const who = this.channelBulkGrantPrincipalLabel;
    const count = this.channelBulkGrantSelectedCount;
    if (!who && count === 0) return 'Choose who gets access and which channels.';
    if (!who) return 'Choose a group or person.';
    if (count === 0) return 'Choose at least one channel.';
    const level = this.getPgChannelGrantCapacityLabel(this.channelBulkGrantCapacity);
    return `${who} will get ${level} access in ${count} channel${count === 1 ? '' : 's'}.`;
  },

  get channelBulkGrantPreviewCounts() {
    const rows = Array.isArray(this.channelBulkGrantPreview?.rows) ? this.channelBulkGrantPreview.rows : [];
    const count = (action) => rows.filter((row) => row.action === action).length;
    return {
      total: rows.length,
      create: count('create'),
      update: count('update'),
      unchanged: count('unchanged'),
      custom: count('custom'),
      unknown: count('unknown'),
      reduces: rows.filter((row) => row.action === 'update' && row.reduces).length,
      writes: count('create') + count('update') + count('unknown'),
    };
  },

  get channelBulkGrantResultCounts() {
    const rows = Array.isArray(this.channelBulkGrantResults?.rows) ? this.channelBulkGrantResults.rows : [];
    const count = (outcome) => rows.filter((row) => row.outcome === outcome).length;
    return {
      total: rows.length,
      created: count('created'),
      updated: count('updated'),
      unchanged: count('unchanged'),
      custom: count('custom'),
      failed: count('failed'),
    };
  },

  get filteredPgWorkspaceMembers() {
    const query = String(this.pgWorkspaceMemberQuery || '').trim().toLowerCase();
    return (this.pgWorkspaceMembers || [])
      .filter((member) => member?.npub)
      .map((member) => ({ member, label: this.getPgWorkspaceMemberLabel(member) }))
      .filter(({ member, label }) => !query
        || String(label || '').toLowerCase().includes(query)
        || String(member.npub || '').toLowerCase().includes(query)
        || String(member.role || '').toLowerCase().includes(query)
        || String(member.kind || '').toLowerCase().includes(query))
      .sort((left, right) => String(left.label).localeCompare(String(right.label)))
      .map(({ member }) => member);
  },

  getPgWorkspaceMemberGroupNames(npub) {
    const target = String(npub || '').trim();
    if (!target) return [];
    return (this.currentWorkspaceGroups || [])
      .filter((group) => (group.member_npubs || []).includes(target))
      .map((group) => group.name || 'Untitled group');
  },

  setSharingSection(section) {
    const next = ['members', 'groups', 'access'].includes(section) ? section : 'members';
    this.sharingSection = this.isTowerPgMode === false ? 'groups' : next;
  },

  focusSharingSectionTab(event, direction) {
    const sections = ['members', 'groups', 'access'];
    const index = sections.indexOf(this.sharingSection);
    const nextIndex = direction === 'first'
      ? 0
      : direction === 'last'
        ? sections.length - 1
        : (index + direction + sections.length) % sections.length;
    this.setSharingSection(sections[nextIndex]);
    const tablist = event?.currentTarget?.closest?.('[role="tablist"]');
    tablist?.querySelector?.(`[data-section="${sections[nextIndex]}"]`)?.focus?.();
  },

  get newChannelAccessPrincipalOptions() {
    const groups = this.pgChannelGrantGroupOptions.map((group) => ({
      value: `group:${group.groupId}`,
      type: 'group',
      id: group.groupId,
      label: group.label,
      subtitle: group.subtitle,
    }));
    const people = this.pgChannelGrantActorOptions.map((actor) => ({
      value: `actor:${actor.actorId}`,
      type: 'actor',
      id: actor.actorId,
      label: actor.label,
      subtitle: actor.npub,
    }));
    return [
      { disabled: true, label: 'Groups' },
      ...groups,
      { disabled: true, label: 'People' },
      ...people,
    ];
  },

  get newChannelAccessAddOptions() {
    const selectedPrincipals = new Set(
      (Array.isArray(this.newChannelAccessRows) ? this.newChannelAccessRows : [])
        .map((row) => this.getNewChannelAccessPrincipalValue(row))
        .filter(Boolean)
    );
    return this.newChannelAccessPrincipalOptions.filter((option) =>
      !option.disabled && !selectedPrincipals.has(option.value)
    );
  },

  get newChannelCanAddAccessRow() {
    return this.newChannelAccessAddOptions.length > 0;
  },

  get newChannelAccessDisabledReason() {
    if (!isTowerPgBackendMode()) return '';
    if (this.newChannelCanAddAccessRow) return '';
    if (this.newChannelAccessLoading) return 'Loading users and groups...';
    if (this.newChannelAccessError) return this.newChannelAccessError;
    return 'All available users and groups already have a permission row.';
  },

  get canCreateNamedChannel() {
    if (!this.newChannelName?.trim()) return false;
    if (!isTowerPgBackendMode()) return Boolean(this.newChannelGroupId);
    return buildChannelAccessGrantPayloads(this.newChannelAccessRows).length > 0;
  },

  getNewChannelAccessRowKey(row, index) {
    return row?.id || `${row?.principal_type || 'row'}:${row?.principal_id || index}:${index}`;
  },

  getNewChannelAccessPrincipalValue(row) {
    return `${row?.principal_type || ''}:${row?.principal_id || ''}`;
  },

  setNewChannelAccessPrincipal(index, value) {
    const [principalType, ...idParts] = String(value || '').split(':');
    const principalId = idParts.join(':');
    if (!['actor', 'group'].includes(principalType) || !principalId) return;
    const rows = Array.isArray(this.newChannelAccessRows) ? [...this.newChannelAccessRows] : [];
    if (!rows[index] || rows[index].capacity === 'custom') return;
    rows[index] = {
      ...rows[index],
      principal_type: principalType,
      principal_id: principalId,
    };
    this.newChannelAccessRows = rows;
  },

  setNewChannelAccessCapacity(index, capacity) {
    const nextCapacity = ['viewer', 'contributor', 'manager', 'agent'].includes(capacity) ? capacity : 'viewer';
    const rows = Array.isArray(this.newChannelAccessRows) ? [...this.newChannelAccessRows] : [];
    if (!rows[index] || rows[index].capacity === 'custom') return;
    const creator = rows[index].principal_type === 'actor'
      && rows[index].principal_id === pgMeActorId(this.currentWorkspace || {});
    rows[index] = { ...rows[index], capacity: creator ? 'manager' : nextCapacity };
    this.newChannelAccessRows = rows;
  },

  addNewChannelAccessRow(value = '') {
    const requestedValue = String(value || this.newChannelAccessPrincipalDraft || '').trim();
    const principal = requestedValue
      ? this.newChannelAccessAddOptions.find((option) => option.value === requestedValue)
      : this.newChannelAccessAddOptions[0];
    this.newChannelAccessPrincipalDraft = '';
    if (!principal) return;
    this.newChannelAccessRows = [
      ...(Array.isArray(this.newChannelAccessRows) ? this.newChannelAccessRows : []),
      {
        id: crypto.randomUUID(),
        principal_type: principal.type,
        principal_id: principal.id,
        capacity: 'viewer',
      },
    ];
  },

  removeNewChannelAccessRow(index) {
    this.newChannelAccessRows = (Array.isArray(this.newChannelAccessRows) ? this.newChannelAccessRows : [])
      .filter((_, rowIndex) => rowIndex !== index);
  },

  getNewChannelAccessPrincipalLabel(row) {
    const principalType = String(row?.principal_type || '').trim();
    const principalId = String(row?.principal_id || '').trim();
    if (principalType === 'group') return this.getPgGroupLabel(principalId);
    const member = (this.pgWorkspaceMembers || []).find((entry) => entry.actor_id === principalId || entry.id === principalId);
    return member?.npub ? this.getSenderName(member.npub) : principalId;
  },

  resetNewChannelAccessRows() {
    if (!isTowerPgBackendMode()) {
      this.newChannelAccessPrincipalDraft = '';
      this.newChannelAccessRows = [];
      return;
    }
    const scopeRows = cloneScopeChannelAccessRowsForDraft(this.getNewChannelScopeAccessDefaultsScope?.() || {});
    if (scopeRows.length > 0) {
      this.newChannelAccessPrincipalDraft = '';
      this.newChannelAccessRows = scopeRows;
      return;
    }
    const rows = [];
    const workspaceGroup = this.pgChannelGrantGroupOptions.find((group) =>
      String(group.label || '').trim().toLowerCase() === 'workspace'
      || String(group.groupId || '').trim().toLowerCase() === 'workspace'
    );
    if (workspaceGroup?.groupId) {
      rows.push({
        id: crypto.randomUUID(),
        principal_type: 'group',
        principal_id: workspaceGroup.groupId,
        capacity: 'viewer',
      });
    }
    const actorId = pgMeActorId(this.currentWorkspace || {});
    if (actorId) {
      rows.push({
        id: crypto.randomUUID(),
        principal_type: 'actor',
        principal_id: actorId,
        capacity: 'manager',
      });
    }
    this.newChannelAccessPrincipalDraft = '';
    this.newChannelAccessRows = rows;
  },

  get canManageSelectedPgChannelGrants() {
    if (!isTowerPgBackendMode()) return Boolean(this.canAdminWorkspace);
    const workspace = this.currentWorkspace || {};
    return canManagePgChannelGrantsFromRows({
      grants: (this.channelGrantRows || []).filter(row => !row.inherited),
      actorId: pgMeActorId(workspace),
      viewerNpub: pgMeActorNpub(workspace) || this.session?.npub || '',
      groups: Array.isArray(this.currentWorkspaceGroups) && this.currentWorkspaceGroups.length > 0
        ? this.currentWorkspaceGroups
        : this.groups,
      canAdminWorkspace: Boolean(this.canAdminWorkspace),
    });
  },

  getScopeForChannelAccessDefaults(scopeId = '') {
    const cleanScopeId = String(scopeId || '').trim();
    if (!cleanScopeId) return null;
    return this.scopesMap?.get?.(cleanScopeId)
      || (this.scopes || []).find((scope) => scope?.record_id === cleanScopeId)
      || null;
  },

  getNewChannelScopeAccessDefaultsScope() {
    const scopeId = String(this.newChannelScopeId || '').trim()
      || this.currentConcretePgScopeId
      || String(this.selectedBoardScope?.record_id || '').trim()
      || String(this.selectedChannel?.scope_id || '').trim();
    return this.getScopeForChannelAccessDefaults(scopeId);
  },

  get selectedChannelScopeOrderedChannels() {
    const selected = this.selectedChannel || (this.channels || []).find((channel) => channel?.record_id === this.selectedChannelId);
    const scopeId = String(selected?.scope_id || '').trim();
    if (!scopeId) return [];
    return sortChannelsByScopePosition((this.channels || []).filter((channel) => String(channel?.scope_id || '').trim() === scopeId));
  },

  canManageChannel(channel) {
    return !isDmChannel(channel) && this.canDeleteChannel(channel);
  },

  canDeleteChannel(channel) {
    if (!channel?.record_id || channel.record_state === 'deleted'
      || channel.virtual || channel.system_key || channel.metadata?.system_key || (channel.pg_kind || channel.channel_type) === 'system') return false;
    if (!isTowerPgBackendMode()) return Boolean(this.canAdminWorkspace);
    if (this.canAdminWorkspace) return true;
    return canManagePgChannelFromRows({
      grants: String(this.channelGrantsChannelId || '') === channel.record_id
        ? this.getSelectedChannelGrantRows(channel.record_id).filter(row => !row.inherited) : embeddedChannelGrants(channel),
      actorId: pgMeActorId(this.currentWorkspace || {}),
      viewerNpub: pgMeActorNpub(this.currentWorkspace || {}) || this.session?.npub || '',
      groups: Array.isArray(this.currentWorkspaceGroups) && this.currentWorkspaceGroups.length > 0
        ? this.currentWorkspaceGroups
        : (this.groups || []),
    });
  },

  get canDeleteSettingsChannel() {
    const channelId = this.channelSettingsChannelId || this.selectedChannelId;
    return this.canDeleteChannel((this.channels || []).find((channel) => channel.record_id === channelId));
  },

  get canManageSettingsChannel() {
    const channelId = this.channelSettingsChannelId || this.selectedChannelId;
    return this.canManageChannel((this.channels || []).find((channel) => channel.record_id === channelId));
  },

  async renameSettingsChannel() {
    if (!isTowerPgBackendMode() || this.channelRenameSaving || this.channelDeleteSubmitting) return;
    this.channelSettingsNotice = '';
    this.channelSettingsError = '';
    const channel = (this.channels || []).find((item) => item.record_id === this.channelSettingsChannelId);
    const name = String(this.channelSettingsName || '').trim();
    if (!this.canManageChannel(channel)) {
      this.channelSettingsError = 'You need Manage access to rename this channel.';
      return;
    }
    if (!name) {
      this.channelSettingsError = 'Channel name is required.';
      return;
    }
    this.channelRenameSaving = true;
    try {
      const { workspaceId, baseUrl, appNpub, workspaceOwnerNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      if ((this.channelSettingsWorkspaceId && this.channelSettingsWorkspaceId !== workspaceId)
        || (channel.pg_workspace_id && channel.pg_workspace_id !== workspaceId)) {
        throw new Error('The workspace changed. Close settings and select the channel again.');
      }
      const result = await updateTowerPgChannel(this, workspaceId, channel.record_id, { name }, { baseUrl, appNpub });
      if (!result?.channel?.id) {
        throw new Error(result?.stale
          ? 'A newer channel edit superseded this rename. Refresh and try again.'
          : 'Tower did not return the renamed channel. Refresh and try again.');
      }
      const updated = { ...channel, ...mapPgChannelToLocal(result.channel, { workspaceOwnerNpub }) };
      // PATCH responses need not repeat the grants from the readable channel projection.
      if (!Array.isArray(result.channel.channel_grants) && !Array.isArray(result.channel.grants)) updated.channel_grants = channel.channel_grants || [];
      await upsertChannel(updated);
      this.channels = this.channels.map((item) => item.record_id === updated.record_id ? updated : item);
      this.channelSettingsName = updated.title;
      this.channelSettingsNotice = 'Channel renamed.';
    } catch (error) {
      this.channelSettingsError = error?.message || 'Failed to rename channel.';
    } finally {
      this.channelRenameSaving = false;
    }
  },

  get canReorderSelectedChannel() {
    if (!isTowerPgBackendMode()) return Boolean(this.canAdminWorkspace);
    const workspace = this.currentWorkspace || {};
    if (this.canAdminWorkspace) return true;
    return canManagePgChannelFromRows({
      grants: (this.channelGrantRows || []).filter(row => !row.inherited),
      actorId: pgMeActorId(workspace),
      viewerNpub: pgMeActorNpub(workspace) || this.session?.npub || '',
      groups: Array.isArray(this.currentWorkspaceGroups) && this.currentWorkspaceGroups.length > 0
        ? this.currentWorkspaceGroups
        : this.groups,
    });
  },

  canReorderChannel(channel) {
    return this.canManageChannel(channel);
  },

  channelOrderBusy: false,
  channelOrderNotice: '',
  channelOrderError: '',

  async moveScopeChannel(channelId, position) {
    if (this.channelOrderBusy) return;
    this.channelOrderBusy = true;
    this.channelOrderError = '';
    this.channelOrderNotice = '';
    try {
      await this.moveChannelToPosition(channelId, position);
      this.channelOrderNotice = 'Channel order saved.';
    } catch (error) {
      this.channelOrderError = `${error?.message || 'Could not save channel order.'} Previous order restored. Try again using Move Up or Move Down.`;
    } finally {
      this.channelOrderBusy = false;
    }
  },

  async dropScopeChannel(channelId, event) {
    event?.preventDefault?.();
    event?.stopPropagation?.();
    const sourceId = this.channelDragSourceId;
    this.endChannelTabDrag();
    const source = (this.channels || []).find(channel => channel.record_id === sourceId);
    const target = (this.channels || []).find(channel => channel.record_id === channelId);
    if (!source || !target || source.scope_id !== target.scope_id || sourceId === channelId) return;
    const siblings = this.scopeSetupChannels(source.scope_id);
    await this.moveScopeChannel(sourceId, siblings.findIndex(channel => channel.record_id === channelId) + 1);
  },

  get canAttemptSelectedPgChannelGrantRead() {
    if (!isTowerPgBackendMode()) return false;
    if (this.canAdminWorkspace) return true;
    const permissions = pgMePermissionNames(this.currentWorkspace || {});
    return permissions.includes('channel.grants.read') || permissions.includes('channel.grants.manage');
  },

  resetChannelGrantDraft() {
    this.channelGrantPrincipalType = 'actor';
    this.channelGrantActorId = this.pgChannelGrantActorOptions[0]?.actorId || '';
    this.channelGrantGroupId = this.pgChannelGrantGroupOptions[0]?.groupId || '';
    this.channelGrantCapacity = 'viewer';
    this.channelGrantsError = null;
    this.channelGrantsNotice = '';
  },

  // Bulk access starts empty: the admin explicitly picks who, the level and each
  // channel, then confirms a preview. Nothing is preselected on their behalf.
  resetChannelBulkGrantDraft() {
    if (this.channelBulkGrantBusy) return;
    this.channelBulkGrantPrincipalType = 'group';
    this.channelBulkGrantGroupId = '';
    this.channelBulkGrantActorId = '';
    this.channelBulkGrantCapacity = 'viewer';
    this.channelBulkGrantProgress = '';
    this.channelBulkGrantChannelQuery = '';
    this.channelBulkGrantSelectedChannelIds = [];
    this.channelBulkGrantPreviewRequest = Number(this.channelBulkGrantPreviewRequest || 0) + 1;
    this.channelBulkGrantPreview = null;
    this.channelBulkGrantResults = null;
  },

  openChannelSettings(channelId = null) {
    if (this.channelRenameSaving || this.channelDeleteSubmitting || this.channelMoveBusy) return;
    const normalizedChannelId = String(channelId || '').trim();
    if (normalizedChannelId) this.selectedChannelId = normalizedChannelId;
    const selectedChannel = this.selectedChannel || this.channels?.find((channel) => channel?.record_id === this.selectedChannelId);
    if (!selectedChannel) return;
    this.closeScopePicker();
    this.closeChannelScopePicker();
    this.channelDeleteConfirmArmed = false;
    const agentChat = readAgentChatConfig(selectedChannel.metadata);
    this.channelSettingsAgentChatEnabled = agentChat.enabled;
    this.channelSettingsBasePrompt = agentChat.context_prompt;
    this.channelSettingsName = selectedChannel.title || '';
    this.channelSettingsNotice = '';
    this.channelSettingsError = '';
    this.channelSettingsChannelId = String(selectedChannel.record_id || '').trim();
    this.channelSettingsWorkspaceId = String(resolveTowerPgWorkspaceContext(this).workspaceId || '').trim();
    const orderedScopeChannels = sortChannelsByScopePosition((this.channels || []).filter((candidate) =>
      String(candidate?.scope_id || '').trim() === String(selectedChannel.scope_id || '').trim()
    ));
    channelMoveMixin.resetChannelMove.call(this);
    this.channelSettingsPosition = String(Math.max(1, orderedScopeChannels.findIndex((candidate) => candidate.record_id === selectedChannel.record_id) + 1));
    this.channelPositionSaving = false;
    this.channelDeleteSubmitting = false;
    this.showChannelSettingsModal = true;
    void this.refreshChannelNotificationPreferences?.();
    if (isTowerPgBackendMode()) {
      this.preparePgChannelAccessPanel();
    }
  },

  closeChannelSettings() {
    if (this.channelRenameSaving || this.channelDeleteSubmitting || this.channelMoveBusy) return;
    channelMoveMixin.resetChannelMove.call(this);
    this.cancelChannelGrantRecovery();
    this.closeChannelScopePicker();
    this.channelDeleteConfirmArmed = false;
    this.channelSettingsNotice = '';
    this.channelSettingsError = '';
    this.channelSettingsChannelId = '';
    this.channelSettingsWorkspaceId = '';
    this.channelSettingsPosition = '';
    this.channelPositionSaving = false;
    this.channelDeleteSubmitting = false;
    this.showChannelSettingsModal = false;
  },

  async moveChannelToPosition(channelId, requestedPosition) {
    if (!isTowerPgBackendMode()) return null;
    const targetId = String(channelId || '').trim();
    const position = Number(requestedPosition);
    const target = (this.channels || []).find((channel) => channel?.record_id === targetId);
    if (!target) throw new Error('Channel is no longer available.');
    const siblings = sortChannelsByScopePosition((this.channels || []).filter((channel) =>
      String(channel?.scope_id || '').trim() === String(target.scope_id || '').trim()
    ));
    if (!Number.isInteger(position) || position < 1 || position > siblings.length) {
      throw new Error(`Position must be between 1 and ${siblings.length}.`);
    }
    if (!this.canReorderChannel(target)) {
      throw new Error('You need Manage access on this channel to change its position.');
    }
    const optimistic = moveChannelToScopePosition(this.channels || [], targetId, position);
    if (!optimistic.changed) return { changed: false, position: optimistic.position };

    const previousChannels = [...(this.channels || [])];
    this.channels = optimistic.channels;
    const optimisticSiblings = optimistic.channels.filter((channel) =>
      String(channel?.scope_id || '').trim() === String(target.scope_id || '').trim()
    );
    try {
      await Promise.all(optimisticSiblings.map((channel) => upsertChannel(channel)));
      const { workspaceId, baseUrl, appNpub, workspaceOwnerNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      const result = await reorderTowerPgChannel(this, workspaceId, targetId, position, { baseUrl, appNpub });
      if (!result?.channel?.id) throw new Error('Tower did not confirm the channel order.');
      const authoritativeTarget = { ...target, ...mapPgChannelToLocal(result.channel, { workspaceOwnerNpub }) };
      if (!Array.isArray(result.channel.channel_grants) && !Array.isArray(result.channel.grants)) {
        authoritativeTarget.channel_grants = target.channel_grants || [];
      }
      await upsertChannel(authoritativeTarget);
      this.channels = sortChannelsByScopePosition((this.channels || []).map((channel) =>
        channel?.record_id === targetId ? { ...channel, ...authoritativeTarget } : channel
      ));
      return result;
    } catch (error) {
      this.channels = previousChannels;
      await Promise.all(previousChannels
        .filter((channel) => String(channel?.scope_id || '').trim() === String(target.scope_id || '').trim())
        .map((channel) => upsertChannel(channel)))
        .catch((rollbackError) => flightDeckLog('warn', 'settings', 'PG channel order rollback cache write failed', {
          error: rollbackError?.message || String(rollbackError),
        }));
      throw error;
    }
  },

  async moveSelectedChannelToPosition() {
    const channelId = String(this.channelSettingsChannelId || this.selectedChannelId || '').trim();
    if (!channelId || this.channelPositionSaving) return;
    this.channelSettingsError = '';
    this.channelSettingsNotice = '';
    this.channelPositionSaving = true;
    try {
      const result = await this.moveChannelToPosition(channelId, Number(this.channelSettingsPosition));
      const finalPosition = Number(result?.position || this.channelSettingsPosition);
      this.channelSettingsPosition = String(finalPosition);
      this.channelSettingsNotice = result?.changed === false
        ? `Channel is already at position ${finalPosition}.`
        : `Channel moved to position ${finalPosition}.`;
    } catch (error) {
      this.channelSettingsError = error?.message || 'Failed to move channel.';
      const currentIndex = this.selectedChannelScopeOrderedChannels.findIndex((channel) => channel.record_id === channelId);
      if (currentIndex >= 0) this.channelSettingsPosition = String(currentIndex + 1);
    } finally {
      this.channelPositionSaving = false;
    }
  },

  async markChannelSettingsThreadsRead() {
    const channelId = String(this.channelSettingsChannelId || '').trim();
    if (!channelId || this.channelThreadsMarkReadPending) return;
    this.channelThreadsMarkReadPending = true;
    this.channelSettingsNotice = '';
    this.channelSettingsError = '';
    try {
      const result = await this.markAllChannelThreadsRead(channelId);
      if (!result?.ok) {
        this.channelSettingsError = result?.error || 'Failed to mark channel threads as read.';
        return;
      }
      this.channelSettingsNotice = result.empty
        ? 'This channel has no active threads to mark as read.'
        : `Marked ${result.count} ${result.count === 1 ? 'thread' : 'threads'} as read.`;
      if (result.skipped) this.channelSettingsNotice += ` Skipped ${result.skipped} unavailable ${result.skipped === 1 ? 'thread' : 'threads'}.`;
    } catch (error) {
      this.channelSettingsError = error?.message || 'Failed to mark channel threads as read.';
    } finally {
      this.channelThreadsMarkReadPending = false;
    }
  },

  async saveChannelBasePrompt() {
    if (!isTowerPgBackendMode()) return;
    const channel = this.selectedChannel || this.channels?.find((candidate) => candidate?.record_id === this.selectedChannelId);
    if (!channel?.record_id) {
      this.channelSettingsError = 'Select a channel first.';
      return;
    }
    this.channelSettingsSaving = true;
    this.channelSettingsNotice = '';
    this.channelSettingsError = '';
    try {
      const { workspaceId, baseUrl, appNpub, workspaceOwnerNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      const metadata = writeAgentChatConfig(channel.metadata, {
        enabled: true,
        context_prompt: String(this.channelSettingsBasePrompt || '').trim(),
      });
      const result = await updateTowerPgChannel(this, workspaceId, channel.record_id, { metadata }, { baseUrl, appNpub });
      const updatedChannel = mapPgChannelToLocal(result.channel, { workspaceOwnerNpub });
      try {
        await upsertChannel(updatedChannel);
      } catch (cacheError) {
        flightDeckLog('warn', 'settings', 'PG channel cache write failed after metadata update', {
          error: cacheError?.message || String(cacheError),
        });
      }
      this.channels = (this.channels || []).map((candidate) =>
        candidate?.record_id === updatedChannel.record_id ? updatedChannel : candidate
      );
      const updatedAgentChat = readAgentChatConfig(updatedChannel.metadata);
      this.channelSettingsAgentChatEnabled = updatedAgentChat.enabled;
      this.channelSettingsBasePrompt = updatedAgentChat.context_prompt;
      this.channelSettingsNotice = 'Channel context settings saved.';
    } catch (error) {
      this.channelSettingsError = error?.message || 'Failed to save channel prompt.';
    } finally {
      this.channelSettingsSaving = false;
    }
  },

  async preparePgChannelAccessPanel() {
    this.cancelChannelGrantRecovery();
    const context = channelGrantReadContext(this);
    this.channelGrantsError = null;
    // Directory failures must not prevent the independent grants read.
    const results = await Promise.allSettled([
      this.refreshGroups({ force: true, minIntervalMs: 0 }),
      this.refreshTowerPgWorkspaceMembers?.({ force: true, limit: 200 }) ?? Promise.resolve([]),
      this.canAttemptSelectedPgChannelGrantRead ? this.refreshChannelGrants() : Promise.resolve([]),
    ]);
    if (context !== channelGrantReadContext(this) || !this.showChannelSettingsModal) return;
    const grantError = this.channelGrantsError;
    this.resetChannelGrantDraft();
    this.resetChannelBulkGrantDraft();
    this.channelGrantsError = grantError;
    if (!this.canAttemptSelectedPgChannelGrantRead) {
      this.channelGrantsChannelId = String(this.selectedChannelId || '').trim() || null;
      this.channelGrants = embeddedChannelGrants(this.selectedChannel || {});
    }
    const directoryFailure = results.slice(0, 2).find((result) => result.status === 'rejected');
    if (directoryFailure && !this.channelGrantsError) {
      this.channelSettingsError = `Channel access directory: ${directoryFailure.reason?.message || 'Failed to load users and groups'}`;
    }
  },

  cancelChannelGrantRecovery() {
    const recovery = channelGrantRecovery.get(this);
    if (recovery?.timer) clearTimeout(recovery.timer);
    channelGrantRecovery.delete(this);
  },

  scheduleChannelGrantRecovery(error, context) {
    if (!transientChannelGrantError(error) || !this.showChannelSettingsModal
      || !this.canAttemptSelectedPgChannelGrantRead || context !== channelGrantReadContext(this)) return;
    const previous = channelGrantRecovery.get(this);
    if (previous?.timer) clearTimeout(previous.timer);
    const delay = Math.min((previous?.delay || 1000) * 2, 30_000);
    const recovery = { delay, timer: null };
    recovery.timer = setTimeout(() => {
      recovery.timer = null;
      if (!this.showChannelSettingsModal || !this.canAttemptSelectedPgChannelGrantRead
        || context !== channelGrantReadContext(this)) {
        this.cancelChannelGrantRecovery();
        return;
      }
      this.refreshChannelGrants({ recovery: true });
    }, delay);
    channelGrantRecovery.set(this, recovery);
  },

  async cacheSelectedChannelGrants(channelId, grants = [], isCurrent = () => true) {
    const cleanChannelId = String(channelId || '').trim();
    if (!cleanChannelId) return;
    const channel = (this.channels || []).find((candidate) => candidate?.record_id === cleanChannelId);
    if (!channel) return;
    const nextChannel = {
      ...channel,
      channel_grants: Array.isArray(grants) ? grants : [],
    };
    try {
      await upsertChannel(nextChannel);
    } catch (cacheError) {
      flightDeckLog('warn', 'settings', 'PG channel grant cache write failed after refresh', {
        error: cacheError?.message || String(cacheError),
      });
    }
    if (!isCurrent()) return;
    this.channels = (this.channels || []).map((candidate) =>
      candidate?.record_id === cleanChannelId ? nextChannel : candidate
    );
  },

  async refreshChannelGrants({ recovery = false } = {}) {
    if (!isTowerPgBackendMode()) return [];
    const channelId = String(this.selectedChannelId || '').trim();
    if (!channelId) return [];
    const context = channelGrantReadContext(this);
    if (channelGrantReads.get(this)?.context === context) return this.getSelectedChannelGrantRows(channelId);
    if (!recovery) this.cancelChannelGrantRecovery();
    const request = { context };
    channelGrantReads.set(this, request);
    this.channelGrantsLoading = true;
    this.channelGrantsError = null;
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      const result = await getTowerPgChannelGrants(workspaceId, channelId, { baseUrl, appNpub });
      if (context !== channelGrantReadContext(this)) return [];
      this.cancelChannelGrantRecovery();
      this.channelGrants = Array.isArray(result?.grants) ? result.grants : [];
      this.channelGrantsChannelId = channelId;
      await this.cacheSelectedChannelGrants(channelId, this.channelGrants,
        () => context === channelGrantReadContext(this));
      if (context !== channelGrantReadContext(this)) return [];
      await this.materializeSelectedDmParticipantsFromChannelGrants();
      return this.channelGrants;
    } catch (error) {
      if (context !== channelGrantReadContext(this)) return [];
      this.channelGrantsError = error?.message || 'Failed to load channel grants';
      this.scheduleChannelGrantRecovery(error, context);
      return this.channelGrantsChannelId === channelId
        ? (this.channelGrants || [])
        : embeddedChannelGrants(this.selectedChannel || {});
    } finally {
      if (channelGrantReads.get(this) === request) {
        channelGrantReads.delete(this);
        this.channelGrantsLoading = false;
      }
    }
  },

  resolveChannelGrantPrincipalId() {
    if (this.channelGrantPrincipalType === 'group') {
      return String(this.channelGrantGroupId || '').trim();
    }
    return String(this.channelGrantActorId || '').trim();
  },

  resolveChannelBulkGrantPrincipalId() {
    if (this.channelBulkGrantPrincipalType === 'group') {
      return String(this.channelBulkGrantGroupId || '').trim();
    }
    return String(this.channelBulkGrantActorId || '').trim();
  },

  isChannelSelectedForBulkGrant(channelId) {
    const id = String(channelId || '').trim();
    if (!id) return false;
    return (Array.isArray(this.channelBulkGrantSelectedChannelIds) ? this.channelBulkGrantSelectedChannelIds : [])
      .map((selectedId) => String(selectedId || '').trim())
      .includes(id);
  },

  setChannelBulkGrantSelection(channelId, selected) {
    const id = String(channelId || '').trim();
    if (!id) return;
    const selectedIds = new Set(
      (Array.isArray(this.channelBulkGrantSelectedChannelIds) ? this.channelBulkGrantSelectedChannelIds : [])
        .map((selectedId) => String(selectedId || '').trim())
        .filter(Boolean)
    );
    if (selected) selectedIds.add(id);
    else selectedIds.delete(id);
    const validIds = new Set(this.pgChannelBulkGrantChannelOptions.map((channel) => channel.id));
    this.channelBulkGrantSelectedChannelIds = [...selectedIds].filter((selectedId) => validIds.has(selectedId));
  },

  selectAllChannelBulkGrantChannels() {
    this.channelBulkGrantSelectedChannelIds = this.pgChannelBulkGrantChannelOptions.map((channel) => channel.id);
  },

  // Selects or clears only the channels currently visible in one scope, so a
  // search never silently adds hidden channels to the write set.
  setChannelBulkGrantScopeSelection(scopeKey, selected) {
    const group = this.pgChannelBulkGrantScopeGroups.find((candidate) => candidate.key === scopeKey);
    if (!group) return;
    const selectedIds = new Set(
      (Array.isArray(this.channelBulkGrantSelectedChannelIds) ? this.channelBulkGrantSelectedChannelIds : [])
        .map((selectedId) => String(selectedId || '').trim())
        .filter(Boolean)
    );
    for (const channel of group.channels) {
      if (selected) selectedIds.add(channel.id);
      else selectedIds.delete(channel.id);
    }
    const validIds = new Set(this.pgChannelBulkGrantChannelOptions.map((channel) => channel.id));
    this.channelBulkGrantSelectedChannelIds = [...selectedIds].filter((selectedId) => validIds.has(selectedId));
  },

  clearChannelBulkGrantChannels() {
    this.channelBulkGrantSelectedChannelIds = [];
  },

  get canPreviewChannelBulkGrant() {
    return Boolean(
      this.canManageSelectedPgChannelGrants
      && !this.channelBulkGrantBusy
      && this.channelBulkGrantSelectedCount > 0
      && this.channelBulkGrantSelectedPrincipalKey
      && this.pgChannelGrantCapacityOptions.some((option) => option.value === this.channelBulkGrantCapacity)
    );
  },

  // Read-only preview: loads each selected channel's current grants and shows
  // what Apply would do. No grant is written until the preview is confirmed.
  async previewChannelBulkGrant() {
    if (!isTowerPgBackendMode()) return;
    if (!this.canManageSelectedPgChannelGrants) {
      this.channelGrantsError = 'You do not have permission to manage channel access.';
      return;
    }
    const principalKey = this.channelBulkGrantSelectedPrincipalKey;
    const capacity = String(this.channelBulkGrantCapacity || '').trim();
    const channels = this.channelBulkGrantSelectedChannels;
    if (!principalKey) {
      this.channelGrantsError = 'Select a user or group.';
      return;
    }
    if (channels.length === 0) {
      this.channelGrantsError = 'Select at least one channel.';
      return;
    }
    this.channelGrantsError = null;
    this.channelGrantsNotice = '';
    // Alpine wraps stored objects in proxies, so obsolete reads are detected
    // with a primitive request id rather than object identity.
    const requestId = Number(this.channelBulkGrantPreviewRequest || 0) + 1;
    this.channelBulkGrantPreviewRequest = requestId;
    const preview = {
      status: 'loading',
      principalKey,
      principalLabel: this.channelBulkGrantPrincipalLabel,
      capacity,
      rows: channels.map((channel) => ({ ...channel, action: 'loading', currentCapacity: '', message: '' })),
    };
    this.channelBulkGrantPreview = preview;
    const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
    if (!workspaceId || !baseUrl) {
      this.channelBulkGrantPreview = { ...preview, status: 'error', message: 'Flight Deck PG workspace is not connected' };
      return;
    }
    const rows = new Array(channels.length);
    let nextIndex = 0;
    const readNext = async () => {
      while (nextIndex < channels.length) {
        const index = nextIndex;
        nextIndex += 1;
        const channel = channels[index];
        try {
          const result = await getTowerPgChannelGrants(workspaceId, channel.id, { baseUrl, appNpub });
          rows[index] = { ...channel, ...planPgChannelBulkGrantChange(result?.grants || [], principalKey, capacity), message: '' };
        } catch (error) {
          rows[index] = {
            ...channel,
            action: 'unknown',
            currentCapacity: '',
            message: error?.code === 'permission_denied'
              ? describePgPermissionDenied(error, 'read channel access')
              : (error?.message || 'Could not read current access'),
          };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, channels.length) }, readNext));
    if (this.channelBulkGrantPreviewRequest !== requestId || !this.channelBulkGrantPreview) return;
    this.channelBulkGrantPreview = { ...preview, status: 'ready', rows };
  },

  closeChannelBulkGrantPreview() {
    if (this.channelBulkGrantBusy) return;
    this.channelBulkGrantPreviewRequest = Number(this.channelBulkGrantPreviewRequest || 0) + 1;
    this.channelBulkGrantPreview = null;
  },

  async confirmChannelBulkGrant() {
    const preview = this.channelBulkGrantPreview;
    if (!preview || preview.status !== 'ready' || this.channelBulkGrantBusy) return;
    // Apply writes the current selection, so it must be exactly what was reviewed.
    const previewIds = (preview.rows || []).map((row) => row.id).sort();
    const selectedIds = this.channelBulkGrantSelectedChannels.map((channel) => channel.id).sort();
    const sameChannels = previewIds.length === selectedIds.length
      && previewIds.every((channelId, index) => channelId === selectedIds[index]);
    if (
      preview.principalKey !== this.channelBulkGrantSelectedPrincipalKey
      || preview.capacity !== this.channelBulkGrantCapacity
      || !sameChannels
    ) {
      this.closeChannelBulkGrantPreview();
      this.channelGrantsError = 'The access rule or channel selection changed after the preview. Review it again before applying.';
      return;
    }
    await this.applyChannelBulkGrant();
    this.closeChannelBulkGrantPreview();
  },

  // Re-previews only the failed channels with the exact rule that was applied.
  retryFailedChannelBulkGrant() {
    const results = this.channelBulkGrantResults;
    const failedIds = (results?.rows || [])
      .filter((row) => row.outcome === 'failed')
      .map((row) => row.id);
    if (failedIds.length === 0) return;
    this.channelBulkGrantPrincipalType = results.principalType;
    if (results.principalType === 'group') this.channelBulkGrantGroupId = results.principalId;
    else this.channelBulkGrantActorId = results.principalId;
    this.channelBulkGrantCapacity = results.capacity;
    this.channelBulkGrantChannelQuery = '';
    this.channelBulkGrantSelectedChannelIds = failedIds;
    return this.previewChannelBulkGrant();
  },

  get selectedChannelGrantPrincipalKey() {
    const principalType = String(this.channelGrantPrincipalType || '').trim();
    const principalId = this.resolveChannelGrantPrincipalId();
    if (!['actor', 'group'].includes(principalType) || !principalId) return '';
    return `${principalType}:${principalId}`;
  },

  get selectedChannelGrantAlreadyExists() {
    const key = this.selectedChannelGrantPrincipalKey;
    if (!key) return false;
    return (this.getSelectedDirectChannelGrantRows?.() || []).some((grant) => grant?.key === key);
  },

  get canCreateSelectedChannelGrant() {
    return Boolean(
      this.canManageSelectedPgChannelGrants
      && this.selectedChannelGrantPrincipalKey
      && !this.selectedChannelGrantAlreadyExists
    );
  },

  get selectedChannelGrantDraftMessage() {
    if (!this.selectedChannelGrantPrincipalKey) return 'Select a user or group to grant access.';
    if (this.selectedChannelGrantAlreadyExists) return 'This user or group already has access. Change the permission in the list below.';
    if ((this.channelGrantRows || []).some((grant) => !grant?.inherited && grant?.key === this.selectedChannelGrantPrincipalKey)) {
      return 'This user or group already has access. Change the permission in the list below.';
    }
    if ((this.channelGrantRows || []).some((grant) => grant?.inherited && grant?.key.endsWith(`:${this.selectedChannelGrantPrincipalKey}`))) {
      return 'This will add a channel-specific permission over the scope default.';
    }
    return this.getPgChannelGrantCapacityDescription(this.channelGrantCapacity);
  },

  getPgChannelGrantPrincipalLabel(grant) {
    const rawPrincipalType = String(grant?.principal_type || grant?.stored_principal_type || '').trim();
    const principalType = rawPrincipalType === 'person' ? 'actor' : rawPrincipalType;
    const principalId = String(grant?.principal_id || grant?.principal?.actor_id || grant?.principal?.id || '').trim();
    if (principalType === 'group') {
      return this.getPgGroupLabel(principalId);
    }
    const npub = this.getPgChannelGrantPrincipalNpub(grant);
    if (npub) return this.getSenderName(npub);
    return principalId;
  },

  getPgChannelGrantPrincipalNpub(grant) {
    const rawPrincipalType = String(grant?.principal_type || grant?.stored_principal_type || '').trim();
    const principalType = rawPrincipalType === 'person' ? 'actor' : rawPrincipalType;
    const principalId = String(grant?.principal_id || grant?.principal?.actor_id || grant?.principal?.id || '').trim();
    if (principalType !== 'actor') return '';
    const directNpub = String(grant?.principal_npub || grant?.actor_npub || grant?.npub || grant?.principal?.npub || '').trim();
    if (directNpub) return directNpub;
    if (principalId.startsWith('npub1')) return principalId;
    if (!principalId) return '';
    const member = (this.pgWorkspaceMembers || []).find((entry) => entry.actor_id === principalId || entry.id === principalId);
    return String(member?.npub || '').trim();
  },

  getPgChannelGrantCapacityLabel(capacity) {
    const value = String(capacity || '').trim();
    return this.pgChannelGrantCapacityOptions.find((option) => option.value === value)?.label || 'Custom';
  },

  getPgChannelGrantCapacityDescription(capacity) {
    const value = String(capacity || '').trim();
    if (value === 'manager') return 'can view, post, and manage access';
    if (value === 'contributor') return 'can view and post';
    if (value === 'agent') return 'can view and create channel work as an agent';
    if (value === 'viewer') return 'can view only';
    return 'uses custom permissions';
  },

  describePgChannelGrantPermissions(permissions = []) {
    return (permissions || []).map(String).filter(Boolean).join(', ');
  },

  canEditPgChannelGrantRow(grant) {
    return Boolean(this.canManageSelectedPgChannelGrants && !grant?.inherited && grant?.capacity !== 'custom');
  },

  async refreshPgChannelAccessMaterialization({ channelIds = [] } = {}) {
    if (!isTowerPgBackendMode()) return;
    // The record journal owns content and historic access catchup. A grant
    // hint refreshes only affected channel descriptors, never workspace lists.
    const ids = [...new Set(channelIds.map(String).filter(Boolean))];
    await Promise.all(ids.map(id => this.requestTowerSyncFamily?.('channel', id, { force: true })));
  },

  schedulePgChannelAccessMaterializationRefresh(channelId = this.selectedChannelId) {
    if (!isTowerPgBackendMode()) return;
    Promise.resolve()
      .then(() => this.refreshPgChannelAccessMaterialization({ channelIds: channelId ? [channelId] : [] }))
      .catch((error) => {
        flightDeckLog('warn', 'settings', 'PG channel access materialization refresh failed', {
          error: error?.message || String(error),
        });
      });
  },

  async materializeSelectedDmParticipantsFromChannelGrants() {
    const channelId = String(this.selectedChannelId || '').trim();
    const channel = this.channels?.find((candidate) => candidate?.record_id === channelId) || null;
    if (!channel || !isDmChannel(channel)) return;
    if (!Array.isArray(this.pgWorkspaceMembers) || this.pgWorkspaceMembers.length === 0) {
      await this.refreshTowerPgWorkspaceMembers({ force: true, limit: 200 }).catch(() => []);
    }
    const byActorId = new Map((this.pgWorkspaceMembers || [])
      .filter((member) => member?.actor_id || member?.id)
      .map((member) => [String(member.actor_id || member.id), member]));
    const participantNpubs = new Set(
      (Array.isArray(channel.participant_npubs) ? channel.participant_npubs : [])
        .map((npub) => String(npub || '').trim())
        .filter(Boolean)
    );
    for (const grant of this.channelGrantRows || []) {
      const principalId = String(grant?.principal_id || '').trim();
      if (grant?.principal_type !== 'actor') continue;
      const directNpub = String(grant?.principal_npub || grant?.actor_npub || grant?.npub || '').trim();
      const npub = directNpub || (principalId.startsWith('npub1') ? principalId : String(byActorId.get(principalId)?.npub || '').trim());
      if (npub) participantNpubs.add(npub);
    }
    if (participantNpubs.size <= (channel.participant_npubs || []).length) return;
    const nextParticipants = [...participantNpubs];
    const nextChannel = {
      ...channel,
      channel_type: channel.channel_type || 'dm',
      participant_npubs: nextParticipants,
      description: channel.description || buildDmChannelDescription(nextParticipants),
    };
    await upsertChannel(nextChannel);
    this.channels = (this.channels || []).map((candidate) =>
      candidate?.record_id === channelId ? nextChannel : candidate
    );
    await this.rememberPeople?.(nextParticipants, 'channel-grants');
  },

  async createChannelGrant() {
    if (!isTowerPgBackendMode()) return;
    if (!this.canManageSelectedPgChannelGrants && this.canAttemptSelectedPgChannelGrantRead) {
      await this.refreshChannelGrants();
    }
    if (!this.canManageSelectedPgChannelGrants) {
      this.channelGrantsError = 'You do not have permission to manage grants for this channel.';
      return;
    }
    const channelId = String(this.selectedChannelId || '').trim();
    const principalType = String(this.channelGrantPrincipalType || '').trim();
    const principalId = this.resolveChannelGrantPrincipalId();
    if (!channelId) {
      this.channelGrantsError = 'Select a channel first.';
      return;
    }
    if (!['actor', 'group'].includes(principalType) || !principalId) {
      this.channelGrantsError = 'Select a user or group.';
      return;
    }
    if (this.selectedChannelGrantAlreadyExists) {
      this.channelGrantsError = 'This user or group already has access. Change the permission in the list below.';
      return;
    }

    this.channelGrantsSaving = true;
    this.channelGrantsError = null;
    this.channelGrantsNotice = '';
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      await createTowerPgChannelGrant(this, workspaceId, channelId, {
        principal_type: principalType,
        principal_id: principalId,
        ...buildPgChannelGrantMutationPayload(this.channelGrantCapacity),
      }, { baseUrl, appNpub });
      if (principalType === 'actor' && typeof this.publishPgOnboardingAnnouncementForGrant === 'function') {
        const recipientNpub = (this.pgWorkspaceMembers || [])
          .find((member) => member.actor_id === principalId || member.id === principalId)?.npub || '';
        if (recipientNpub) {
          await this.publishPgOnboardingAnnouncementForGrant({
            recipientNpub,
            grantId: `${workspaceId}:${channelId}:${principalId}`,
            reason: 'added_to_workspace_or_group',
          });
        }
      }
      await this.refreshChannelGrants();
      this.schedulePgChannelAccessMaterializationRefresh();
      this.channelGrantsNotice = 'Channel access updated.';
    } catch (error) {
      if (error?.code === 'permission_denied') {
        this.channelGrantsError = describePgPermissionDenied(error, 'grant channel access');
        await this.refreshChannelGrants().catch(() => {});
      } else {
        this.channelGrantsError = error?.message || 'Failed to grant channel access';
      }
    } finally {
      this.channelGrantsSaving = false;
    }
  },

  async updateChannelGrantCapacity(grant, capacity) {
    if (!isTowerPgBackendMode()) return;
    const nextCapacity = String(capacity || '').trim();
    if (!grant || grant.capacity === 'custom' || nextCapacity === 'custom') return;
    if (!this.canManageSelectedPgChannelGrants) {
      this.channelGrantsError = 'You do not have permission to manage grants for this channel.';
      return;
    }
    const channelId = String(this.selectedChannelId || '').trim();
    const principalType = String(grant.principal_type || '').trim();
    const principalId = String(grant.principal_id || '').trim();
    if (!channelId || !principalType || !principalId) {
      this.channelGrantsError = 'Select a channel grant first.';
      return;
    }

    this.channelGrantsSaving = true;
    this.channelGrantsError = null;
    this.channelGrantsNotice = '';
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      await updateTowerPgChannelGrant(this,
        workspaceId,
        channelId,
        principalType,
        principalId,
        nextCapacity === 'manager' && grant.permissions?.includes('channel.grant')
          ? { permissions: [...permissionsForPgChannelCapacity(nextCapacity), 'channel.grant'] }
          : buildPgChannelGrantMutationPayload(nextCapacity),
        { baseUrl, appNpub },
      );
      await this.refreshChannelGrants();
      this.schedulePgChannelAccessMaterializationRefresh();
      this.channelGrantsNotice = 'Channel access updated.';
    } catch (error) {
      if (error?.code === 'permission_denied') {
        this.channelGrantsError = describePgPermissionDenied(error, 'update channel access');
        await this.refreshChannelGrants().catch(() => {});
      } else {
        this.channelGrantsError = error?.message || 'Failed to update channel access';
      }
    } finally {
      this.channelGrantsSaving = false;
    }
  },

  async applyChannelBulkGrant() {
    if (!isTowerPgBackendMode()) return;
    if (!this.canManageSelectedPgChannelGrants) {
      this.channelGrantsError = 'You do not have permission to manage grants for this channel.';
      return;
    }
    const principalType = String(this.channelBulkGrantPrincipalType || '').trim();
    const principalId = this.resolveChannelBulkGrantPrincipalId();
    const capacity = String(this.channelBulkGrantCapacity || '').trim();
    const selectedIds = new Set(
      (Array.isArray(this.channelBulkGrantSelectedChannelIds) ? this.channelBulkGrantSelectedChannelIds : [])
        .map((channelId) => String(channelId || '').trim())
        .filter(Boolean)
    );
    const targetChannels = this.pgChannelBulkGrantChannelOptions.filter((channel) => selectedIds.has(channel.id));
    if (!['actor', 'group'].includes(principalType) || !principalId) {
      this.channelGrantsError = 'Select a user or group.';
      return;
    }
    if (targetChannels.length === 0) {
      this.channelGrantsError = 'Select at least one channel.';
      return;
    }

    this.channelBulkGrantBusy = true;
    this.channelGrantsSaving = true;
    this.channelGrantsError = null;
    this.channelGrantsNotice = '';
    this.channelBulkGrantProgress = `0 / ${targetChannels.length}`;
    const summary = {
      created: 0,
      updated: 0,
      unchanged: 0,
      customSkipped: 0,
      failed: [],
    };
    const resultRows = [];
    this.channelBulkGrantResults = null;
    const principalLabel = this.channelBulkGrantPrincipalLabel;
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      const principalKey = `${principalType}:${principalId}`;
      for (let index = 0; index < targetChannels.length; index += 1) {
        const channel = targetChannels[index];
        this.channelBulkGrantProgress = `${index + 1} / ${targetChannels.length}: ${channel.label}`;
        try {
          const result = await getTowerPgChannelGrants(workspaceId, channel.id, { baseUrl, appNpub });
          const plan = planPgChannelBulkGrantChange(result?.grants || [], principalKey, capacity);
          if (plan.action === 'custom') {
            summary.customSkipped += 1;
            resultRows.push({ ...channel, outcome: 'custom', message: 'Custom permissions kept' });
            continue;
          }
          if (plan.action === 'unchanged') {
            summary.unchanged += 1;
            resultRows.push({ ...channel, outcome: 'unchanged', message: 'Already set' });
            continue;
          }
          if (plan.action === 'update') {
            await updateTowerPgChannelGrant(this,
              workspaceId,
              channel.id,
              principalType,
              principalId,
              buildPgChannelGrantMutationPayload(capacity),
              { baseUrl, appNpub },
            );
            summary.updated += 1;
            resultRows.push({
              ...channel,
              outcome: 'updated',
              message: `Changed from ${this.getPgChannelGrantCapacityLabel(plan.currentCapacity)}`,
            });
            continue;
          }
          await createTowerPgChannelGrant(this, workspaceId, channel.id, {
            principal_type: principalType,
            principal_id: principalId,
            ...buildPgChannelGrantMutationPayload(capacity),
          }, { baseUrl, appNpub });
          summary.created += 1;
          resultRows.push({ ...channel, outcome: 'created', message: 'Access added' });
        } catch (error) {
          const message = error?.code === 'permission_denied'
            ? describePgPermissionDenied(error, 'grant channel access')
            : (error?.message || 'Failed to grant channel access');
          summary.failed.push({ channel: channel.label, message });
          resultRows.push({ ...channel, outcome: 'failed', message });
        }
      }

      await this.refreshChannelGrants();
      this.schedulePgChannelAccessMaterializationRefresh();
      const parts = [
        summary.created ? `${summary.created} added` : '',
        summary.updated ? `${summary.updated} updated` : '',
        summary.unchanged ? `${summary.unchanged} already set` : '',
        summary.customSkipped ? `${summary.customSkipped} custom skipped` : '',
      ].filter(Boolean);
      this.channelGrantsNotice = parts.length > 0
        ? `Bulk access complete: ${parts.join(', ')}.`
        : 'Bulk access complete.';
      if (summary.failed.length > 0) {
        const failureLabels = summary.failed.slice(0, 3).map((failure) => `${failure.channel}: ${failure.message}`).join('; ');
        this.channelGrantsError = `${summary.failed.length} channel${summary.failed.length === 1 ? '' : 's'} failed. ${failureLabels}`;
      }
    } catch (error) {
      this.channelGrantsError = error?.message || 'Failed to apply channel access.';
    } finally {
      if (resultRows.length > 0) {
        this.channelBulkGrantResults = { principalType, principalId, principalLabel, capacity, rows: resultRows };
      }
      this.channelBulkGrantBusy = false;
      this.channelGrantsSaving = false;
      this.channelBulkGrantProgress = '';
    }
  },

  async removeChannelGrant(grant) {
    if (!isTowerPgBackendMode()) return;
    if (!this.canManageSelectedPgChannelGrants) {
      this.channelGrantsError = 'You do not have permission to manage grants for this channel.';
      return;
    }
    const channelId = String(this.selectedChannelId || '').trim();
    const principalType = String(grant?.principal_type || '').trim();
    const principalId = String(grant?.principal_id || '').trim();
    if (!channelId || !principalType || !principalId) {
      this.channelGrantsError = 'Select a channel grant first.';
      return;
    }

    this.channelGrantsSaving = true;
    this.channelGrantsError = null;
    this.channelGrantsNotice = '';
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      await deleteTowerPgChannelGrant(this, workspaceId, channelId, principalType, principalId, { baseUrl, appNpub });
      await this.refreshChannelGrants();
      this.schedulePgChannelAccessMaterializationRefresh();
      this.channelGrantsNotice = 'Channel access removed.';
    } catch (error) {
      if (error?.code === 'permission_denied') {
        this.channelGrantsError = describePgPermissionDenied(error, 'remove channel access');
        await this.refreshChannelGrants().catch(() => {});
      } else {
        this.channelGrantsError = error?.message || 'Failed to remove channel access';
      }
    } finally {
      this.channelGrantsSaving = false;
    }
  },

  async refreshGroups(options = {}) {
    const viewerNpub = this.session?.npub;
    if (!viewerNpub || !this.backendUrl) return;
    this.groupsLoadError = null;
    const force = options.force === true;
    const minIntervalMs = Number(options.minIntervalMs);
    const maxAgeMs = Number(options.maxAgeMs);
    const workspaceKey = this.currentWorkspaceKey;
    const generation = this._workspaceSelectionGeneration;
    const isCurrent = () => this.currentWorkspaceKey === workspaceKey && this._workspaceSelectionGeneration === generation;
    const now = Date.now();
    const ageMs = this.lastGroupsRefreshAt > 0 ? now - this.lastGroupsRefreshAt : Infinity;
    const expiredByMaxAge = Number.isFinite(maxAgeMs) && maxAgeMs > 0 && ageMs >= maxAgeMs;
    if (
      !force
      && !expiredByMaxAge
      && Number.isFinite(minIntervalMs)
      && minIntervalMs > 0
      && this.lastGroupsRefreshAt > 0
      && this.groups.length > 0
      && ageMs < minIntervalMs
    ) {
      return this.groups;
    }
    try {
      if (isTowerPgBackendMode()) {
        const { workspaceId, workspaceOwnerNpub, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
        if (!workspaceId || !baseUrl) return this.groups;
        const [result] = await Promise.all([
          getTowerPgWorkspaceGroups(workspaceId, { baseUrl, appNpub, limit: 200, reason: options.reason }),
          this.refreshTowerPgWorkspaceMembers({ limit: 200 }),
        ]);
        if (!isCurrent() || result?.directory_cache_hit) return this.groups;
        const mappedGroups = (result.groups || [])
          .map((group) => mapTowerPgGroupEntry(group, { workspaceOwnerNpub }))
          .filter((group) => group.group_id);
        const groupsChanged = !sameListBySignature(this.groups, mappedGroups, groupSignature);
        if (groupsChanged) {
          this.groups = mappedGroups;
          const memberNpubs = new Set();
          for (const group of mappedGroups) {
            if (!isCurrent()) return this.groups;
            await upsertGroup({
              ...group,
              member_npubs: [...(group.member_npubs ?? [])],
            });
            for (const memberNpub of [
              ...(group.member_npubs ?? []),
              ...(group.effective_member_npubs ?? []),
            ]) {
              if (memberNpub) memberNpubs.add(String(memberNpub));
            }
          }
          if (memberNpubs.size > 0) {
            await this.rememberPeople([...memberNpubs], 'pg-group');
          }
        }
        if (!isCurrent()) return this.groups;
        this.lastGroupsRefreshAt = Date.now();
        this.validateSelectedBoardId();
        this.normalizeTaskFilterTags();
        if (typeof this.normalizeSettingsTab === 'function') this.normalizeSettingsTab();
        return this.groups;
      }
      const [result, keyResult] = await Promise.all([
        getGroups(viewerNpub),
        getGroupKeys(viewerNpub),
      ]);
      const groups = result.groups ?? [];
      const mappedGroups = groups.map((group) => mapGroupEntry(group))
        .filter((group) => !this.workspaceOwnerNpub || group.owner_npub === this.workspaceOwnerNpub);
      const bootstrapResult = await bootstrapWrappedGroupKeys(keyResult.keys ?? []);
      const workspaceGroupRefs = new Set(
        mappedGroups.flatMap((group) => [group.group_id, group.group_npub]).filter(Boolean)
      );
      const relevantFailures = (bootstrapResult.failures || [])
        .filter((entry) => workspaceGroupRefs.has(entry.group_id) || workspaceGroupRefs.has(entry.group_npub));
      if (relevantFailures.length > 0 || (mappedGroups.length > 0 && (bootstrapResult.loaded || 0) === 0)) {
        flightDeckLog('warn', 'groups', 'group-key bootstrap diagnostics', {
          viewerNpub,
          workspaceOwnerNpub: this.workspaceOwnerNpub || null,
          visibleGroupCount: mappedGroups.length,
          wrappedKeyCount: (keyResult.keys || []).length,
          bootstrap: getLastGroupKeyBootstrapDiagnostics(),
          relevantFailures,
        });
      } else {
        flightDeckLog('debug', 'groups', 'group-key bootstrap complete', {
          viewerNpub,
          workspaceOwnerNpub: this.workspaceOwnerNpub || null,
          visibleGroupCount: mappedGroups.length,
          wrappedKeyCount: (keyResult.keys || []).length,
          loadedKeyCount: bootstrapResult.loaded || 0,
        });
      }
      const groupsChanged = !sameListBySignature(this.groups, mappedGroups, groupSignature);
      if (groupsChanged) {
        this.groups = mappedGroups;
        const memberNpubs = new Set();
        for (const group of mappedGroups) {
          await upsertGroup({
            ...group,
            member_npubs: [...(group.member_npubs ?? [])],
          });
          for (const memberNpub of group.member_npubs ?? []) {
            if (memberNpub) memberNpubs.add(String(memberNpub));
          }
        }
        if (memberNpubs.size > 0) {
          await this.rememberPeople([...memberNpubs], 'group');
        }
        if (this.navSection === 'chat') {
          await this.refreshChannels();
        }
      }
      this.lastGroupsRefreshAt = Date.now();
      this.validateSelectedBoardId();
      this.normalizeTaskFilterTags();
      if (typeof this.normalizeSettingsTab === 'function') this.normalizeSettingsTab();
      return this.groups;
    } catch (error) {
      this.groupsLoadError = error?.message || 'Failed to load groups';
      flightDeckLog('error', 'groups', 'refreshGroups failed', {
        viewerNpub,
        workspaceOwnerNpub: this.workspaceOwnerNpub || null,
        error: error?.message || String(error),
      });
      console.debug('refreshGroups failed:', error?.message || error);
      return this.groups;
    }
  },

  async createEncryptedGroup(name, memberNpubs = []) {
    const wrappedByNpub = this.session?.npub;
    const ownerNpub = this.workspaceOwnerNpub;
    if (!wrappedByNpub || !ownerNpub) throw new Error('Sign in first');

    const uniqueMembers = deduplicateMembers(wrappedByNpub, memberNpubs);
    const groupIdentity = createGroupIdentity();
    const memberKeys = await buildWrappedMemberKeys(groupIdentity, uniqueMembers, wrappedByNpub);
    const response = await createGroup({
      owner_npub: ownerNpub,
      name,
      group_npub: groupIdentity.npub,
      member_keys: memberKeys,
    });

    const group = mapCreatedGroup(response, name, ownerNpub);

    await upsertGroup(group);
    await this.refreshGroups();
    // Keep the freshly created epoch-1 key locally even if the follow-up
    // /groups/keys bootstrap path lags or fails for this render cycle.
    cacheGroupKey({
      group_id: group.group_id,
      group_npub: group.group_npub,
      name: group.name,
      key_version: group.current_epoch ?? 1,
      nsec: groupIdentity.nsec,
    });
    await this.rememberPeople(uniqueMembers, 'group');
    return group;
  },

  async addEncryptedGroupMember(groupId, memberNpub, options = {}) {
    const ownerNpub = this.session?.npub;
    if (!ownerNpub) throw new Error('Sign in first');

    const group = this.groups.find((item) => item.group_id === groupId || item.group_npub === groupId);
    if (!group?.group_id) throw new Error('Group not found');

    await addGroupMember(group.group_id || groupId, await wrapKnownGroupKeyForMember(group.group_id || group.group_npub, memberNpub, ownerNpub));
    await this.rememberPeople([memberNpub], 'group');
    if (options.refresh !== false) {
      await this.refreshGroups();
    }
  },

  async removeEncryptedGroupMember(groupId, memberNpub, options = {}) {
    const group = this.groups.find((item) => item.group_id === groupId || item.group_npub === groupId);
    if (!group?.group_id) throw new Error('Group not found');

    await deleteGroupMember(group.group_id, memberNpub);
    if (options.refresh !== false) {
      await this.refreshGroups();
    }
  },

  async rotateEncryptedGroup(groupId, memberNpubs, options = {}) {
    const wrappedByNpub = this.session?.npub;
    const group = this.groups.find((item) => item.group_id === groupId || item.group_npub === groupId);
    if (!wrappedByNpub) throw new Error('Sign in first');
    if (!group?.group_id) throw new Error('Group not found');

    const nextMembers = [...new Set((memberNpubs || []).map((value) => String(value || '').trim()).filter(Boolean))];
    const groupIdentity = createGroupIdentity();
    const memberKeys = await buildWrappedMemberKeys(groupIdentity, nextMembers, wrappedByNpub);
    const response = await rotateGroup(group.group_id, {
      group_npub: groupIdentity.npub,
      member_keys: memberKeys,
      name: options.name || group.name,
    });

    const updatedGroup = mapRotatedGroup(response, groupIdentity, group, nextMembers, options);

    await upsertGroup(updatedGroup);
    if (options.refresh !== false) {
      await this.refreshGroups();
    }
    cacheGroupKey({
      group_id: updatedGroup.group_id,
      group_npub: updatedGroup.group_npub,
      name: updatedGroup.name,
      key_version: updatedGroup.current_epoch ?? group.current_epoch + 1,
      nsec: groupIdentity.nsec,
    });
    return updatedGroup;
  },

  async updateSharingGroupName(groupId, newName, options = {}) {
    const group = this.groups.find((item) => item.group_id === groupId || item.group_npub === groupId);
    if (!group) throw new Error('Group not found');

    const trimmed = String(newName || '').trim();
    if (!trimmed) throw new Error('Group name is required');
    if (trimmed === group.name) return group;

    const response = await updateGroup(group.group_id || groupId, { name: trimmed });
    group.name = response?.name || trimmed;
    await upsertGroup({ ...toRaw(group) });
    if (options.refresh !== false) {
      await this.refreshGroups();
    }
    return group;
  },

  applyAddressBookPeople(people = []) {
    const nextPeople = Array.isArray(people) ? people : [];
    if (sameListBySignature(this.addressBookPeople, nextPeople, (person) => [
      String(person?.npub || ''),
      String(person?.label || ''),
      String(person?.avatar_url || ''),
      String(person?.last_used_at || ''),
    ].join('|'))) {
      return;
    }
    this.addressBookPeople = nextPeople;
  },

  async refreshAddressBook() {
    this.applyAddressBookPeople(await getAddressBookPeople());
  },

  async applyChannels(channels = [], options = {}) {
    if (options.isCurrent && !options.isCurrent()) return;
    const allChannels = Array.isArray(channels) ? channels : [];
    const activeDeckThreadChannelId = this.navSection === 'status' && this.activeThreadId
      ? String(this.deckThreadChannelId || '').trim()
      : '';
    const activeDeckThreadChannel = activeDeckThreadChannelId
      ? allChannels.find((channel) => String(channel?.record_id || '').trim() === activeDeckThreadChannelId) || null
      : null;
    const deckThreadAccessLost = Boolean(activeDeckThreadChannel && (
      String(activeDeckThreadChannel.record_state || 'active') === 'deleted'
      || (!['stale', 'access-lost'].includes(activeDeckThreadChannel.pg_access_status)
        && (activeDeckThreadChannel.can_read === false || activeDeckThreadChannel.readable === false))
    ));
    const preserveDeckThread = Boolean(activeDeckThreadChannelId && !deckThreadAccessLost);
    const previousSelectedChannelId = String(this.selectedChannelId || '').trim();
    const previousSelectedChannel = (Array.isArray(this.channels) ? this.channels : [])
      .find((channel) => String(channel?.record_id || '').trim() === previousSelectedChannelId) || null;
    const previousDraftDestination = previousSelectedChannelId
      ? {
        channelId: previousSelectedChannelId,
        scopeId: previousSelectedChannel?.scope_id || previousSelectedChannel?.scope_l1_id || '',
        threadId: this.activeThreadId || '',
      }
      : null;
    const pgChannelVisibilityAuthoritative = Boolean(isTowerPgBackendMode() || this.currentWorkspace?.pgBackendMode);
    const visibleChannels = pgChannelVisibilityAuthoritative
      ? allChannels.filter((channel) => channel.record_state !== 'deleted'
        && (['stale', 'access-lost'].includes(channel.pg_access_status) || (channel.can_read !== false && channel.readable !== false)))
      : filterChannelsForViewer(allChannels, this.session?.npub, this.workspaceOwnerNpub, this.groups);
    const savedChannelOrder = Array.isArray(this.channelOrder)
      ? this.channelOrder.map((id) => String(id || '').trim()).filter(Boolean)
      : [];
    this.channelOrder = visibleChannels.length > 0
      ? normalizeChannelOrder(savedChannelOrder, visibleChannels)
      : savedChannelOrder;
    const nextChannels = pgChannelVisibilityAuthoritative
      ? sortChannelsByScopePosition(visibleChannels)
      : sortChannelsByOrder(visibleChannels, this.channelOrder);
    if (pgChannelVisibilityAuthoritative && nextChannels.length > 0) {
      this.channelOrder = nextChannels.map((channel) => channel.record_id);
    }
    if (!sameListBySignature(this.channels, nextChannels, (channel) => [
      String(channel?.record_id || ''),
      String(channel?.position ?? ''),
      String(channel?.updated_at || ''),
      String(channel?.version ?? ''),
      String(channel?.record_state || ''),
      String(channel?.pg_access_status || ''),
      String(channel?.can_read ?? ''),
      String(channel?.readable ?? ''),
    ].join('|'))) {
      this.channels = nextChannels;
    }
    // A target link adds cached routing metadata without selecting a default
    // channel or disturbing the source modal before the click is committed.
    if (options.preserveNavigation) return;
    if (activeDeckThreadChannel) this.setDeckThreadChannelReady?.(activeDeckThreadChannel);

    if (deckThreadAccessLost) {
      if (typeof this.closeDeckThread === 'function') {
        this.closeDeckThread({ syncRoute: false, fromRoute: true });
      } else {
        this.closeThread({ syncRoute: false });
      }
    }

    const participantNpubs = new Set();
    for (const channel of nextChannels) {
      for (const participantNpub of this.getChannelParticipants(channel)) {
        if (participantNpub) participantNpubs.add(String(participantNpub));
      }
    }
    if (participantNpubs.size > 0) {
      await this.rememberPeople([...participantNpubs], 'chat');
      if (options.isCurrent && !options.isCurrent()) return;
    }

    const selectedPgBoard = parsePgTaskBoardId(this.selectedBoardId);
    const pgScopeHome = Boolean((this.currentWorkspace?.pgBackendMode || this.pgBackendMode) && selectedPgBoard.type === 'scope' && selectedPgBoard.scopeId);
    let nextSelectedChannelId = pgScopeHome ? null : this.selectedChannelId;
    if (nextSelectedChannelId && !nextChannels.some((channel) => channel.record_id === nextSelectedChannelId)) {
      nextSelectedChannelId = nextChannels[0]?.record_id || null;
    }
    if (!nextSelectedChannelId && !pgScopeHome && nextChannels.length > 0) {
      nextSelectedChannelId = nextChannels[0].record_id;
    }

    if (nextSelectedChannelId !== this.selectedChannelId) {
      if (previousDraftDestination) {
        this.saveChatComposerDraft?.('message', previousDraftDestination);
        this.saveChatComposerDraft?.('thread', previousDraftDestination);
      }
      this.selectedChannelId = nextSelectedChannelId;
      this.mainFeedVisibleCount = this.MAIN_FEED_PAGE_SIZE;
      this.chatFeedNearTop = false;
      this.expandedChatMessageIds = [];
      this.truncatedChatMessageIds = [];
      if (!preserveDeckThread && !deckThreadAccessLost) {
        this.closeThread({ syncRoute: false, saveDraft: false });
      }
      if (nextSelectedChannelId) this.restoreChatComposerDraft?.('message');
      this.pendingChatScrollToLatest = Boolean(nextSelectedChannelId);
      this.startSelectedChannelLiveQuery();
      if (options.syncRoute !== false) this.syncRoute(true);
    }

    if (!nextSelectedChannelId) {
      await this.applyMessages([], { scrollToLatest: false });
    }

    if (this.navSection === 'chat' && !pgScopeHome) {
      this.ensureSelectedChatChannelInScope({ syncRoute: options.syncRoute !== false });
    }

    this.updatePageTitle();
  },

  startChannelTabDrag(recordId, event = null) {
    const sourceId = String(recordId || '').trim();
    if (!sourceId || this.channelOrderBusy) { event?.preventDefault?.(); return; }
    const source = (this.channels || []).find((channel) => channel?.record_id === sourceId);
    if (isTowerPgBackendMode() && !this.canReorderChannel(source)) {
      event?.preventDefault?.();
      return;
    }
    this.channelDragSourceId = sourceId;
    if (event?.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', sourceId);
    }
  },

  handleChannelTabDragOver(recordId, event = null) {
    const targetId = String(recordId || '').trim();
    if (!this.channelDragSourceId || !targetId || this.channelDragSourceId === targetId) return;
    const source = (this.channels || []).find(channel => channel.record_id === this.channelDragSourceId);
    const target = (this.channels || []).find(channel => channel.record_id === targetId);
    if (isTowerPgBackendMode() && (!source || !target || source.scope_id !== target.scope_id)) return;
    event?.preventDefault?.();
    this.channelDragTargetId = targetId;
    if (event?.dataTransfer) event.dataTransfer.dropEffect = 'move';
  },

  async dropChannelTab(recordId, event = null) {
    event?.preventDefault?.();
    const sourceId = String(this.channelDragSourceId || event?.dataTransfer?.getData?.('text/plain') || '').trim();
    const targetId = String(recordId || '').trim();
    this.channelDragSourceId = '';
    this.channelDragTargetId = '';
    if (!sourceId || !targetId || sourceId === targetId) return;

    if (isTowerPgBackendMode()) {
      const source = (this.channels || []).find((channel) => channel?.record_id === sourceId);
      const target = (this.channels || []).find((channel) => channel?.record_id === targetId);
      if (!source || !target || String(source.scope_id || '') !== String(target.scope_id || '')) return;
      const siblings = sortChannelsByScopePosition((this.channels || []).filter((channel) =>
        String(channel?.scope_id || '') === String(source.scope_id || '')
      ));
      const position = siblings.findIndex((channel) => channel.record_id === targetId) + 1;
      if (position < 1) return;
      try {
        await this.moveChannelToPosition(sourceId, position);
      } catch (error) {
        this.error = error?.message || 'Failed to move channel.';
        flightDeckLog('warn', 'settings', 'PG channel order save failed', {
          error: error?.message || String(error),
        });
      }
      return;
    }

    const nextOrder = moveChannelInOrder(this.channelOrder, this.channels, sourceId, targetId);
    this.channelOrder = nextOrder;
    this.channels = sortChannelsByOrder(this.channels, nextOrder);
    if (typeof this.saveWorkspaceChannelOrder === 'function') {
      try {
        await this.saveWorkspaceChannelOrder(nextOrder);
      } catch (error) {
        this.error = error?.message || 'Failed to sync channel order.';
        flightDeckLog('warn', 'settings', 'channel order save failed', {
          error: error?.message || String(error),
        });
      }
    }
  },

  endChannelTabDrag() {
    this.channelDragSourceId = '';
    this.channelDragTargetId = '';
  },

  loadChannelMessagesForSelection(channelId) {
    return getMessagePresentationWindowByChannel(channelId, {
      rootLimit: this.MAIN_FEED_PAGE_SIZE,
      activeThreadId: this.activeThreadId,
      focusMessageId: this.focusMessageId,
    });
  },

  getChatPresentationKey(channelId = this.selectedChannelId) {
    const normalizedChannelId = String(channelId || '').trim();
    return normalizedChannelId ? `channel:${normalizedChannelId}` : '';
  },

  saveCurrentChatPresentation(key = this.getChatPresentationKey()) {
    if (!key || !this.chatPresentationCache?.set) return null;
    const feed = typeof document !== 'undefined' ? document.querySelector('[data-chat-feed]') : null;
    return this.chatPresentationCache.set(key, {
      channelId: this.selectedChannelId,
      messages: this.messages,
      scrollPosition: feed?.scrollTop || 0,
      scrollAnchor: this.captureScrollAnchor?.({
        containerSelector: '[data-chat-feed]',
        itemSelector: '[data-message-id]',
        itemAttribute: 'data-message-id',
      }) || null,
      expandedMessageIds: this.expandedChatMessageIds,
      truncatedMessageIds: this.truncatedChatMessageIds,
      mainFeedVisibleCount: this.mainFeedVisibleCount,
      activeThreadId: this.activeThreadId,
      focusMessageId: this.focusMessageId,
      rootLimit: this.MAIN_FEED_PAGE_SIZE,
    });
  },

  applyChatPresentation(channelId, presentation, { pending = false, scrollToLatest = true } = {}) {
    this.selectedChannelId = String(channelId || '').trim() || null;
    this.messages = Array.isArray(presentation?.messages) ? presentation.messages : [];
    this.mainFeedVisibleCount = presentation?.mainFeedVisibleCount || this.MAIN_FEED_PAGE_SIZE;
    this.expandedChatMessageIds = [...(presentation?.expandedMessageIds || [])];
    this.truncatedChatMessageIds = [...(presentation?.truncatedMessageIds || [])];
    this.pendingChannelSelectionId = pending ? String(channelId || '').trim() : '';
    this.pendingChatScrollToLatest = !presentation && scrollToLatest !== false;
    const restore = () => {
      if (presentation?.scrollAnchor) this.restoreScrollAnchor?.(presentation.scrollAnchor);
      else if (presentation && typeof document !== 'undefined') {
        const feed = document.querySelector('[data-chat-feed]');
        if (feed) feed.scrollTop = Number(presentation.scrollPosition || 0);
      }
    };
    if (presentation && typeof this.$nextTick === 'function') this.$nextTick(restore);
    else if (presentation) queueMicrotask(restore);
  },

  recordNavigationPointer(kind, destinationId, event = null) {
    recordNavigationPointer(this, kind, destinationId, event);
  },

  navigationTimingText() {
    return formatNavigationTimings(this.recentNavigationTimings);
  },

  async copyNavigationTimings() {
    const text = this.navigationTimingText() || 'No navigation timings recorded yet.';
    await globalThis.navigator?.clipboard?.writeText?.(text);
    return text;
  },

  async selectChannel(recordId, options = {}) {
    const downloadedChannel = (this.channels || []).find(row => row.record_id === recordId && row.record_state !== 'deleted');
    if (!downloadedChannel && this.rememberPgRecoveryDestination?.('channel', recordId)) return false;
    const callerIsCurrent = () => !options.isCurrent || options.isCurrent();
    if (!callerIsCurrent()) return;
    const channelId = String(recordId || '').trim();
    if (options.inputEvent) {
      recordNavigationPointer(this, 'channel', channelId, options.inputEvent);
    }
    const navigationTiming = beginNavigationTiming(this, 'channel', channelId);
    const changingChannel = channelId !== String(this.selectedChannelId || '').trim();
    if (changingChannel) {
      this.saveCurrentChatPresentation();
      this.saveChatComposerDraft?.('message');
      this.saveChatComposerDraft?.('thread');
      this.cancelMessageEdit?.();
    }
    const openDocument = this.navSection === 'docs'
      && this.docsEditorOpen
      && this.selectedDocument?.record_id
      && String(recordId || '').trim() !== String(this.selectedChannelId || '').trim()
      ? this.selectedDocument
      : null;
    if (openDocument && typeof this.resetOpenDocumentForContextChange === 'function') {
      if (this.docEditDraftDirty && !await this.preserveWikiNavigationDraft?.()) return;
      if (!callerIsCurrent()) return;
      await this.resetOpenDocumentForContextChange(openDocument, { syncRoute: false });
      if (!callerIsCurrent()) return;
    }
    const generation = changingChannel
      ? Number(this.channelSelectionGeneration || 0) + 1
      : Number(this.channelSelectionGeneration || 0);
    this.channelSelectionGeneration = generation;
    const selectionStartedAt = channelSelectionNow();
    const cachedPresentation = changingChannel && channelId
      ? this.chatPresentationCache?.get?.(this.getChatPresentationKey(channelId))
      : null;
    navigationTiming.cacheHit = Boolean(cachedPresentation);
    traceChannelSelection(this, 'selection start', {
      channelId,
      generation,
      cacheHit: Boolean(cachedPresentation),
    });

    let initialMessages = null;
    if (changingChannel) {
      this.chatFeedNearTop = false;
      this.closeThread({ syncRoute: false, saveDraft: false });
      this.restoreChatComposerDraft?.('message');
      this.applyChatPresentation(channelId || recordId, cachedPresentation, {
        pending: !cachedPresentation,
        scrollToLatest: options.scrollToLatest,
      });
      markNavigationTiming(navigationTiming, 'stateAssignedAt');
      traceChannelSelection(this, 'visible selection state', {
        channelId,
        generation,
        cacheHit: Boolean(cachedPresentation),
        messageCount: this.messages.length,
        renderedRootCount: this.visibleMainFeedMessages?.length || 0,
        sinceSelectionMs: channelSelectionNow() - selectionStartedAt,
      });
    }

    if (changingChannel) {
      const paintResult = await waitForNavigationPaint(this, {
        afterNextTick: () => markNavigationTiming(navigationTiming, 'alpineTickAt'),
      });
      navigationTiming.browserPaintBoundary = paintResult.browserPaintBoundary;
      markNavigationTiming(navigationTiming, 'paintAt');
      if (this.channelSelectionGeneration !== generation || !callerIsCurrent()) return;
      markNavigationTiming(navigationTiming, 'postPaintStartAt');
    }

    if (changingChannel && channelId && !cachedPresentation) {
      const readStartedAt = channelSelectionNow();
      traceChannelSelection(this, 'local read start', {
        channelId,
        generation,
        sinceSelectionMs: readStartedAt - selectionStartedAt,
      });
      try {
        initialMessages = await this.loadChannelMessagesForSelection(channelId);
      } catch (error) {
        if (this.channelSelectionGeneration !== generation || !callerIsCurrent()) return;
        this.pendingChannelSelectionId = '';
        this.error = error?.message || 'Could not load this channel from local storage.';
        flightDeckLog('warn', 'chat', 'selected channel local read failed', {
          channelId,
          generation,
          error: error?.message || String(error),
        });
        return;
      }
      const readEndedAt = channelSelectionNow();
      traceChannelSelection(this, 'local read end', {
        channelId,
        generation,
        messageCount: initialMessages.length,
        readDurationMs: readEndedAt - readStartedAt,
        sinceSelectionMs: readEndedAt - selectionStartedAt,
      });
      if (this.channelSelectionGeneration !== generation || !callerIsCurrent()) return;
    }

    this.selectedChannelId = channelId || recordId;
    const selectedChannel = (this.channels || []).find((channel) => channel?.record_id === recordId) || null;
    const selectedChannelScopeId = getChannelScopeId(selectedChannel);
    const isPgWorkspace = Boolean(this.currentWorkspace?.pgBackendMode || this.pgBackendMode);
    const shouldPromoteScope = !isPgWorkspace && selectedChannelScopeId
      && this.selectedBoardId !== selectedChannelScopeId
      && (!this.selectedBoardId
        || this.selectedBoardId === '__all__'
        || this.selectedBoardId === '__recent__'
        || this.selectedBoardId === '__unscoped__');
    if (isPgWorkspace && selectedChannel?.record_id) {
      const nextBoardId = buildPgChannelTaskBoardId(selectedChannel.record_id);
      if (nextBoardId && this.selectedBoardId !== nextBoardId) {
        this.selectedBoardId = nextBoardId;
        this.persistSelectedBoardId?.(nextBoardId);
        this.showBoardDescendantTasks = false;
        this.normalizeTaskFilterTags?.();
      }
    }
    if (shouldPromoteScope) {
      this.selectBoard?.(selectedChannelScopeId);
    }
    if (changingChannel) {
      if (!cachedPresentation) {
        await this.applyMessages?.(initialMessages || [], {
          scrollToLatest: options.scrollToLatest,
          selectionGeneration: generation,
          isCurrent: callerIsCurrent,
          deferEnrichment: true,
        });
        if (this.channelSelectionGeneration !== generation || !callerIsCurrent()) return;
        this.pendingChannelSelectionId = '';
        this.saveCurrentChatPresentation(this.getChatPresentationKey(channelId));
      }
      traceChannelSelection(this, 'atomic state application', {
        channelId,
        generation,
        cacheHit: Boolean(cachedPresentation),
        messageCount: this.messages.length,
        sinceSelectionMs: channelSelectionNow() - selectionStartedAt,
      });
      this.startSelectedChannelLiveQuery();
      const afterRender = () => {
        if (this.channelSelectionGeneration !== generation || !callerIsCurrent()) return;
        if (!cachedPresentation) this.pendingChannelSelectionId = '';
        traceChannelSelection(this, 'Alpine/DOM render tick', {
          channelId,
          generation,
          cacheHit: Boolean(cachedPresentation),
          messageCount: this.messages.length,
          renderedRootCount: this.visibleMainFeedMessages?.length || 0,
          sinceSelectionMs: channelSelectionNow() - selectionStartedAt,
        });
      };
      if (typeof this.$nextTick === 'function') this.$nextTick(afterRender);
      else queueMicrotask(afterRender);
    } else if (options.scrollToLatest !== false) {
      this.pendingChatScrollToLatest = true;
    }
    const refreshRemoteState = async () => {
      if (this.channelSelectionGeneration !== generation || !callerIsCurrent()) return;
      traceChannelSelection(this, 'deferred/background work start', {
        channelId,
        generation,
        sinceSelectionMs: channelSelectionNow() - selectionStartedAt,
      });
      if (isPgWorkspace) {
        void this.ensureChatMentionRoster();
        try {
          await refreshPgChannelInBackground(this, recordId);
        } catch (error) {
          flightDeckLog('warn', 'chat', 'selected PG channel hydration failed; using local messages', {
            channelId: recordId || null,
            error: error?.message || String(error),
          });
        }
      }
      if (this.channelSelectionGeneration !== generation || !callerIsCurrent()) return;
      await this.refreshDailyNotes?.();
      traceChannelSelection(this, 'deferred/background work end', {
        channelId,
        generation,
        sinceSelectionMs: channelSelectionNow() - selectionStartedAt,
      });
    };
    const launchBackgroundRefresh = () => void refreshRemoteState().catch((error) => {
      flightDeckLog('warn', 'chat', 'selected channel background refresh failed; using local state', {
        channelId: channelId || null,
        error: error?.message || String(error),
      });
    });
    if (changingChannel && typeof this.$nextTick === 'function') this.$nextTick(launchBackgroundRefresh);
    else if (changingChannel) queueMicrotask(launchBackgroundRefresh);
    else launchBackgroundRefresh();
    if (this.channelSelectionGeneration !== generation || !callerIsCurrent()) return;
    if (changingChannel && this.navSection === 'docs') void this.openChannelDocsHome?.();
    if (options.syncRoute !== false) this.syncRoute();
    this.ensureBackgroundSync(true);
    if (!isPgWorkspace) {
      const selectedChannelUnreadCutoff = await this.captureSelectedChannelUnreadSnapshot(channelId);
      if (this.channelSelectionGeneration !== generation || !callerIsCurrent()) return;
      this.selectedChannelUnreadChannelId = channelId || null;
      this.selectedChannelUnreadCutoff = selectedChannelUnreadCutoff || null;
      await this.markChannelRead(channelId);
    }
    if (changingChannel) {
      markNavigationTiming(navigationTiming, 'postPaintEndAt');
      publishNavigationTiming(this, navigationTiming);
    }
  },

  // --- group modals ---

  resetNewGroupDraft() {
    this.newGroupName = '';
    this.newGroupMemberQuery = '';
    this.newGroupMembers = [];
  },

  resetEditGroupDraft() {
    this.editGroupId = '';
    this.editGroupName = '';
    this.editGroupMemberQuery = '';
    this.editGroupMembers = [];
  },

  openNewGroupModal() {
    if (!this.canAdminWorkspace) {
      this.error = 'Only workspace admins can create groups.';
      return;
    }
    if (this.groupActionsLocked) return;
    this.resetNewGroupDraft();
    this.error = null;
    this.showNewGroupModal = true;
  },

  closeNewGroupModal() {
    if (this.groupCreatePending) return;
    this.showNewGroupModal = false;
    this.resetNewGroupDraft();
  },

  openEditGroupModal(groupId) {
    if (!this.canAdminWorkspace) {
      this.error = 'Only workspace admins can edit groups.';
      return;
    }
    if (this.groupActionsLocked) return;
    const group = this.groups.find((item) => item.group_id === groupId || item.group_npub === groupId);
    if (!group) return;

    this.error = null;
    this.editGroupId = group.group_id || group.group_npub;
    this.editGroupName = group.name || '';
    this.editGroupMemberQuery = '';
    this.editGroupMembers = this.mapGroupDraftMembers(group.member_npubs ?? []);
    this.showEditGroupModal = true;
  },

  closeEditGroupModal() {
    if (this.groupEditPending) return;
    this.showEditGroupModal = false;
    this.resetEditGroupDraft();
  },

  // Group dialogs are aria-modal overlays: move focus in when they open,
  // keep Tab inside, and return focus to the opener when they close.
  syncGroupDialogFocus(el, open) {
    if (!el) return;
    if (open && !el.__groupDialogOpen) {
      el.__groupDialogOpen = true;
      el.__groupDialogReturnFocus = el.ownerDocument?.activeElement || null;
      requestAnimationFrame(() => {
        if (!el.__groupDialogOpen) return;
        const target = [...el.querySelectorAll('input:not([disabled]), button:not([disabled])')]
          .find((item) => item.getClientRects().length && !item.classList.contains('modal-close'));
        (target || el).focus();
      });
    } else if (!open && el.__groupDialogOpen) {
      el.__groupDialogOpen = false;
      const target = el.__groupDialogReturnFocus;
      el.__groupDialogReturnFocus = null;
      if (target?.isConnected && target.getClientRects().length) target.focus();
    }
  },

  trapGroupDialogFocus(event) {
    const el = event.currentTarget;
    const items = [...el.querySelectorAll('button, input, select, textarea, a[href], [tabindex="0"]')]
      .filter((item) => !item.disabled && item.getClientRects().length);
    if (items.length === 0) {
      event.preventDefault();
      return;
    }
    const index = items.indexOf(el.ownerDocument.activeElement);
    if (event.shiftKey && index <= 0) {
      event.preventDefault();
      items[items.length - 1].focus();
    } else if (!event.shiftKey && (index === -1 || index === items.length - 1)) {
      event.preventDefault();
      items[0].focus();
    }
  },

  isGroupDeletePending(groupId) {
    return this.groupDeletePendingId === groupId;
  },

  canRemoveEditGroupMember(memberNpub) {
    const activeGroup = this.groups.find((item) => item.group_id === this.editGroupId || item.group_npub === this.editGroupId);
    return memberNpub !== this.session?.npub && memberNpub !== activeGroup?.owner_npub;
  },

  async openNewChannelModal(options = {}) {
    const requestedScopeId = String(options.scopeId || '').trim();
    if (isTowerPgBackendMode() && !requestedScopeId && !this.currentConcretePgScopeId && !this.canCreateDmInCurrentScope) {
      this.openNewChannelScopePicker();
      return;
    }
    this.showNewChannelScopePicker = false;
    this.newChannelScopeId = requestedScopeId || this.currentConcretePgScopeId || '';
    const requestedScope = requestedScopeId
      ? (this.scopesMap?.get?.(requestedScopeId) || (this.scopes || []).find((scope) => scope?.record_id === requestedScopeId))
      : null;
    this.newChannelMode = (requestedScope && isDmScope(requestedScope)) || this.canCreateDmInCurrentScope ? 'dm' : 'channel';
    this.newChannelDmNpub = '';
    this.newChannelName = '';
    this.newChannelDescription = '';
    this.newChannelBasePrompt = '';
    this.newChannelGroupId = '';
    this.newChannelAccessLoading = false;
    this.newChannelAccessError = '';
    this.resetNewChannelAccessRows();
    this.showNewChannelModal = true;
    if (isTowerPgBackendMode() && this.newChannelMode === 'channel') {
      this.newChannelAccessLoading = true;
      try {
        await Promise.all([
          this.refreshTowerPgWorkspaceMembers?.({ force: true, limit: 200 }) ?? Promise.resolve([]),
          this.refreshGroups?.({ force: true, minIntervalMs: 0 }) ?? Promise.resolve([]),
        ]);
      } catch (error) {
        this.newChannelAccessError = error?.message || 'Failed to load users and groups.';
      } finally {
        this.newChannelAccessLoading = false;
      }
      if (!this.newChannelAccessError) {
        this.resetNewChannelAccessRows();
      }
    } else if (isTowerPgBackendMode()) {
      await this.refreshTowerPgWorkspaceMembers?.({ force: true, limit: 200 }).catch(() => []);
    }
  },

  closeNewChannelModal() {
    this.showNewChannelModal = false;
    this.newChannelScopeId = '';
  },

  get newChannelDmSuggestions() {
    if (isTowerPgBackendMode()) {
      // DMs are member-to-member: suggest from the workspace member directory.
      const exclude = new Set(
        [this.newChannelDmNpub]
          .map((value) => String(value || '').trim())
          .filter(Boolean),
      );
      const needle = String(this.newChannelDmNpub || '').trim().toLowerCase();
      return [...new Set([this.session?.npub, ...(this.pgWorkspaceMembers || []).map(member => member?.npub)].filter(Boolean))]
        .map((npub) => String(npub || '').trim())
        .filter((npub) => npub && !exclude.has(npub))
        .filter((npub) => !needle
          || npub.toLowerCase().includes(needle)
          || String(this.getExactSenderName?.(npub) || '').toLowerCase().includes(needle))
        .slice(0, 8)
        .map((npub) => ({
          npub,
          label: npub === this.session?.npub ? `${this.getExactSenderName?.(npub) || 'Unknown person'} (Note to self)` : this.getExactSenderName?.(npub) || 'Unknown person',
          subtitle: '',
          avatarUrl: this.getSenderAvatar?.(npub) || '',
        }));
    }
    if (typeof this.findPeopleSuggestions !== 'function') return [];
    return this.findPeopleSuggestions(this.newChannelDmNpub, [this.session?.npub, this.newChannelDmNpub]);
  },

  async selectNewChannelDm(npub) {
    const nextNpub = String(npub || '').trim();
    this.newChannelDmNpub = nextNpub;
    if (nextNpub) {
      this.resolveChatProfile?.(nextNpub);
      await this.rememberPeople?.([nextNpub], 'chat');
    }
  },

  get newChannelGroupOptions() {
    const sourceGroups = Array.isArray(this.currentWorkspaceContentGroups) && this.currentWorkspaceContentGroups.length > 0
      ? this.currentWorkspaceContentGroups
      : this.groups;
    return (sourceGroups || [])
      .map((group) => ({
        groupId: group.group_id || group.group_npub,
        label: group.name || 'Group',
        subtitle: group.group_kind === 'private'
          ? 'Private group'
          : `${(group.member_npubs || []).length} members`,
      }))
      .filter((group) => group.groupId);
  },

  findNewChannelGroupSuggestions(query) {
    const needle = String(query || '').trim().toLowerCase();
    const selectedGroupId = this.resolveGroupId(this.newChannelGroupId);
    const availableGroups = this.newChannelGroupOptions
      .filter((group) => group.groupId !== selectedGroupId);
    if (!needle) return availableGroups;
    return availableGroups.filter((group) =>
      String(group.label || '').toLowerCase().includes(needle)
      || String(group.groupId || '').toLowerCase().includes(needle)
      || String(group.subtitle || '').toLowerCase().includes(needle)
    );
  },

  selectNewChannelGroup(groupId) {
    const nextGroupId = this.resolveGroupId(groupId);
    this.newChannelGroupId = nextGroupId || '';
  },

  clearNewChannelGroup() {
    this.newChannelGroupId = '';
  },

  getNewChannelGroupLabel(groupId) {
    const resolvedGroupId = this.resolveGroupId(groupId);
    if (!resolvedGroupId) return 'Group';
    return this.newChannelGroupOptions.find((group) => group.groupId === resolvedGroupId)?.label || resolvedGroupId;
  },

  getNewChannelGroupSubtitle(groupId) {
    const resolvedGroupId = this.resolveGroupId(groupId);
    if (!resolvedGroupId) return '';
    return this.newChannelGroupOptions.find((group) => group.groupId === resolvedGroupId)?.subtitle || resolvedGroupId;
  },

  async createDmChannel() {
    const ownerNpub = this.workspaceOwnerNpub;
    const memberNpub = this.session?.npub;
    const targetNpub = this.newChannelDmNpub.trim();
    if (!ownerNpub || !memberNpub || !targetNpub) return;
    if (!this.canCreateDmInCurrentScope) {
      this.error = 'Select the DMs scope before creating a direct message.';
      return;
    }

    try {
      const existing = findExistingDmChannel(this.channels, [memberNpub, targetNpub]);
      if (existing?.record_id && (memberNpub !== targetNpub || !isTowerPgBackendMode())) {
        if (isTowerPgBackendMode()) {
          await ensureTowerPgDmChannel(this, targetNpub);
        }
        await this.selectChannel(existing.record_id, { syncRoute: false });
        this.closeNewChannelModal();
        return;
      }
      const dmDescription = buildDmChannelDescription([memberNpub, targetNpub]);
      const name = `DM: ${targetNpub}`;
      if (isTowerPgBackendMode()) {
        const channelRow = await ensureTowerPgDmChannel(this, targetNpub);
        this.channels = [...this.channels.filter((channel) => channel.record_id !== channelRow.record_id), channelRow];
        await this.selectChannel(channelRow.record_id, { syncRoute: false });
        this.closeNewChannelModal();
        return;
      }
      const group = await this.createEncryptedGroup(name, [targetNpub]);
      const groupId = group.group_id;
      await this.rememberPeople([ownerNpub, targetNpub], 'chat');

      const channelId = crypto.randomUUID();
      const now = new Date().toISOString();
      const channelRow = {
        record_id: channelId,
        owner_npub: ownerNpub,
        title: name,
        description: dmDescription,
        group_ids: [groupId],
        participant_npubs: [memberNpub, targetNpub],
        channel_type: 'dm',
        scope_id: this.dmScopeId,
        scope_l1_id: this.dmScopeId,
        record_state: 'active',
        version: 1,
        updated_at: now,
      };

      await upsertChannel(channelRow);

      const envelope = await outboundChannel({
        record_id: channelId,
        owner_npub: ownerNpub,
        title: name,
        description: dmDescription,
        group_ids: [groupId],
        participant_npubs: [memberNpub, targetNpub],
        channel_type: 'dm',
        scope_id: this.dmScopeId,
        scope_l1_id: this.dmScopeId,
        record_state: 'active',
        signature_npub: this.signingNpub,
        write_group_ref: groupId,
      });

      await queueTowerPendingWrite(this, {
        record_id: channelId,
        record_family_hash: recordFamilyHash('channel'),
        envelope,
      });

      await this.flushAndBackgroundSync();
      await this.selectChannel(channelId, { syncRoute: false });
      this.closeNewChannelModal();
    } catch (e) {
      if (e?.code === 'dm_participant_not_member') {
        this.error = 'They are not in this workspace yet — ask an admin to add them before starting a DM.';
      } else if (e?.code === 'permission_denied') {
        this.error = describePgPermissionDenied(e, 'create this direct message');
      } else {
        this.error = e.message;
      }
    }
  },

  async createNamedChannel() {
    const ownerNpub = this.workspaceOwnerNpub;
    const title = this.newChannelName.trim();
    const selectedGroupRef = this.newChannelGroupId;
    const groupId = this.resolveGroupId(selectedGroupRef);
    const creatorId = pgMeActorId(this.currentWorkspace || {});
    const initialGrants = buildChannelAccessGrantPayloads(this.newChannelAccessRows).map(grant =>
      grant.principal_type === 'actor' && creatorId && grant.principal_id === creatorId
        ? { principal_type: 'actor', principal_id: creatorId, access_level: 'manage' }
        : grant);
    if (isTowerPgBackendMode() && initialGrants.length === 0 && groupId) {
      initialGrants.push({
        principal_type: 'group',
        principal_id: groupId,
        access_level: 'contribute',
      });
    }
    if (!ownerNpub || !title || (!groupId && !isTowerPgBackendMode())) return;
    if (isTowerPgBackendMode() && initialGrants.length === 0) {
      this.error = 'Add at least one access row before creating a channel.';
      return;
    }

    try {
      if (isTowerPgBackendMode()) {
        const { workspaceId, workspaceOwnerNpub, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
        const boardScopeId = this.scopesMap?.has?.(this.selectedBoardId) ? this.selectedBoardId : '';
        const scopeId = String(this.newChannelScopeId || '').trim()
          || this.selectedBoardScope?.record_id
          || boardScopeId
          || this.selectedChannel?.scope_id
          || '';
        if (!workspaceId || !baseUrl || !scopeId) throw new Error('Select a PG scope before creating a channel.');
        const existing = findExistingNamedChannel(this.channels, title, scopeId);
        if (existing?.record_id) {
          await this.selectChannel(existing.record_id, { syncRoute: false });
          this.closeNewChannelModal();
          return;
        }
        const result = await createTowerPgScopeChannel(this, workspaceId, scopeId, {
          name: title,
          description: String(this.newChannelDescription || '').trim() || undefined,
          metadata: writeAgentChatConfig({}, {
            enabled: true,
            context_prompt: String(this.newChannelBasePrompt || '').trim(),
          }),
          kind: 'channel',
          grants: initialGrants,
        }, { baseUrl, appNpub });
        const channelRow = mapPgChannelToLocal(result.channel, { workspaceOwnerNpub });
        try {
          await upsertChannel(channelRow);
        } catch (cacheError) {
          flightDeckLog('warn', 'settings', 'PG channel cache write failed after create', {
            error: cacheError?.message || String(cacheError),
          });
        }
        this.channels = [...this.channels.filter((channel) => channel.record_id !== channelRow.record_id), channelRow];
        await this.selectChannel(channelRow.record_id, { syncRoute: false });
        this.closeNewChannelModal();
        return;
      }
      const group = this.groups.find(g => g.group_id === groupId || g.group_npub === selectedGroupRef || g.group_npub === groupId);
      const participants = group?.member_npubs ?? [ownerNpub];

      const channelId = crypto.randomUUID();
      const now = new Date().toISOString();
      const channelRow = {
        record_id: channelId,
        owner_npub: ownerNpub,
        title,
        group_ids: [groupId],
        participant_npubs: [...new Set(participants)],
        record_state: 'active',
        version: 1,
        updated_at: now,
      };

      await upsertChannel(channelRow);

      const envelope = await outboundChannel({
        record_id: channelId,
        owner_npub: ownerNpub,
        title,
        group_ids: [groupId],
        participant_npubs: [...new Set(participants)],
        record_state: 'active',
        signature_npub: this.signingNpub,
        write_group_ref: groupId,
      });

      await queueTowerPendingWrite(this, {
        record_id: channelId,
        record_family_hash: recordFamilyHash('channel'),
        envelope,
      });

      await this.flushAndBackgroundSync();
      await this.selectChannel(channelId, { syncRoute: false });
      this.closeNewChannelModal();
    } catch (e) {
      if (isTowerPgBackendMode() && towerPgErrorCode(e) === 'duplicate_channel') {
        try {
          await this.requestTowerSyncFamily?.('channels', '', { force: true });
          if (typeof this.refreshChannels === 'function') await this.refreshChannels();
          const boardScopeId = this.scopesMap?.has?.(this.selectedBoardId) ? this.selectedBoardId : '';
          const scopeId = String(this.newChannelScopeId || '').trim()
            || this.selectedBoardScope?.record_id
            || boardScopeId
            || this.selectedChannel?.scope_id
            || '';
          const existing = findExistingNamedChannel(this.channels, title, scopeId);
          if (existing?.record_id) {
            await this.selectChannel(existing.record_id, { syncRoute: false });
            this.closeNewChannelModal();
            return;
          }
        } catch {
          // Preserve the original duplicate-channel error below.
        }
        this.error = 'A channel with that name already exists in this scope.';
        return;
      }
      this.error = e.message;
    }
  },

  addPendingGroupMember(suggestion) {
    if (!suggestion || this.groupCreatePending) return;
    if (this.newGroupMembers.some((member) => member.npub === suggestion.npub)) return;
    this.newGroupMembers = [...this.newGroupMembers, suggestion];
    this.newGroupMemberQuery = '';
  },

  addGroupMemberFromQuery() {
    if (this.groupCreatePending) return;
    const { added, members } = this.consumeGroupMemberQuery(this.newGroupMemberQuery, this.newGroupMembers);
    if (added) {
      this.newGroupMembers = members;
      this.newGroupMemberQuery = '';
    }
  },

  removePendingGroupMember(npub) {
    if (this.groupCreatePending) return;
    this.newGroupMembers = this.newGroupMembers.filter((member) => member.npub !== npub);
  },

  addPendingEditGroupMember(suggestion) {
    if (!suggestion || this.groupEditPending) return;
    if (this.editGroupMembers.some((member) => member.npub === suggestion.npub)) return;
    this.editGroupMembers = [...this.editGroupMembers, suggestion];
    this.editGroupMemberQuery = '';
  },

  addEditGroupMemberFromQuery() {
    if (this.groupEditPending) return;
    const { added, members } = this.consumeGroupMemberQuery(this.editGroupMemberQuery, this.editGroupMembers);
    if (added) {
      this.editGroupMembers = members;
      this.editGroupMemberQuery = '';
    }
  },

  removePendingEditGroupMember(npub) {
    if (this.groupEditPending || !this.canRemoveEditGroupMember(npub)) return;
    this.editGroupMembers = this.editGroupMembers.filter((member) => member.npub !== npub);
  },

  async createSharingGroup() {
    if (!this.canAdminWorkspace) {
      this.error = 'Only workspace admins can create groups.';
      return;
    }
    if (this.groupCreatePending) return;
    this.error = null;
    const ownerNpub = this.session?.npub;
    if (!ownerNpub) {
      this.error = 'Sign in first';
      return;
    }
    if (!this.newGroupName.trim()) {
      this.error = 'Group name is required';
      return;
    }

    const { members } = this.consumeGroupMemberQuery(this.newGroupMemberQuery, this.newGroupMembers);
    this.newGroupMembers = members;
    this.newGroupMemberQuery = '';

    const memberNpubs = [...new Set([ownerNpub, ...members.map((member) => member.npub)])];
    this.groupCreatePending = true;

    try {
      if (isTowerPgBackendMode()) {
        const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
        if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
        const created = await createTowerPgWorkspaceGroup(this, workspaceId, {
          name: this.newGroupName.trim(),
          kind: 'custom',
        }, { baseUrl, appNpub });
        const groupId = created.group?.group_id || created.group?.id;
        if (!groupId) throw new Error('Tower PG did not return a group id');
        for (const memberNpub of [...new Set(members.map((member) => member.npub))]) {
          const selectedMember = members.find((member) => member.npub === memberNpub);
          await createTowerPgWorkspaceMember(this, workspaceId, {
            member_npub: memberNpub,
            role: 'member',
            kind: actorKindForGroupMember(this, selectedMember),
          }, { baseUrl, appNpub });
          await addTowerPgWorkspaceGroupMember(this, workspaceId, groupId, {
            member_npub: memberNpub,
          }, { baseUrl, appNpub });
          if (typeof this.publishPgOnboardingAnnouncementForGrant === 'function') {
            await this.publishPgOnboardingAnnouncementForGrant({
              recipientNpub: memberNpub,
              grantId: `${workspaceId}:${groupId}:${memberNpub}`,
              reason: 'added_to_workspace_or_group',
            });
          }
        }
        this.scheduleGroupsRefresh({ force: true, minIntervalMs: 0 }, 'PG group write');
        this.schedulePgChannelAccessMaterializationRefresh?.();
        await this.rememberPeople(members.map((member) => member.npub), 'pg-group');
        this.showNewGroupModal = false;
        this.resetNewGroupDraft();
        return;
      }
      await this.createEncryptedGroup(this.newGroupName.trim(), memberNpubs);
      await this.rememberPeople(members.map((member) => member.npub), 'group');
      this.showNewGroupModal = false;
      this.resetNewGroupDraft();
    } catch (error) {
      this.error = towerPgErrorCode(error) === 'duplicate_group'
        ? 'A group with this name already exists.'
        : (error?.message || 'Failed to create group');
    } finally {
      this.groupCreatePending = false;
    }
  },

  async renameSharingGroup(groupId, newName) {
    this.error = null;
    try {
      await this.updateSharingGroupName(groupId, newName);
    } catch (error) {
      this.error = error?.message || 'Failed to rename group';
    }
  },

  async saveGroupEdits() {
    if (!this.canAdminWorkspace) {
      this.error = 'Only workspace admins can edit groups.';
      return;
    }
    if (this.groupEditPending) return;
    this.error = null;

    const group = this.groups.find((item) => item.group_id === this.editGroupId || item.group_npub === this.editGroupId);
    if (!group?.group_id) {
      this.error = 'Group not found';
      return;
    }

    const trimmedName = String(this.editGroupName || '').trim();
    if (!trimmedName) {
      this.error = 'Group name is required';
      return;
    }
    if (this.isProtectedWorkspaceGroup(group) && trimmedName !== group.name) {
      this.error = 'Protected system groups cannot be renamed.';
      return;
    }

    const { members } = this.consumeGroupMemberQuery(this.editGroupMemberQuery, this.editGroupMembers);
    this.editGroupMembers = members;
    this.editGroupMemberQuery = '';

    const desiredMembers = [...new Set(members.map((member) => String(member.npub || '').trim()).filter(Boolean))];
    if (desiredMembers.length === 0) {
      this.error = 'Group must have at least one member';
      return;
    }

    const existingMembers = [...new Set((group.member_npubs ?? []).map((member) => String(member || '').trim()).filter(Boolean))];
    const { membersToAdd, membersToRemove } = computeGroupMemberDiff(desiredMembers, existingMembers);

    if (trimmedName === group.name && membersToAdd.length === 0 && membersToRemove.length === 0) {
      this.closeEditGroupModal();
      return;
    }

    this.groupEditPending = true;

    try {
      if (isTowerPgBackendMode()) {
        if (trimmedName !== group.name) {
          throw new Error('PG group renaming is not available yet.');
        }
        const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
        if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
        const actorIdByNpub = new Map();
        for (const member of this.pgWorkspaceMembers || []) {
          if (member?.npub && member?.actor_id) actorIdByNpub.set(member.npub, member.actor_id);
        }
        // Resolve the complete removal plan before additions or announcements.
        const removals = membersToRemove.map((npub) => ({
          npub,
          actorId: String(actorIdByNpub.get(npub)
            || group.members?.find((member) => member.npub === npub)?.actor_id
            || '').trim(),
        }));
        const unresolved = removals.filter((member) => !member.actorId);
        if (unresolved.length) {
          throw new Error(`Cannot remove ${unresolved.map((member) => member.npub).join(', ')}: member identity is unavailable. Refresh the workspace members and retry; your selection is kept.`);
        }
        for (const memberNpub of membersToAdd) {
          const selectedMember = members.find((member) => member.npub === memberNpub);
          await createTowerPgWorkspaceMember(this, workspaceId, {
            member_npub: memberNpub,
            role: 'member',
            kind: actorKindForGroupMember(this, selectedMember),
          }, { baseUrl, appNpub });
          await addTowerPgWorkspaceGroupMember(this, workspaceId, group.group_id, {
            member_npub: memberNpub,
          }, { baseUrl, appNpub });
          if (typeof this.publishPgOnboardingAnnouncementForGrant === 'function') {
            await this.publishPgOnboardingAnnouncementForGrant({
              recipientNpub: memberNpub,
              grantId: `${workspaceId}:${group.group_id}:${memberNpub}`,
              reason: 'added_to_workspace_or_group',
            });
          }
        }
        for (const { actorId } of removals) {
          await removeTowerPgWorkspaceGroupMember(this, workspaceId, group.group_id, actorId, { baseUrl, appNpub });
        }
        await this.rememberPeople(desiredMembers, 'pg-group');
        this.scheduleGroupsRefresh({ force: true, minIntervalMs: 0 }, 'PG group write');
        this.schedulePgChannelAccessMaterializationRefresh?.();
        this.showEditGroupModal = false;
        this.resetEditGroupDraft();
        return;
      }
      if (membersToRemove.length > 0) {
        await this.rotateEncryptedGroup(group.group_id, desiredMembers, {
          name: trimmedName,
          refresh: false,
        });
      } else {
        if (trimmedName !== group.name) {
          await this.updateSharingGroupName(group.group_id, trimmedName, { refresh: false });
        }
        for (const memberNpub of membersToAdd) {
          await this.addEncryptedGroupMember(group.group_id, memberNpub, { refresh: false });
        }
      }

      await this.rememberPeople(desiredMembers, 'group');
      await this.refreshGroups();
      this.showEditGroupModal = false;
      this.resetEditGroupDraft();
    } catch (error) {
      this.error = error?.message || 'Failed to update group';
    } finally {
      this.groupEditPending = false;
    }
  },

  async deleteSharingGroup(groupId) {
    if (!this.canAdminWorkspace) {
      this.error = 'Only workspace admins can delete groups.';
      return;
    }
    if (this.groupDeletePendingId || this.groupCreatePending || this.groupEditPending) return;
    if (this.isProtectedWorkspaceGroup(groupId)) {
      this.error = 'Protected system groups cannot be deleted.';
      return;
    }
    if (isTowerPgBackendMode()) {
      this.error = 'PG group deletion is not available yet.';
      return;
    }
    const ownerNpub = this.session?.npub || this.ownerNpub;
    if (!ownerNpub || !groupId) {
      this.error = 'Select a group first';
      return;
    }

    const group = this.groups.find((item) => item.group_id === groupId || item.group_npub === groupId);
    if (typeof window !== 'undefined') {
      const confirmed = window.confirm(`Delete group "${group?.name || 'Untitled group'}"?`);
      if (!confirmed) return;
    }

    this.error = null;
    this.groupDeletePendingId = groupId;
    try {
      await deleteGroup(groupId);
      await deleteGroupById(groupId);
      this.groups = this.groups.filter((item) => item.group_id !== groupId && item.group_npub !== groupId);
      if (this.editGroupId === groupId) {
        this.showEditGroupModal = false;
        this.resetEditGroupDraft();
      }
    } catch (error) {
      this.error = error?.message || 'Failed to delete group';
    } finally {
      this.groupDeletePendingId = null;
    }
  },

  // --- Share invite link ---

  resetShareInvite() {
    this.shareInviteNpub = '';
    this.shareInviteGroupId = '';
    this.shareInviteUrl = '';
    this.shareInvitePending = false;
    this.shareInviteError = null;
    this.shareInviteCopied = false;
  },

  getPgWorkspaceMemberLabel(memberOrNpub) {
    const npub = typeof memberOrNpub === 'string'
      ? memberOrNpub
      : String(memberOrNpub?.npub || '').trim();
    if (!npub) return 'Unknown member';
    const member = typeof memberOrNpub === 'string' ? (this.pgWorkspaceMembers || []).find((entry) => entry.npub === npub) : memberOrNpub;
    return readableIdentityLabel(member?.display_name, member?.name) || this.getExactSenderName?.(npub) || 'Unknown member';
  },

  getPgWorkspaceMemberActorId(npub) {
    const target = String(npub || '').trim();
    if (!target) return '';
    return String((this.pgWorkspaceMembers || []).find((member) => member.npub === target)?.actor_id || '').trim();
  },

  getPgChildGroupCandidates(parentGroupId) {
    const parentId = String(parentGroupId || '').trim();
    const parent = this.groups.find((group) => group.group_id === parentId);
    const existingChildren = new Set(parent?.child_group_ids || []);
    return (this.currentWorkspaceGroups || [])
      .filter((group) =>
        group.group_id
        && group.group_id !== parentId
        && !existingChildren.has(group.group_id)
      );
  },

  getPgGroupMemberCandidates(groupId) {
    const targetGroupId = String(groupId || '').trim();
    const group = this.groups.find((item) => item.group_id === targetGroupId || item.group_npub === targetGroupId);
    const existingMembers = new Set((group?.member_npubs || []).map((member) => String(member || '').trim()).filter(Boolean));
    return (this.pgWorkspaceMembers || [])
      .filter((member) => member?.npub && !existingMembers.has(member.npub))
      .map((member) => ({
        npub: member.npub,
        label: this.getPgWorkspaceMemberLabel(member),
        role: member.role || 'member',
      }));
  },

  getPgGroupLabel(groupId) {
    const id = String(groupId || '').trim();
    return this.groups.find((group) => group.group_id === id)?.name || id;
  },

  handlePgChildGroupSelection(parentGroupId, childGroupId) {
    this.pgChildGroupDrafts = {
      ...(this.pgChildGroupDrafts || {}),
      [parentGroupId]: String(childGroupId || '').trim(),
    };
  },

  handlePgGroupMemberSelection(groupId, memberNpub) {
    const id = String(groupId || '').trim();
    if (!id) return;
    this.pgGroupMemberDrafts = {
      ...(this.pgGroupMemberDrafts || {}),
      [id]: String(memberNpub || '').trim(),
    };
  },

  async addPgWorkspaceMember() {
    if (!isTowerPgBackendMode() || this.groupEditPending) return;
    this.pgWorkspaceMemberAddNotice = '';
    if (!this.canAdminWorkspace) {
      this.pgWorkspaceMemberAddError = 'Only workspace admins can add members.';
      return;
    }
    const memberNpub = String(this.pgWorkspaceMemberNpub || '').trim();
    if (!memberNpub || !FULL_NPUB_PATTERN.test(memberNpub)) {
      this.pgWorkspaceMemberAddError = 'Enter a full npub (starts with npub1, 63 characters).';
      return;
    }
    if ((this.pgWorkspaceMembers || []).some((member) => member?.npub === memberNpub)) {
      this.pgWorkspaceMemberAddError = `${this.getPgWorkspaceMemberLabel(memberNpub)} is already a member.`;
      return;
    }
    this.groupEditPending = true;
    this.pgWorkspaceMemberAddError = '';
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      const workspace = this.currentWorkspace;
      await createTowerPgWorkspaceMember(this, workspaceId, {
        member_npub: memberNpub,
        role: 'member',
        kind: 'human',
      }, { baseUrl, appNpub });
      this.pgWorkspaceMemberNpub = '';
      this.pgWorkspaceMemberAddNotice = 'Member added. Give them access with a group or channel access.';
      if (this.syncEncEnabled) {
        // Encrypted workspace: the new member sees nothing until a key holder wraps every retained epoch for them.
        const shared = await this.shareSyncEncryptionKeys([memberNpub]);
        this.pgWorkspaceMemberAddNotice = shared
          ? 'Member added and given the workspace key. Give them access with a group or channel access.'
          : 'Member added, but the workspace key was not shared yet. They will wait until you share it from Encryption.';
      }
      this.scheduleGroupsRefresh({ force: true, minIntervalMs: 0 }, 'PG group write');
      Promise.resolve()
        .then(() => this.refreshTowerPgWorkspaceMembers?.({ reason: 'mutation', force: true, limit: 200 }))
        .catch((error) => {
          flightDeckLog('warn', 'groups', 'Member saved but workspace member refresh failed', {
            error: error?.message || String(error),
          });
        });
      // Membership is already saved. Discovery publication must not hold the
      // access editor or defer the canonical roster refresh while a signer waits.
      if (typeof this.publishPgOnboardingAnnouncementForGrant === 'function') {
        Promise.resolve()
          .then(() => this.publishPgOnboardingAnnouncementForGrant({
            recipientNpub: memberNpub,
            workspace,
            grantId: `${workspaceId}:workspace:${memberNpub}`,
            reason: 'added_to_workspace_or_group',
          }))
          .catch((error) => {
            flightDeckLog('warn', 'groups', 'Member saved but onboarding announcement failed', {
              error: error?.message || String(error),
            });
          });
      }
    } catch (error) {
      this.pgWorkspaceMemberAddError = error?.code === 'permission_denied'
        ? describePgPermissionDenied(error, 'add workspace members')
        : (error?.message || 'Failed to add workspace member');
    } finally {
      this.groupEditPending = false;
    }
  },

  togglePgWorkspaceMemberAdd(open = !this.pgWorkspaceMemberAddOpen) {
    this.pgWorkspaceMemberAddOpen = Boolean(open);
    this.pgWorkspaceMemberAddError = '';
    if (!this.pgWorkspaceMemberAddOpen) this.pgWorkspaceMemberNpub = '';
  },

  async addPgGroupMember(groupId) {
    if (!isTowerPgBackendMode()) return;
    if (!this.canAdminWorkspace) {
      this.error = 'Only workspace admins can add group members.';
      return;
    }
    const targetGroupId = String(groupId || '').trim();
    const memberNpub = String(this.pgGroupMemberDrafts?.[targetGroupId] || '').trim();
    if (!targetGroupId || !memberNpub) return;
    this.groupEditPending = true;
    this.error = null;
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      await addTowerPgWorkspaceGroupMember(this, workspaceId, targetGroupId, {
        member_npub: memberNpub,
      }, { baseUrl, appNpub });
      if (typeof this.publishPgOnboardingAnnouncementForGrant === 'function') {
        await this.publishPgOnboardingAnnouncementForGrant({
          recipientNpub: memberNpub,
          grantId: `${workspaceId}:${targetGroupId}:${memberNpub}`,
          reason: 'added_to_workspace_or_group',
        });
      }
      this.pgGroupMemberDrafts = { ...(this.pgGroupMemberDrafts || {}), [targetGroupId]: '' };
      this.scheduleGroupsRefresh({ force: true, minIntervalMs: 0 }, 'PG group write');
    } catch (error) {
      this.error = error?.message || 'Failed to add group member';
    } finally {
      this.groupEditPending = false;
    }
  },

  async addPgChildGroup(parentGroupId) {
    if (!isTowerPgBackendMode()) return;
    if (!this.canAdminWorkspace) {
      this.error = 'Only workspace admins can nest groups.';
      return;
    }
    const parentId = String(parentGroupId || '').trim();
    const childGroupId = String(this.pgChildGroupDrafts?.[parentId] || '').trim();
    if (!parentId || !childGroupId) return;
    this.groupEditPending = true;
    this.error = null;
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      await addTowerPgWorkspaceChildGroup(this, workspaceId, parentId, {
        child_group_id: childGroupId,
      }, { baseUrl, appNpub });
      this.pgChildGroupDrafts = { ...(this.pgChildGroupDrafts || {}), [parentId]: '' };
      this.scheduleGroupsRefresh({ force: true, minIntervalMs: 0 }, 'PG group write');
    } catch (error) {
      this.error = error?.message || 'Failed to nest group';
    } finally {
      this.groupEditPending = false;
    }
  },

  async removePgChildGroup(parentGroupId, childGroupId) {
    if (!isTowerPgBackendMode()) return;
    if (!this.canAdminWorkspace) {
      this.error = 'Only workspace admins can update group nesting.';
      return;
    }
    this.groupEditPending = true;
    this.error = null;
    try {
      const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
      if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
      await removeTowerPgWorkspaceChildGroup(this, workspaceId, parentGroupId, childGroupId, { baseUrl, appNpub });
      this.scheduleGroupsRefresh({ force: true, minIntervalMs: 0 }, 'PG group write');
    } catch (error) {
      this.error = error?.message || 'Failed to remove nested group';
    } finally {
      this.groupEditPending = false;
    }
  },

  async generateShareLink() {
    if (!this.canAdminWorkspace) {
      this.shareInviteError = 'Only workspace admins can generate invite links.';
      return;
    }
    const inviteeNpub = String(this.shareInviteNpub || '').trim();
    const groupId = String(this.shareInviteGroupId || '').trim();

    if (!inviteeNpub || !FULL_NPUB_PATTERN.test(inviteeNpub)) {
      this.shareInviteError = 'Enter a full valid npub for the invitee';
      return;
    }
    if (!groupId) {
      this.shareInviteError = 'Select a group';
      return;
    }
    if (!this.session?.npub) {
      this.shareInviteError = 'Sign in first';
      return;
    }

    this.shareInvitePending = true;
    this.shareInviteError = null;
    this.shareInviteUrl = '';
    this.shareInviteCopied = false;

    try {
      const group = this.groups.find((g) => g.group_id === groupId || g.group_npub === groupId);
      if (!group) throw new Error('Group not found');

      const alreadyMember = (group.member_npubs || []).includes(inviteeNpub);
      if (!alreadyMember) {
        if (isTowerPgBackendMode()) {
          const { workspaceId, baseUrl, appNpub } = resolveTowerPgWorkspaceContext(this);
          if (!workspaceId || !baseUrl) throw new Error('Flight Deck PG workspace is not connected');
          await createTowerPgWorkspaceMember(this, workspaceId, {
            member_npub: inviteeNpub,
            role: 'member',
            kind: 'human',
          }, { baseUrl, appNpub });
          await addTowerPgWorkspaceGroupMember(this, workspaceId, groupId, {
            member_npub: inviteeNpub,
          }, { baseUrl, appNpub });
          let announcementStatus = null;
          if (typeof this.publishPgOnboardingAnnouncementForGrant === 'function') {
            announcementStatus = await this.publishPgOnboardingAnnouncementForGrant({
              recipientNpub: inviteeNpub,
              grantId: `${workspaceId}:${groupId}:${inviteeNpub}`,
              reason: 'added_to_workspace_or_group',
            });
          }
          this.scheduleGroupsRefresh({ force: true, minIntervalMs: 0 }, 'PG group write');
          this.shareInviteUrl = announcementStatus?.status === 'published'
            ? 'Member added to this PG workspace and onboarding announcement published.'
            : 'Member added to this PG workspace and group. Onboarding announcement needs retry.';
          return;
        }
        await this.addEncryptedGroupMember(groupId, inviteeNpub);
      }

      const workspace = this.currentWorkspace;
      const token = workspace?.connectionToken || buildSuperBasedConnectionToken({
        directHttpsUrl: this.backendUrl,
        serviceNpub: workspace?.serviceNpub || this.connectHostServiceNpub || '',
        towerName: workspace?.towerName || this.superbasedConnectionConfig?.towerName || '',
        towerDescription: workspace?.towerDescription || this.superbasedConnectionConfig?.towerDescription || '',
        workspaceOwnerNpub: this.workspaceOwnerNpub,
        appNpub: workspace?.appNpub || APP_NPUB,
      });

      const origin = typeof window !== 'undefined' ? window.location.origin : '';
      this.shareInviteUrl = `${origin}?token=${encodeURIComponent(token)}`;
    } catch (error) {
      this.shareInviteError = error?.message || 'Failed to generate share link';
    } finally {
      this.shareInvitePending = false;
    }
  },

  async copyShareLink() {
    if (!this.shareInviteUrl) return;
    try {
      await navigator.clipboard.writeText(this.shareInviteUrl);
      this.shareInviteCopied = true;
      setTimeout(() => { this.shareInviteCopied = false; }, 2000);
    } catch {
      this.shareInviteError = 'Failed to copy link';
    }
  },
};

Object.defineProperties(channelsManagerMixin, Object.getOwnPropertyDescriptors(channelMoveMixin));
