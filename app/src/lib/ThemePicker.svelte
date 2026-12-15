<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import { api } from "./api";
  import { candidateRows, changeRows, reimportKind, refreshListing, updatePreview, type CandidatePackage, type ImportKind, type ThemeListing, type ImportSummary } from "./themeImport";
  import { ThemeSearch } from "./themeSearch.svelte";
  import ThemePackage from "./ThemePackage.svelte";
  import LucideIcon, { type LucideName } from "./LucideIcon.svelte";
  import { modal } from "./modal";
  import { activeCodeThemeSetting, prefs } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";
  import { themeSample, filterThemes, packageInfo, pickerKey, pickerThemes, themeFallback, themeGroup, type PickerTheme } from "./themePicker";
  import { themePreview, themeStore } from "./themeStore.svelte";
  import type { Look } from "./themes";

  let { windowShortcut }: { windowShortcut?: (event: KeyboardEvent) => void } = $props();
  const { confirm, isActive } = useRepoScope();
  let opening = false;
  let destroyed = false;
  // Several repository tabs can be mounted in one webview. Only the caller shows the dialog.
  let sessionId = $state<number>();
  const session = $derived(themePreview.owner && themePreview.session?.sessionId === sessionId ? themePreview.session : null);
  const slot = $derived(session?.slot ?? activeCodeThemeSetting());
  const savedId = $derived(prefs.get(slot));
  const saved = $derived(themeStore.resolve(savedId, themeFallback(slot, savedId)));
  const themes = $derived(pickerThemes(themeStore.entries(), slot));
  let query = $state("");
  let active = $state("");
  let details = $state.raw<PickerTheme>();
  let requested: PickerTheme | undefined;
  let scrollTop = 0;
  let list = $state<HTMLDivElement>();
  let input = $state<HTMLInputElement>();
  export function visible() { return !!session; }

  export async function open() {
    if (confirm.request) return;
    if (session) return focusPage();
    if (opening) return;
    opening = true;
    try {
      if (prefs.saving) await prefs.settleWrites();
      if (destroyed || !isActive() || !await themePreview.begin(activeCodeThemeSetting())) return;
      if (destroyed || !isActive()) return void themePreview.cancel();
      sessionId = themePreview.session!.sessionId;
      reset();
      details = undefined;
      query = "";
      requested = undefined;
      active = saved.id;
      await focusPage();
    } catch (error) {
      confirm.fail(error);
    } finally {
      opening = false;
    }
  }

  onDestroy(() => {
    destroyed = true;
    market.close();
    if (asking) confirm.cancel();
    if (session) void themePreview.cancel();
  });

  async function reveal() {
    await tick();
    list?.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }

  async function focusPage(restore = false) {
    await tick();
    if (details) return panel?.focus();
    if (page === "import") return dialog?.querySelector<HTMLButtonElement>(".item.active")?.focus();
    input?.focus({ preventScroll: true });
    if (restore && list) list.scrollTop = scrollTop;
    else await reveal();
  }

  type Action = { id: ImportKind | "import" | "market"; name: string; icon: LucideName; hint?: string };
  type Page = "list" | Action["id"];
  type Snapshot = { page: Page; query: string; active: string; scroll: number; listing?: ThemeListing };
  const imports: Action[] = [
    { id: "vsix", name: "Install from VSIX…", icon: "box", hint: "VSIX" },
    { id: "file", name: "Import Theme File…", icon: "file-json", hint: "JSON, JSONC" },
    { id: "vscode", name: "Import from VS Code…", icon: "folder-open", hint: "Extensions" },
  ];
  let page = $state<Page>("list");
  let stack: Snapshot[] = [];
  let listing = $state.raw<ThemeListing>();
  let summary = $state.raw<ImportSummary>();
  let replacing = $state.raw<PickerTheme>();
  let confirming = $state(false);
  let waiting = $state(false);
  let error = $state<string>();
  let panel = $state<ThemePackage>();
  let dialog = $state<HTMLDivElement>();
  let selectedLook = $state<Look>();
  const market = new ThemeSearch(api);
  const remote = $derived(page === "market");
  const browse: Action = { id: "market", name: "Browse Additional Color Themes…", icon: "plus" };
  const actions = $derived<Action[]>(page === "list" ? [browse, { id: "import", name: "Import Theme…", icon: "upload" }]
    : page === "import" ? imports : page === "vscode" ? [{ id: "folder", name: "Choose Extensions Folder…", icon: "folder-open" }] : []);
  const title = $derived(details ? confirming ? "Install Theme" : "Theme Details" : page === "list" ? "Color Theme"
    : remote ? "Marketplace Themes" : listing?.title ?? "Import Theme");
  const candidates = $derived(listing ? candidateRows(listing.packages) : []);
  const inferred = $derived(listing?.packages.length === 1 && listing.packages[0].variants[0]?.inferred);
  const rows = $derived(listing || remote ? (remote ? market.rows : candidates).map(t => summary?.entries.find(v => v.variantId === t.variantId && v.packageId === t.packageId) ?? t)
    : page === "list" ? themes : []);
  const results = $derived(remote ? rows : filterThemes(rows, query));
  const picked = $derived(results.find(t => t.id === active));
  const busy = $derived(themePreview.accepting || waiting || (!remote && market.loading));
  const options = $derived([...actions, ...results]);

  $effect(() => {
    if (!session) market.close();
  });

  function search(id: number) {
    requested = summary = error = undefined;
    themePreview.highlight(null);
    market.start(id, query, rows => {
      if (!remote || session?.sessionId !== id) return;
      highlight(rows.find(t => t.id === active) ?? rows[0]);
      void reveal();
    });
  }

  async function reviewLatest(id: number, candidate: PickerTheme, message: string) {
    waiting = true;
    summary = undefined;
    try {
      const replacement = await market.refresh(candidate);
      if (session?.sessionId !== id) return;
      waiting = false;
      if (!replacement) {
        active = "";
        error = "This theme is no longer available. Choose another variant.";
        return;
      }
      await manage(replacement, true);
      if (session?.sessionId === id && details?.id === replacement.id) error = message;
    } catch (problem) {
      if (session?.sessionId === id) error = String(problem);
    } finally {
      if (sessionId === id) waiting = false;
    }
  }

  function reset() {
    market.close();
    stack = [];
    page = "list";
    replacing = listing = summary = error = selectedLook = undefined;
    waiting = confirming = false;
  }

  async function navigate(action: Action, target?: PickerTheme) {
    if (busy || !session) return;
    const id = session.sessionId;
    const snapshot = { page, query, active, listing, scroll: list?.scrollTop ?? 0 };
    error = undefined;
    active = action.id;
    waiting = true;
    try {
      if (action.id === "market") {
        stack.push(snapshot);
        page = "market";
        active = "";
        search(id);
        return;
      }
      const next = action.id === "import" ? undefined : await api.discoverThemes(id, action.id);
      if (session?.sessionId !== id) return;
      if (next === null) {
        active = snapshot.active;
        return;
      }
      stack.push(snapshot);
      replacing = target;
      details = undefined;
      query = "";
      listing = next;
      selectedLook = inferred ? next?.packages[0].variants[0].look : undefined;
      summary = undefined;
      page = action.id;
      active = results[0]?.id ?? actions[0]?.id ?? "";
      waiting = false;
      if (page === "vscode" || page === "import") {
        requested = undefined;
        themePreview.highlight(null);
      } else highlight(results[0]);
    } catch (problem) {
      if (session?.sessionId !== id) return;
      if (action.id === "vscode") {
        // The default location may be inaccessible. Keep the explicit folder picker available.
        stack.push(snapshot);
        listing = { title: "VS Code Extensions", packages: [] };
        page = "vscode";
        active = "folder";
      }
      error = String(problem);
    } finally {
      if (session?.sessionId === id) {
        waiting = false;
        void focusPage();
      }
    }
  }

  function back() {
    if (busy) return;
    error = undefined;
    if (details) {
      if (!remote) market.close();
      details = undefined;
      if (confirming) {
        requested = undefined;
        themePreview.highlight(null);
      }
      confirming = false;
    } else {
      const previous = stack.pop();
      if (!previous) return;
      if (remote) market.close();
      themePreview.highlight(null);
      replacing = requested = summary = selectedLook = undefined;
      ({ page, query, active, listing, scroll: scrollTop } = previous);
    }
    void focusPage(true);
  }

  function highlight(theme?: PickerTheme, action?: Action) {
    if (busy) return;
    error = undefined;
    requested = theme;
    active = theme?.id ?? action?.id ?? "";
    if (!theme || (!listing && !remote)) {
      themePreview.highlight(theme ? { id: theme.id, revision: theme.revision } : null);
      return;
    }
    const { packageId, variantId } = theme;
    const source = listing;
    themePreview.highlight(theme, async (id, sequence, signal) => {
      const prepared = source
        ? await api.prepareThemeImport(id, sequence, packageId, selectedLook)
        : await api.prepareThemePackage(id, sequence, packageId, variantId);
      signal.throwIfAborted();
      if (source) listing = refreshListing(source, prepared);
      selectedLook = prepared.inferred ? prepared.entries[0].look : undefined;
      summary = prepared;
      const entry = prepared.entries.find(t => t.variantId === variantId);
      if (!entry) {
        active = query = "";
        requested = undefined;
        throw Error("The theme source changed. Select a theme again.");
      }
      if (source && !filterThemes([entry], query).length) query = "";
      active = entry.id;
      requested = entry;
      return { id: entry.id, revision: "trial-" + entry.revision };
    });
  }

  async function manage(theme: PickerTheme, install = false) {
    if (busy) return;
    if (theme.id !== requested?.id || themePreview.error) highlight(theme);
    scrollTop = list?.scrollTop ?? 0;
    if (listing || remote) {
      const id = sessionId;
      waiting = true;
      const ready = await themePreview.ready();
      if (id !== sessionId || !session) return;
      waiting = false;
      if (!ready || !picked) return;
      if (install && replacing) return changePackage(replacing, picked.packageId);
      details = picked;
    } else details = theme;
    confirming = install;
    void focusPage();
  }

  async function reimport() {
    if (!details) return;
    const id = reimportKind(details.source);
    if (id) await navigate({ id, name: "Reimport…", icon: "upload" }, details);
  }

  function closePicker() {
    // Invalidate the offer before a late update plan can ask for confirmation.
    if (details && !remote && !pendingChange) market.close();
    void themePreview.cancel();
  }

  async function checkUpdate() {
    if (busy || !session || !details) return;
    const id = session.sessionId;
    error = undefined;
    dialog?.focus();
    await market.checkUpdate(id, details);
    if (session?.sessionId === id && (market.update !== undefined || market.error)) void focusPage();
  }

  let pendingChange = $state<() => void>();
  const asking = $derived(!!pendingChange && confirm.request?.background === pendingChange);
  $effect(() => {
    if (!session && asking) confirm.cancel();
  });

  async function changePackage(target: PickerTheme, candidate?: string | CandidatePackage) {
    if (busy || !session) return;
    const id = session.sessionId;
    waiting = true;
    error = undefined;
    const update = typeof candidate === "object" ? candidate : undefined;
    const current = () => session?.sessionId === id && (!update || market.update === update);
    try {
      if (update) {
        dialog?.focus();
        const preview = updatePreview(update, target);
        themePreview.highlight(preview, async (sessionId, sequence) => {
          const prepared = await api.prepareThemePackage(sessionId, sequence, update.key, preview.variantId);
          const entry = prepared.entries.find(t => t.variantId === preview.variantId && t.look === preview.look);
          if (!entry) throw Error("The theme source changed. Check for updates again.");
          return { id: entry.id, revision: "trial-" + entry.revision };
        });
        if (!await themePreview.ready()) throw themePreview.error ?? "Could not preview the update.";
      }
      // Finish reserving the highlighted row, even when its old payload is missing.
      if (!candidate) await themePreview.ready();
      if (!current()) return;
      let plan = await api.planThemeChange(target.packageId, target.revision, typeof candidate === "object" ? candidate.key : candidate);
      let changed = false;
      while (current()) {
        const old = plan.previous[0];
        const info = packageInfo(old);
        const next = plan.entries[0];
        const button = !next ? "Uninstall" : next.source === "openvsx" ? "Update" : "Reimport";
        const describe = (entry: PickerTheme) => [entry.version || "Unknown version", entry.license || "License not specified"].join(" · ");
        let result: ReturnType<typeof api.applyThemeChange> | undefined;
        pendingChange = () => { result = api.applyThemeChange(plan.planId); };
        const accepted = await confirm.run({
          title: "Do you really want to " + button.toLowerCase() + " “" + info.name + "”?",
          icon: "box", button, danger: !next, always: true, focusCancel: !next || changed || !!plan.replacements.length,
          body: [
            [info.publisher || "Unknown publisher", info.source].join(" · ") + ". ",
            next ? describe(old) + " → " + (packageInfo(next).name === info.name ? "" : packageInfo(next).name + " · ") + describe(next) + ". Replace the installed copy?"
              : "Only the copy in Oxbow will be moved to the Trash.",
          ],
          warning: changed ? { title: "The package or settings changed.", body: ["Review the updated list before continuing."] } : undefined,
          list: changeRows(plan),
          background: pendingChange,
        });
        if (!accepted || !result) {
          if (session?.sessionId === id) {
            if (update) {
              requested = undefined;
              themePreview.highlight(null);
            } else await themePreview.cancel();
          }
          return;
        }
        const { conflict, warning } = await result;
        if (!conflict) {
          const message = (!next ? "Uninstalled " : next.source === "openvsx" ? "Updated " : "Reimported ") + info.name + ".";
          confirm.say(warning ? message + " Could not move the old copy to the Trash. " + warning : message, warning ? "warn" : "done");
          return;
        }
        plan = conflict;
        changed = true;
      }
    } catch (problem) {
      if (!current()) return;
      requested = undefined;
      themePreview.highlight(null);
      if (update) market.close();
      else if (candidate) {
        details = undefined;
        summary = undefined;
      }
      error = String(problem);
    } finally {
      if (sessionId === id) {
        waiting = false;
        pendingChange = undefined;
        if (session && (current() || error)) void focusPage(true);
      }
    }
  }

  async function apply() {
    if (!details || !summary || busy) return;
    const { packageId, variantId } = details;
    const id = sessionId;
    const ok = await themePreview.accept((session, sequence) => api.installTheme(packageId, variantId, session, sequence));
    if (ok || id !== sessionId || !session) return;
    // The failed revision must not be retried without another review.
    const message = themePreview.error;
    const candidate = details;
    back();
    if (message?.includes("source changed")) {
      if (remote) return reviewLatest(session.sessionId, candidate, message);
      await manage(candidate, true);
      if (themePreview.error) return;
    }
    if (id === sessionId && session) error = message;
  }

  function filter(value: string) {
    if (busy) return;
    query = value;
    if (remote && session) search(session.sessionId);
    else highlight(results[0], actions[0]);
    input?.focus();
    void reveal();
  }

  function select(theme: PickerTheme) {
    if (busy) return;
    if (listing || remote) return void manage(theme, true);
    if (theme !== requested) highlight(theme);
    input?.focus();
    void themePreview.accept();
  }

  function keyboard(event: KeyboardEvent & { currentTarget: HTMLDivElement }) {
    if (event.key === "Enter" && event.repeat) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    const actionButton = page === "import" && event.target instanceof HTMLButtonElement && event.target.classList.contains("item");
    const key = pickerKey(event, !!details, event.target === input || actionButton);
    if (key === "Escape") {
      if (details && !confirming && !remote && !busy) back();
      else if (!pendingChange) closePicker();
    } else if (key === "Tab") {
      const items = [...event.currentTarget.querySelectorAll<HTMLElement>("input, button:enabled")].filter(el => el.tabIndex >= 0);
      const at = items.indexOf(document.activeElement as HTMLElement);
      items[(at + (event.shiftKey ? -1 : 1) + items.length) % items.length]?.focus();
    } else if (key === "ArrowUp" || key === "ArrowDown") {
      const index = options.findIndex(item => item.id === active);
      const next = options[index + (key === "ArrowUp" ? -1 : 1)];
      if (next) {
        if ("icon" in next) highlight(undefined, next);
        else highlight(next);
      } else if (remote && key === "ArrowDown" && !market.error) void market.more();
      void focusPage();
    } else if (key === "Enter") {
      const action = actions.find(item => item.id === active);
      if (action) void navigate(action);
      else if (picked) select(picked);
    } else if (key === "window" && isActive()) {
      windowShortcut?.(event);
    }
  }
