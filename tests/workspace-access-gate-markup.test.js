import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const gate = html.slice(html.indexOf('class="modal workspace-access-modal"'), html.indexOf('$store.chat.showWorkspaceBootstrapModal'));
const count = (text, needle) => text.split(needle).length - 1;

describe('workspace access gate markup', () => {
  it('lists workspaces as choices bound to their exact workspace UUID', () => {
    expect(count(html, 'data-testid="workspace-access-choice"')).toBe(1);
    expect(gate).toContain(':data-workspace-id="workspace.workspaceId || \'\'"');
    expect(gate).toContain('@click="$store.chat.chooseWorkspaceAccessGateWorkspace(workspace.workspaceId)"');
    expect(gate).toContain(':aria-pressed="($store.chat.workspaceAccessGateSelectedId === workspace.workspaceId).toString()"');
  });

  it('Continue needs a target and both steps offer the Connect escape', () => {
    expect(count(html, 'data-testid="workspace-access-continue"')).toBe(1);
    expect(gate).toContain(':disabled="$store.chat.workspaceAccessGateBusy || !$store.chat.workspaceAccessGateTarget()"');
    expect(count(html, 'data-testid="workspace-access-connect"')).toBe(1);
    expect(count(html, 'data-testid="workspace-access-error-connect"')).toBe(1);
    expect(count(gate, '@click="$store.chat.openConnectFromWorkspaceAccessGate()"')).toBe(2);
  });
});
