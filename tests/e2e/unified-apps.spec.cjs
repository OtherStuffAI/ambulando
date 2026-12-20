const { test, expect } = require("playwright/test");
const {
  serveBuiltFlightDeck,
} = require("./fixtures/serve-built-flightdeck.cjs");
for (const width of [1280, 390])
  test("Personal Apps local lifecycle " + width, async ({ page }) => {
    test.setTimeout(150000);
    const errors = [];
    page.on("pageerror", (e) => {
      if (
        !/Cannot read properties of null .*'(delegate_actor_id|expires_at|app_ids|installation_ids|scope_ids|channel_ids|open_origins|autopilot_origins|activity_publish|app_version|wapp_installation_id|launch_url)'/.test(
          e.message,
        )
      )
        errors.push(e.message);
    });
    await page.setViewportSize({ width, height: 850 });
    await page.route("**/*", (r) =>
      process.env.FLIGHTDECK_TEST_DIST
        ? serveBuiltFlightDeck(r)
        : new URL(r.request().url()).hostname === "127.0.0.1"
          ? r.continue()
          : r.abort(),
    );
    async function open() {
      await page.goto("/");
      await page.waitForFunction(
        () => window.Alpine?.store("chat")?.routeSyncPaused === false,
      );
      await page.evaluate(
        (npub) => {
          const s = window.Alpine.store("chat");
          s.showConnectModal = false;
          s.showWorkspaceBootstrapModal = false;
          s.openConnectModal = () => {};
          s.getTowerSyncService = () => null;
          s.session = {
            npub,
          };
          s.backendUrl = "https://example.invalid";
          s.selectedWorkspaceKey = "fixture";
          s.knownWorkspaces = [
            {
              workspaceKey: "fixture",
              workspaceId: "00000000-0000-4000-8000-000000000001",
              directHttpsUrl: s.backendUrl,
              pgBackendMode: true,
              pgMe: { actor: { npub: s.session.npub, actor_id: "owner" } },
            },
          ];
          s.navSection = "toolbox";
          s.navCollapsed = true;
          s.mobileNavOpen = false;
        },
        require("nostr-tools").nip19.npubEncode("ab".repeat(32)),
      );
    }
    await open();
    const area = page.getByTestId("toolbox-page");
    const button = (name) => area.getByRole("button", { name, exact: true });
    await expect(area).toBeVisible();
    await button("+ Add app").click();
    await button("From link").click();
    await area.getByLabel("Name", { exact: true }).fill("Reading");
    await area.getByLabel("Destination").fill("https://example.org");
    await button("Add").click();
    await expect(area.getByText("Reading", { exact: true })).toBeVisible();
    await open();
    await button("Manage apps").click();
    await button("Edit").click();
    await area.getByLabel("Name", { exact: true }).fill("Reading list");
    await button("Clear thumbnail").click();
    await button("Save").click();
    await expect(area.getByText("Reading list", { exact: true })).toBeVisible();
    await button("Manage apps").click();
    await button("Archive").click();
    await button("Archived").click();
    await button("Restore").click();
    await button("Active").click();
    page.once("dialog", (d) => d.accept());
    await button("Remove").click();
    await expect(area.locator("article")).toHaveCount(0);
    expect(
      await page.evaluate(
        () => window.Alpine.store("chat").library.entries[0].state,
      ),
    ).toBe("removed");
    await button("+ Add app").click();
    await area
      .locator("article")
      .filter({ hasText: "Reading" })
      .getByRole("button", { name: "Add", exact: true })
      .click();
    await expect(area.getByText("Reading list", { exact: true })).toBeVisible();
    await button("+ Add app").click();
    await button("From link").click();
    await area.getByLabel("Name", { exact: true }).fill("Second");
    await area.getByLabel("Destination").fill("https://example.org/other");
    await button("Add").click();
    await button("Manage apps").click();
    const second = area.locator("article").filter({ hasText: "Second" });
    await second.getByRole("button", { name: "Move up" }).click();
    await expect(area.locator("article strong").first()).toHaveText("Second");
    await area.getByRole("searchbox").fill("Reading");
    await expect(area.locator("article")).toHaveCount(1);
    await area.getByText("App details", { exact: true }).click();
    await expect(area.locator("article pre")).toContainText(
      "web:https://example.org/",
    );
    expect(errors).toEqual([]);
  });