</script>

{#snippet chip(theme: PickerTheme)}
  {@const loaded = themeStore.active}
  {@const palette = loaded?.theme.id === theme.id ? loaded.theme.palette : themeSample(theme)}
  <span class="swatch" aria-hidden="true" style:background={palette.bg}>
    <i style:background={palette.kw}></i><i style:background={palette.fn}></i><i style:background={palette.str}></i>
  </span>
{/snippet}

{#if session}
  <button class="catcher" aria-label="Dismiss theme picker" tabindex="-1" onmousedown={e => e.preventDefault()} onclick={closePicker}></button>
  <div bind:this={dialog} class="picker" class:asking inert={asking} class:package={details} use:modal role="dialog" tabindex="-1" aria-modal="true"
    aria-label={title} onkeydowncapture={keyboard}
    onmousedown={event => { if (event.target !== input) event.preventDefault(); }}>
    <div class="top">
      {#if details || page !== "list"}
        <button class="glyph back" disabled={busy} title="Back" aria-label="Back" onclick={back}><LucideIcon name="arrow-left" size={16} /></button>
      {/if}
      <strong>{title}</strong>
      {#if remote && !details}<span class="provider"><LucideIcon name="globe" size={12} />Open VSX</span>{/if}
      <button class="glyph exit" disabled={themePreview.accepting && confirming} title="Close (Esc)" aria-label="Close" onclick={closePicker}><LucideIcon name="x" size={15} /></button>
    </div>
    {#if details}
      <ThemePackage bind:this={panel} theme={details} {slot} {summary} {confirming} {chip} {busy} error={error ?? (!remote ? market.error : undefined)} saved={saved.id}
        {checkUpdate} checking={!remote && market.loading} offer={market.update}
        update={() => details && market.update && changePackage(details, market.update)}
        variants={summary?.entries ?? themes.filter(t => t.packageId === details?.packageId && t.source === details?.source)}
        {back} {apply} {reimport} replacing={!!replacing} uninstall={() => details && changePackage(details)}
        confirm={() => {
          if (replacing && details) void changePackage(replacing, details.packageId);
          else { confirming = true; void focusPage(); }
        }} cancel={() => themePreview.cancel()} />
    {:else}
      {#if page !== "import"}
        <div class="filter">
          <div class="search-control">
            <LucideIcon name="search" size={13} />
            <input bind:this={input} value={query} readonly={busy} oninput={event => filter(event.currentTarget.value)}
              placeholder={remote ? "Search more themes by name or publisher" : listing ? "Filter themes" : "Search themes by name or publisher"} aria-label="Search themes" role="combobox"
              aria-expanded="true" aria-autocomplete="list" aria-controls="theme-options"
              aria-activedescendant={picked || actions.some(a => a.id === active) ? "pick-" + active : undefined} autocomplete="off" spellcheck="false" />
            {#if query}
              <button class="clear" title="Clear search" aria-label="Clear search" onclick={() => filter("")}><LucideIcon name="x" size={13} /></button>
            {/if}
          </div>
        </div>
      {/if}
      {#if actions.length}
        <div class="actions" class:imports={page === "import"}>
          {#each actions as action (action.id)}
            <button class="item" tabindex={page === "import" ? 0 : -1} id={"pick-" + action.id} class:active={active === action.id}
              onmousemove={e => { if (active !== action.id && (e.movementX || e.movementY)) highlight(undefined, action); }}
              onfocus={() => { if (page === "import" && active !== action.id) highlight(undefined, action); }}
              onclick={() => navigate(action)}>
              <LucideIcon name={action.icon} size={15} />{action.name}
              <span class="hint">{action.hint ?? ""}</span><LucideIcon name="chevron-right" size={12} />
            </button>
          {/each}
        </div>
      {/if}
      {#if inferred}
        <div class="base">Inferred base
          {#each ["light", "dark"] as look}
            <button class="button small" aria-pressed={selectedLook === look} disabled={busy || selectedLook === look}
              onclick={() => { selectedLook = look as Look; highlight(candidates[0]); }}>{look === "dark" ? "Dark" : "Light"}</button>
          {/each}
        </div>
      {/if}
      {#if page !== "import"}
        <div class="options" id="theme-options" role="listbox" aria-label={title} bind:this={list}>
          {#each results as theme, i (theme.id)}
            {@const info = packageInfo(theme)}
            {#if page === "list" && (!i || themeGroup(results[i - 1]) !== themeGroup(theme))}
              <div class="group">{themeGroup(theme)}</div>
            {/if}
            <div class="lineup" class:active={theme === picked}>
              <button class="item" id={"pick-" + theme.id} role="option" aria-selected={theme === picked} aria-current={saved.id === theme.id} tabindex="-1"
                title={[theme.name, info.name, info.publisher, info.source, theme.version].filter(Boolean).join(" · ")}
                onmousemove={e => { if (theme !== picked && (e.movementX || e.movementY)) highlight(theme); }}
                onclick={() => select(theme)}>
                {@render chip(theme)}
                <span class="name">{theme.name}</span>
                <span class="hint">{theme.source === "builtin" ? "" : remote ? [info.name, info.publisher].filter(Boolean).join(" · ") : [listing ? info.name : "", info.publisher || (listing ? "" : info.name), info.source, theme.version].filter(Boolean).join(" · ")}</span>
                {#if saved.id === theme.id}<span class="tick" aria-label="Current theme"><LucideIcon name="check" size={15} /></span>{/if}
              </button>
              <button class="glyph gear" title={"Manage " + theme.name} aria-label={"Manage " + theme.name}
                tabindex={theme === picked ? 0 : -1} onclick={() => manage(theme)}><LucideIcon name="settings" size={14} /></button>
            </div>
          {:else}
            <div class="blank" role="status">
              {#if remote && market.loading}<span class="spin"></span>Searching for themes…
              {:else if remote && market.error}<LucideIcon name="cloud-off" size={20} />{market.error}
              {:else}
                <LucideIcon name="search" size={18} />{query ? "No matching themes" : "No themes found"}
                {#if page === "list"}<button class="button small" onclick={() => navigate(browse)}>Search Open VSX</button>{/if}
              {/if}
            </div>
          {/each}
          {#if remote && market.next !== null && (!market.loading || results.length)}
            <div class="more">
              {#if market.error && results.length}<span role="alert">{market.error}</span>{/if}
              <button class="button small" disabled={market.loading} onclick={() => { input?.focus(); void market.more(); }}>
                {market.loading ? "Searching…" : market.error ? "Retry" : "Load More"}
              </button>
            </div>
          {/if}
        </div>
      {/if}
      <div class="foot">
        <span class="state" role="status">
          {#if error || themePreview.error}{error || themePreview.error}
          {:else if waiting || themePreview.loading}<span class="spin"></span>Loading preview…
          {:else if remote}{results.length} {results.length === 1 ? "theme" : "themes"}{market.failed ? " · " + market.failed + " unavailable" : ""}
          {:else if replacing}Reimport {packageInfo(replacing).name}
          {:else if page !== "list"}Local import
          {:else if slot === "oxbow.theme.manual"}Manual selection
          {:else}For {slot === "oxbow.theme.dark" ? "dark" : "light"} mode{/if}
        </span>
        {#if remote && picked && (themePreview.error || error)}
          <button class="button small" disabled={busy} onclick={() => { input?.focus(); highlight(picked); }}>Retry</button>
        {/if}
        <span class="grow"></span><span class="key"><kbd>↑</kbd><kbd>↓</kbd>{page === "import" ? "Navigate" : "Preview"}</span>
        <span class="key"><kbd>↵</kbd>{remote ? "Install" : "Select"}</span><span class="key"><kbd>Esc</kbd>Cancel</span>
      </div>
    {/if}
  </div>
{/if}

<style>
  .catcher { position: fixed; inset: 0; z-index: 39; background: rgba(0,0,0, .08); width: 100%; height: 100%; }
  .picker {
    position: fixed; z-index: 41; top: clamp(12px,7vh,64px); left: 50%; transform: translateX(-50%);
    display: flex; flex-direction: column; width: min(600px,calc(100% - 32px)); max-height: min(520px,66%,calc(100% - 30px));
    border-radius: var(--radius-xl); background: var(--sheet); color: var(--text); border: .5px solid var(--glass-border);
    overflow: hidden; box-shadow: var(--shadow-sheet); backdrop-filter: blur(30px) saturate(1.8); -webkit-backdrop-filter: blur(30px) saturate(1.8)
  }
  .picker.asking { display: none; }
  .picker.package { top: 12%; width: min(418px,calc(100% - 32px)); max-height: 80%; }
  .picker :is(.top, .foot, .item, .glyph, .lineup, .key, .state, .base) { display: flex; align-items: center; }
  .picker .grow { flex: 1; }
  .picker :is(.top, .filter, .foot, .actions) { flex: none; }
  .picker .top { justify-content: center; height: 36px; position: relative; gap: 8px; background: var(--field); }
  .picker strong { font-weight: 600; }
  .picker .glyph { justify-content: center; width: 24px; height: 24px; color: var(--icon); border-radius: var(--radius-m); flex: none; }
  .picker .glyph:hover { background: var(--hover-wash); color: var(--text); }
  .picker .exit, .picker .back { position: absolute; top: 6px; }
  .picker .exit { right: 8px; }
  .picker .back { left: 8px; }
  .picker .actions { padding: 0 6px 6px; border-bottom: 1px solid var(--sep); }
  .picker .actions.imports { padding-top: 6px; border: 0; }
  .picker .actions :global(svg:first-child) { margin: 0 2px; }
  .picker .top strong { max-width: calc(100% - 72px); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  .picker .base { gap: 8px; padding: 4px 12px; color: var(--text2); font-size: var(--text-small); }
  .picker .filter { padding: 10px 12px 6px; }
  .picker .search-control { width: 100%; height: 28px; }
  .actions .item, .lineup .item { border-radius: var(--radius-m); text-align: left; height: 30px; width: 100%; min-width: 0; padding: 0 10px; gap: 9px; }
  .actions :global(svg), .lineup :global(svg) { color: var(--icon); flex-shrink: 0; }
  .actions .item.active, .picker .lineup.active { background: var(--side-sel); }
  .picker .lineup { border-radius: var(--radius-m); padding-right: 4px; }
  .picker .options { overflow: auto; min-height: 0; position: relative; padding: 4px 6px 6px; overscroll-behavior: contain; }
  .picker .provider, .picker .more { display: flex; align-items: center; gap: 4px; color: var(--text2); font-size: var(--text-small); }
  .picker .more { justify-content: center; padding: 6px; }
  .picker .group { padding: 8px 10px 4px; font-size: var(--text-caption); font-weight: 600; color: var(--text2); }
  .picker .name, .picker .hint { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .picker .name { flex-shrink: 0; max-width: 70%; }
  .picker .hint { flex: 1; font-weight: 400; color: var(--text2); font-size: var(--text-small); }
  .picker .gear { opacity: 0; }
  .picker .lineup:is(.active,:hover,:focus-within) .gear, .picker .gear:focus-visible { opacity: 1; }
  .picker .tick { display: flex; margin-right: 2px; }
  .picker .tick :global(svg) { color: var(--accent-text); }
  .picker .swatch { flex: none; width: 19px; height: 17px; border-radius: 4px; box-shadow: inset 0 0 0 1px color-mix(in srgb,var(--text) 19%,transparent); display: flex; flex-direction: column; justify-content: center; gap: 1.5px; padding: 0 4px; }
  .picker .swatch i { width: 90%; height: 1.7px; border-radius: 3px; }
  .picker .swatch i:nth-child(2) { width: 60%; margin-left: 2px; }
  .picker .swatch i:last-child { width: 75%; }
  .picker .foot { border-top: 1px solid var(--sep); min-height: 34px; padding: 0 14px; gap: 13px; font-size: var(--text-caption); color: var(--text2); }
  .picker .key { gap: 3px; flex: none; }
  .picker .state { gap: 5px; overflow-wrap: anywhere; max-height: 64px; overflow: auto; }
  .picker kbd { font-family: var(--font); font-size: var(--text-caption); min-width: 16px; text-align: center; padding: 1px 3px; border-radius: var(--radius-s); background: var(--field); border: .5px solid var(--sep); }
  .picker .blank { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 9px; min-height: 120px; color: var(--text2); }
  .picker .spin { display: inline-block; width: 13px; height: 13px; border: 1.5px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: waiting .8s linear infinite; }
  @keyframes waiting { to { transform: rotate(360deg); } }
  @media (max-width: 500px) {
    .picker, .picker.package { width: calc(100% - 16px); }
    .picker .foot { gap: 6px; padding: 0 8px; }
    .picker .state { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .picker .name { max-width: 68%; }
    .picker .hint { font-size: var(--text-caption); }
    .picker .item { gap: 6px; padding: 0 7px; }
  }
  @media (max-width: 370px) { .picker .key:last-child { display: none; } .picker .top { gap: 5px; } }
  @media (max-height: 900px) { .picker { max-height: min(480px,59%); } }
  @media (max-height: 730px) { .picker { max-height: 50%; top: 16px; } .picker.package { max-height: calc(100% - 64px); top: 16px; } }
  @media (max-height: 520px) { .picker { max-height: calc(100% - 64px); } }
</style>
