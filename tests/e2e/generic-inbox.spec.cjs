const { test, expect } = require('playwright/test');
const { serveBuiltFlightDeck } = require('./fixtures/serve-built-flightdeck.cjs');
test.use({ serviceWorkers: 'block' });
test('file cards gain generic controls only from the current File row_version in the production bundle', async ({ page }) => {
  await page.route('**/*', route => serveBuiltFlightDeck(route));
  await page.goto('/');
  await page.waitForFunction(() => window.Alpine?.store('chat')?.routeSyncPaused === false);
  const result = await page.evaluate(() => {
    const store = window.Alpine.store('chat');
    const now = new Date().toISOString();
    const id = '00000000-0000-4000-8000-000000000040';
    store.genericInboxState = { ready: true, everGeneric: true };
    store.genericInboxRows = []; store.genericInboxSources = []; store.genericInboxShowDismissed = false;
    const cards = [{ file_record_id: id, file_row_version: 9, inboxKind: 'file', inboxActivityAt: now, name: 'Authorized fixture file' },
      { file_record_id: id, file_row_version: 0, inboxKind: 'file', inboxActivityAt: now, name: 'No current revision' }];
    const inbox = store.projectGenericInboxCards(cards);
    store.genericInboxShowDismissed = true;
    return { count: inbox.length, controls: inbox[0]?.genericInbox?.activityVersion ?? null, bare: inbox[1]?.genericInbox ?? null, dismissedCount: store.projectGenericInboxCards(cards).length };
  });
  expect(result).toEqual({ count: 2, controls: '9', bare: null, dismissedCount: 0 });
});
// Production HTML/bundle, synthetic authorized projections only: no signer or live writes.
test('Home and Deck share source-window/private state and observed command controls', async ({ page }) => {
  await page.route('**/*', route => serveBuiltFlightDeck(route));
  await page.goto('/');
  await page.waitForFunction(() => window.Alpine?.store('chat')?.routeSyncPaused === false);
  await page.evaluate(() => {
    const store = window.Alpine.store('chat');
    const id = '00000000-0000-4000-8000-000000000040';
    const scope = '00000000-0000-4000-8000-000000000030';
    const channel = '00000000-0000-4000-8000-000000000021';
    const now = new Date().toISOString();
    store.session = { npub: 'npub1synthetic' };
    store.pgBackendMode = false;
    store.navSection = 'status';
    store.selectedBoardId = '__all__';
    store.selectedChannelId = null;
    store.pgContextSelectedChannelId = null;
    store.deckInboxEnabled = false;
    store.scopes = [{ record_id: scope, title: 'Scope', level: 'project', record_state: 'active' }];
    store.channels = [{ record_id: channel, scope_id: scope, title: 'Channel', record_state: 'active' }];
    store.tasks = [{ record_id: id, title: 'Shared inbox update', state: 'ready', scope_id: scope, pg_channel_id: channel, activity_version: 9, created_at: now, updated_at: now, record_state: 'active' }];
    store.documents = []; store.messages = [];
    store.genericInboxRows = [{ row: { resource_type: 'task', resource_id: id, viewed_activity_version: '9', inbox_version: 2, inbox_dismissed_activity_version: null, inbox_unread_activity_version: null } }];
    store.genericInboxSources = [{ record_id: `task:${id}`, resource_type: 'task', resource_id: id, scope_id: scope, channel_id: channel, attention_eligible: true, activity_version: '9', attention_activity_version: '9' }];
    store.genericInboxState = { ready: true, everGeneric: true };
    window.__inboxCommands = [];
    store.runGenericInboxCommand = (card, intent) => {
      window.__inboxCommands.push({ ...card.genericInbox, intent });
      const row = { ...store.genericInboxRows[0].row, inbox_version: store.genericInboxRows[0].row.inbox_version + 1 };
      if (intent === 'dismiss') row.inbox_dismissed_activity_version = card.genericInbox.activityVersion;
      if (intent === 'restore') row.inbox_dismissed_activity_version = null;
      if (intent === 'unread') { row.inbox_unread_activity_version = card.genericInbox.activityVersion; row.inbox_dismissed_activity_version = null; }
      if (intent === 'view') row.inbox_unread_activity_version = null;
      store.genericInboxRows = [{ row }];
    };
  });
  const home = page.getByTestId('home-latest-updates');
  await expect(home).toBeVisible();
  await expect(home.getByText('Shared inbox update', { exact: true })).toBeVisible();
  await home.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(home.getByText('Shared inbox update', { exact: true })).toHaveCount(0);
  await home.getByRole('button', { name: 'Show dismissed', exact: true }).click();
  await expect(home.getByText('Shared inbox update', { exact: true })).toBeVisible();
  await home.getByRole('button', { name: 'Mark unread', exact: true }).click();
  await home.getByRole('button', { name: 'Show inbox', exact: true }).click();
  await expect(home.locator('.flightdeck-summary-card-inbox-unread')).toHaveCount(1);
  await page.evaluate(() => { window.Alpine.store('chat').deckInboxEnabled = true; });
  await expect(home).toBeHidden();
  const deck = page.locator('[data-deck-column="inbox"]');
  await expect(deck.getByText('Shared inbox update', { exact: true })).toBeVisible();
  await deck.getByRole('button', { name: 'Mark read', exact: true }).click();
  expect(await page.evaluate(() => window.__inboxCommands.map(command => [command.intent, command.activityVersion, command.observedInboxVersion]))).toEqual([['dismiss','9','2'], ['unread','9','3'], ['view','9','4']]);
  await page.evaluate(() => { window.Alpine.store('chat').genericInboxSources = []; });
  await expect(deck.getByText('Shared inbox update', { exact: true })).toHaveCount(0);
});
