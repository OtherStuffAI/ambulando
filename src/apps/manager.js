import { installSite, reservedSite, siteBytes } from "./nsite.js";
import { liveQuery } from "dexie";
import { appsDb, applyLibrary, empty } from "./store.js";
import { appScope, syncApps } from "./sync.js";
import {
  offerScope,
  syncOffers,
  marketplace,
  installRelease,
  launchRelease,
  staticHtml,
} from "./catalogue-sync.js";
import { check, definition, migrate, equal } from "./model.js";
import { uploadWappImage } from "../wapp-image-upload.js";

const copy = (x) => JSON.parse(JSON.stringify(x));
const label = (e) => ({ ...e.definition, ...e.overrides });
function link(value) {
  const u = new URL(value.trim());
  check(
    u.protocol === "https:" &&
      !u.username &&
      !u.password &&
      !/(?:nsec1|(?:^|[?&#])(?:key|auth|token|access_token|password|secret|signature|x-amz-signature)=)/i.test(
        decodeURIComponent(u.href),
      ),
    "Use a public HTTPS address without credentials or secret links.",
  );
  return u.href;
}
function make(kind, ref, name, description = "", thumbnail_url = null) {
  return definition({
    kind,
    ref,
    id: kind + ":" + ref,
    name,
    description,
    thumbnail_url,
    publisher: null,
    version: null,
    permissions: [],
  });
}
export function legacyApps(store, skipped = []) {
  const ws = store.currentWorkspace?.workspaceId;
  if (!ws || !store.appPlacementPartition) return [];
  const list = [...store.toolboxApps];
  for (const row of store.wapps || []) {
    if (
      row.pg_record_type === "personal_wapp" &&
      row.pg_workspace_id === ws &&
      store.currentPgActorId &&
      (row.owner_actor_id || row.pg_owner_actor_id) ===
        store.currentPgActorId &&
      (row.record_state === "archived" || row.status === "archived") &&
      row.record_state !== "deleted"
    )
      list.push({
        ...row,
        placementId: "wapp:" + row.record_id,
        appType: "WApp",
        archived: true,
      });
  }
  return list.flatMap((source, i) => {
    try {
      const p = store.appPlacement(source),
        id = source.placementId;
      const builtin = {
        "napplet:workspace-report": "workspace-report",
        "napplet:daily-tracker": "daily-metrics",
      }[id];
      const kind = builtin
        ? "builtin"
        : source.codeFileId
          ? "file"
          : source.appType === "WApp"
            ? "wapp"
            : "napplet";
      if (source.agent_id || source.agent_npub || source.generated_by_agent)
        return [];
      if (kind === "wapp") {
        check(source.pg_workspace_id === ws);
        link(source.launch_url);
        check(!reservedSite(source.launch_url));
      }
      const ref =
        builtin ||
        ws +
          "/" +
          (source.codeFileId ||
            source.nappletId ||
            source.record_id ||
            source.orgDataView?.replace(":", "-"));
      const d = make(kind, ref, source.title, source.description || "");
      const overrides = {};
      if (p.displayTitle) overrides.name = p.displayTitle;
      const icon = p.iconUrl ?? source.icon_url;
      if (icon) overrides.thumbnail_url = link(icon);
      else if (p.iconUrl === "") overrides.thumbnail_url = null;
      // appPlacement() defaults to shown. Only persisted choices count.
      // Reordering also creates position-only records for every sibling.
      const stored =
        store.appPlacementPreferences?.[store.appPlacementPartition]?.[id];
      const restricted = p.visibility && p.visibility !== "everywhere";
      let intent = "review";
      if (!restricted) {
        if (kind === "wapp" || kind === "file") intent = "explicit";
        else if (builtin) {
          if (typeof stored === "boolean" || stored?.shown === false)
            intent = "explicit";
          else if (
            !stored ||
            Object.keys(stored).every((k) => k === "position")
          )
            intent = "default";
        }
      }
      return [
        {
          source,
          intent,
          entry: {
            definition: d,
            overrides,
            state: p.shown === false || source.archived ? "archived" : "active",
            order: i,
          },
        },
      ];
    } catch {
      skipped.push(source.placementId);
      return [];
    }
  });
}
export const appsMixin = {
  appPlacementsReady: false,
  appsRow: null,
  appsError: "",
  appsNotice: "",
  appsTab: "Apps",
  appsSearch: "",
  appDraft: null,

  offerToken: "",
  offerRow: null,
  appReleases: [],
  releaseHtml: "",
  uploadingIcon: false,
  get library() {
    const scope = appScope(this);
    return this.appsRow?.scope === scope ? this.appsRow : empty(scope);
  },
  get workspaceOffers() {
    return this.offerRow?.token === this.offerToken &&
      this.offerRow.scope === offerScope(this)
      ? this.offerRow
      : null;
  },
  get legacyReviewCount() {
    const skipped = [];
    legacyApps(this, skipped);
    return skipped.length;
  },
  get appSources() {
    return legacyApps(this);
  },
  get appCards() {
    if (!this.library.entries.length) return [];
    const sources = this.appSources;
    return this.library.entries.map((e) => {
      const d = label(e),
        source = sources.find((s) => s.entry.definition.id === d.id)?.source;
      const external = ["web", "nsite"].includes(d.kind);
      return {
        ...source,
        entry: e,
        display: d,
        placementId: source?.placementId || d.id,
        title: d.name,
        description: d.description,
        icon_url:
          d.thumbnail_url && !reservedSite(d.thumbnail_url)
            ? d.thumbnail_url
            : null,
        launch_url: external ? d.destination || d.ref : source?.launch_url,
        available: !!source || external || d.kind === "github",
        unavailableReason:
          d.id === "builtin:goals"
            ? "Goals is not available in the web client. Your library entry is preserved."
            : "Open the source workspace or reconnect this app first.",
      };
    });
  },
  get activeLibraryApps() {
    return this.appCards.filter((c) => c.entry.state === "active");
  },
  get filteredCards() {
    return this.appCards.filter(
      (c) =>
        c.entry.state ===
          (this.appsTab === "Archived" ? "archived" : "active") &&
        this.appMatches(c.display),
    );
  },
  appMatches(d) {
    return [d.name, d.description]
      .join(" ")
      .toLowerCase()
      .includes(this.appsSearch.trim().toLowerCase());
  },
  get availableApps() {
    const tab = this.appsTab;
    const items =
      tab === "Workspace"
        ? this.workspaceOffers?.items || []
        : this.appSources
            .filter(
              (s) =>
                (s.entry.definition.kind === "file") === (tab === "From file"),
            )
            .map((s) => {
              const existing = this.library.entries.find(
                (e) => e.definition.id === s.entry.definition.id,
              );
              return {
                ...s.entry,
                review:
                  s.intent === "review" ||
                  !!(
                    existing &&
                    existing.state !== "removed" &&
                    (!equal(existing.definition, s.entry.definition) ||
                      !equal(existing.overrides, s.entry.overrides))
                  ),
              };
            });
    if (tab === "Explore") {
      items.push(...this.appReleases);
      for (const e of this.library.entries)
        if (
          e.state === "removed" &&
          ["web", "nsite"].includes(e.definition.kind)
        )
          items.push({ ...e, review: true });
    }
    return items.filter(
      (x, i) =>
        items.findIndex(
          (y) =>
            y.definition.id === x.definition.id &&
            y.definition.version === x.definition.version,
        ) === i && this.appMatches(x.definition),
    );
  },
  initLibrary(effect) {
    let sub, offers, previous;
    effect(() => {
      const scope = appScope(this),
        context = offerScope(this);
      if (context === previous) return;
      previous = context;
      sub?.unsubscribe();
      offers?.unsubscribe();
      this.appsRow = null;
      this.offerRow = null;
      this.offerToken = "";
      this.appsError = "";
      this.appsPage("Apps");
      if (!scope) return;
      sub = liveQuery(
        async () => (await appsDb.libraries.get(scope)) || empty(scope),
      ).subscribe(
        (row) => {
          if (context === previous) this.appsRow = row;
        },
        (error) => {
          this.appsNotice = error.message;
        },
      );
      offers = liveQuery(() => appsDb.catalogues.get(context)).subscribe(
        (row) => {
          if (context === previous) this.offerRow = row;
        },
      );
    });
    effect(() => {
      const row = this.library;
      if (!row.ready || row.conflict || !this.appPlacementsReady) return;
      const candidates = this.appSources.map(({ intent, entry }) => ({
        intent,
        entry: copy(entry),
      }));
      const result = migrate(copy(row.entries), candidates);
      if (result.entries.length > row.entries.length)
        void this.writeLibrary(result.entries);
    });
    void marketplace()
      .then((items) => {
        this.appReleases = items;
      })
      .catch(() => {
        this.appsNotice = "Marketplace unavailable.";
      });
  },
  appsPage(tab) {
    this.appsTab = tab;
    this.appsSearch = "";
    this.appDraft = null;

    this.releaseHtml = "";
    this.appsNotice = "";
    if (tab === "Workspace") void this.refreshOffers();
    else this.offerToken = "";
    if (tab === "From link") this.editLibraryApp();
  },
  async refreshOffers(change) {
    const ctx = offerScope(this);
    try {
      if (change) await syncOffers(this, change);
      if (ctx === offerScope(this)) await syncOffers(this);
    } catch {
      if (ctx === offerScope(this)) {
        this.offerToken = "";
        if (change) await syncOffers(this).catch(() => {});
        this.appsNotice =
          "Workspace offers unavailable or changed. Refresh to review.";
      }
    }
  },
  curateOffer(item, remove = false) {
    try {
      const d = remove
        ? null
        : JSON.parse(
            prompt(
              "Public app definition for workspace members. Do not include private data.",
              JSON.stringify(
                item?.definition ||
                  make("web", "https://example.org/", "Example"),
              ),
            ) || "null",
          );
      if (!remove && !d) return;
      if (d) {
        definition(d);
        if (["web", "nsite"].includes(d.kind)) link(d.ref);
        if (d.thumbnail_url) link(d.thumbnail_url);
      }
      if (
        confirm(
          remove
            ? "Withdraw this offer? Personal libraries are unchanged."
            : "Share this definition with workspace members?",
        )
      )
        void this.refreshOffers({
          id: item?.id,
          revision: item?.revision,
          definition: d,
        });
    } catch {
      this.appsNotice = "Invalid offer definition.";
    }
  },
  async writeLibrary(entries, resolve, stamp = this.library.stamp) {
    const scope = appScope(this);
    try {
      check(
        scope && this.appsRow?.scope === scope,
        "Sign in to your personal account first.",
      );
      await applyLibrary({ scope, entries: copy(entries), resolve, stamp });
      if (scope === appScope(this)) {
        this.appsNotice = "";
        void syncApps(this).catch(() => {});
      }
      return true;
    } catch (error) {
      this.appsNotice = error.message;
      return false;
    }
  },
  async changeApp(e, action) {
    const entries = copy(this.library.entries),
      idx = entries.findIndex((x) => x.definition.id === e.definition.id);
    if (idx < 0) return;
    if (
      action === "removed" &&
      !confirm("Remove from your library? The app and its data will be kept.")
    )
      return;
    if (typeof action === "number") {
      const active = entries.filter((x) => x.state === "active"),
        target = active[active.indexOf(entries[idx]) + action];
      if (!target) return;
      const j = entries.indexOf(target);
      [entries[idx], entries[j]] = [target, entries[idx]];
      entries.forEach((x, i) => (x.order = i));
    } else entries[idx].state = action;
    await this.writeLibrary(entries);
  },
  async addLibraryApp(item) {
    const ctx = offerScope(this),
      row = this.library,
      d = copy(item.definition);
    try {
      definition(d);
      if (this.appsTab === "Workspace")
        check(
          (await syncOffers(this)).items.some((x) => equal(x, item)),
          "Refresh workspace offers first.",
        );
      const entries = copy(row.entries),
        old = entries.find((x) => x.definition.id === d.id);
      if (ctx !== offerScope(this)) return;
      if (d.kind === "github") await installRelease(this, d);
      else if (d.permissions.length)
        throw Error("Unsupported app permissions.");
      if (ctx !== offerScope(this)) return;
      if (old) {
        if (
          item.review &&
          item.overrides &&
          !equal(item.overrides, old.overrides) &&
          confirm(
            "Use the local title and thumbnail instead of synced customizations?",
          )
        )
          old.overrides = copy(item.overrides);
        if (
          d.kind !== "github" &&
          !equal(old.definition, d) &&
          confirm("Update the app definition and retain your personal changes?")
        )
          old.definition = d;
        old.state = "active";
        if (d.kind === "github") old.definition = d;
      } else
        entries.push({
          definition: d,
          overrides: copy(item.overrides || {}),
          state: "active",
          order: (entries.at(-1)?.order ?? -1) + 1,
        });
      if (await this.writeLibrary(entries, null, row.stamp))
        this.appsPage("Apps");
    } catch (error) {
      this.appsNotice = error.message;
    }
  },
  editLibraryApp(e) {
    const d = e ? label(e) : {};
    this.appDraft = {
      manifest: "",
      id: d.id,
      kind: d.kind || "web",
      name: d.name || "",
      description: d.description || "",
      thumbnail: d.thumbnail_url || "",
      inherit: !Object.hasOwn(e?.overrides || {}, "thumbnail_url"),
      destination: d.destination || d.ref || "",
      stamp: this.library.stamp,
    };
  },
  async uploadLibraryIcon(file) {
    const draft = this.appDraft;
    if (
      !file ||
      !confirm(
        "Upload this image publicly to Primal Blossom? Only select a public image.",
      )
    )
      return;
    this.uploadingIcon = true;
    try {
      const url = await uploadWappImage(file);
      if (this.appDraft === draft) {
        draft.thumbnail = url;
        draft.inherit = false;
      }
    } catch (error) {
      this.appsNotice = error.message;
    } finally {
      this.uploadingIcon = false;
    }
  },
  async saveLibraryApp() {
    try {
      const a = this.appDraft,
        entries = copy(this.library.entries);
      const old = entries.find((e) => e.definition.id === a.id);
      const name = a.name.trim(),
        thumb = a.thumbnail.trim() ? link(a.thumbnail) : null;
      let publisher = old?.definition.publisher;
      if (
        a.kind === "nsite" &&
        (!old ||
          a.manifest.trim() ||
          (link(a.destination) !== label(old).destination &&
            link(a.destination) !== old.definition.ref))
      ) {
        publisher = await installSite(
          this,
          link(a.destination),
          a.manifest,
          publisher,
        );
        if (this.appDraft !== a) return;
      }
      if (!old) {
        const d = make(a.kind, link(a.destination), name, a.description, thumb);
        check(
          !entries.some((x) => x.definition.id === d.id),
          "Already known. Restore or re-add from Explore.",
        );
        if (a.kind === "nsite") d.publisher = publisher;
        else
          check(
            !reservedSite(d.ref),
            "Choose Public NSite for an .ambulando address.",
          );
        entries.push({
          definition: d,
          state: "active",
          order: (entries.at(-1)?.order ?? -1) + 1,
          overrides: {},
        });
      } else {
        const d = old.definition,
          o = {};
        if (a.kind === "nsite" && publisher) d.publisher = publisher;
        if (name !== d.name) o.name = name;
        if (a.description !== d.description) o.description = a.description;
        if (!a.inherit) o.thumbnail_url = thumb;
        if (["web", "nsite"].includes(d.kind) && link(a.destination) !== d.ref)
          o.destination = link(a.destination);
        old.overrides = o;
      }
      if (await this.writeLibrary(entries, null, a.stamp))
        this.appsPage("Apps");
    } catch (error) {
      this.appsNotice = error.message;
    }
  },
  async runLibraryApp(card) {
    try {
      const ctx = offerScope(this),
        d = card.entry.definition;
      check(
        this.activeLibraryApps.some(
          (current) =>
            equal(current.entry, card.entry) &&
            current.available &&
            current.launch_url === card.launch_url,
        ),
        card.unavailableReason,
      );
      check(!d.permissions.length, "Unsupported app permissions.");
      if (d.kind === "github" || d.kind === "nsite") {
        const html =
          d.kind === "nsite"
            ? staticHtml(
                await siteBytes(appScope(this), card.launch_url, d.publisher),
              )
            : await launchRelease(appScope(this), d);
        if (ctx === offerScope(this)) {
          this.navigateTo("toolbox");
          this.releaseHtml = html;
        }
      } else if (card.launch_url) {
        check(
          !reservedSite(card.launch_url),
          "Verify this NSite from Add app first.",
        );
        this.openPersonalWapp({ ...card, launch_url: link(card.launch_url) });
      } else this.openApp(card);
    } catch (error) {
      this.navigateTo("toolbox");
      this.appsNotice = error.message;
    }
  },
};
