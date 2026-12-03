// Observable completion of the startup workspace phase: the shell init's remote
// workspace list, restored re-selection and bootstrap, or the same steps in an
// interactive login. Re-selecting a workspace bumps the selection generation,
// which (correctly) aborts any Tower load captured under the earlier one, so
// actions that start a full sync wait until this phase has settled.
//
// `settled` means the phase finished, not that it succeeded: `outcome` records
// how it ended and never says anything about encryption keys.

export const WORKSPACE_STARTUP_IDLE = Object.freeze({
  state: 'idle',
  outcome: '',
  phase: '',
  token: 0,
  sessionNpub: '',
  workspaceKey: '',
  workspaceId: '',
  generation: 0,
});

export function beginWorkspaceStartup(store, phase) {
  const token = (store._workspaceStartupToken || 0) + 1;
  store._workspaceStartupToken = token;
  store.workspaceStartup = { ...WORKSPACE_STARTUP_IDLE, state: 'pending', phase, token };
  return token;
}

export function workspaceStartupOutcome(store) {
  if (!store.session?.npub) return 'signed-out';
  if (store.showWorkspaceAccessGate) return 'access-gate';
  const workspaceKey = store.currentWorkspaceKey || '';
  if (!store.selectedWorkspaceKey) return 'no-workspace';
  if (workspaceKey && store.selectedWorkspaceKey === workspaceKey && store.localWorkspaceCoreLoadedForKey === workspaceKey) {
    return 'workspace-loaded';
  }
  return 'workspace-unavailable';
}

/**
 * Settles the phase identified by `token`. A completion from a superseded phase
 * (a later init or login, or a logout) is ignored, so it can never mark a newer
 * context ready. Returns whether this call settled the current phase.
 */
export function settleWorkspaceStartup(store, token, outcome = workspaceStartupOutcome(store)) {
  if (!ownsWorkspaceStartup(store, token) || store.workspaceStartup?.state !== 'pending') return false;
  store.workspaceStartup = {
    state: 'settled',
    outcome,
    phase: store.workspaceStartup.phase,
    token,
    sessionNpub: store.session?.npub || '',
    workspaceKey: store.currentWorkspaceKey || '',
    workspaceId: store.currentWorkspace?.workspaceId || '',
    generation: store._workspaceSelectionGeneration || 0,
  };
  return true;
}

/** Whether `token` still owns the startup phase: no later init or login, and no logout, has superseded it. */
export function ownsWorkspaceStartup(store, token) {
  return Boolean(token) && store._workspaceStartupToken === token;
}

export function resetWorkspaceStartup(store) {
  store._workspaceStartupToken = (store._workspaceStartupToken || 0) + 1;
  store.workspaceStartup = { ...WORKSPACE_STARTUP_IDLE };
}

export function isWorkspaceStartupPending(store) {
  return store.workspaceStartup?.state === 'pending';
}
