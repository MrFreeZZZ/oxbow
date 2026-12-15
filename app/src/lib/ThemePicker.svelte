<script lang="ts">
  import { onDestroy, tick } from "svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { modal } from "./modal";
  import { activeCodeThemeSetting, prefs } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";
  import { adjacentTheme, filterThemes, packageInfo, pickerKey, pickerThemes, themeFallback, themeGroup, type PickerTheme } from "./themePicker";
  import { themePreview, themeStore } from "./themeStore.svelte";
  import { resolveCodeTheme } from "./themes";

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
  let done = $state<HTMLButtonElement>();
  const results = $derived(filterThemes(themes, query));
  const picked = $derived(results.find(t => t.id === active));
  const busy = $derived(themePreview.accepting);

  export function visible() { return !!session; }

  export async function open() {
    if (session) return focusPage();
    if (opening) return;
    opening = true;
    try {
      if (prefs.saving) await prefs.settleWrites();
      if (destroyed || !isActive() || !await themePreview.begin(activeCodeThemeSetting())) return;
      if (destroyed || !isActive()) return void themePreview.cancel();
      sessionId = themePreview.session!.sessionId;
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
    if (session) void themePreview.cancel();
  });

  async function reveal() {
    await tick();
    list?.querySelector(".active")?.scrollIntoView({ block: "nearest" });
  }

  async function focusPage(restore = false) {
    await tick();
    if (details) return done?.focus();
    input?.focus({ preventScroll: true });
    if (restore && list) list.scrollTop = scrollTop;
    else await reveal();
  }

  function manage(theme: PickerTheme) {
    if (busy) return;
    if (theme !== picked) highlight(theme);
    scrollTop = list?.scrollTop ?? 0;
    details = theme;
    void focusPage();
  }

  function back() {
    details = undefined;
    void focusPage(true);
  }

  function highlight(theme?: PickerTheme) {
    if (busy) return;
    requested = theme;
    active = theme?.id ?? "";
    themePreview.highlight(theme ? { id: theme.id, revision: theme.revision } : null);
  }

  function filter(value: string) {
    if (busy) return;
    query = value;
    highlight(results[0]);
    input?.focus();
    void reveal();
  }

  function select(theme: PickerTheme) {
    if (busy) return;
    if (theme !== requested) highlight(theme);
    input?.focus();
    void themePreview.accept();
  }

  function keyboard(event: KeyboardEvent & { currentTarget: HTMLDivElement }) {
    const key = pickerKey(event, !!details, event.target === input);
    if (key === "Escape") {
      if (details) back();
      else void themePreview.cancel();
    } else if (key === "Tab") {
      // Only the active gear belongs to the tab order. WebKit skips buttons by default.
      const items = [...event.currentTarget.querySelectorAll<HTMLElement>("input, button")].filter(el => el.tabIndex >= 0);
      const at = items.indexOf(document.activeElement as HTMLElement);
      items[(at + (event.shiftKey ? -1 : 1) + items.length) % items.length]?.focus();
    } else if (key === "ArrowUp" || key === "ArrowDown") {
      const next = adjacentTheme(results, active, key === "ArrowUp" ? -1 : 1);
      if (next) highlight(next);
      input?.focus();
      void reveal();
    } else if (key === "Enter") {
      if (picked) select(picked);
    } else if (key === "window" && isActive()) {
      windowShortcut?.(event);
    }
  }
</script>

{#snippet chip(theme: PickerTheme)}
  {@const loaded = themeStore.active}
  {@const palette = loaded?.theme.id === theme.id ? loaded.theme.palette : resolveCodeTheme(theme.id, theme.look).palette}
  <span class="swatch" aria-hidden="true" style:background={palette.bg}>
    <i style:background={palette.kw}></i><i style:background={palette.fn}></i><i style:background={palette.str}></i>
  </span>
{/snippet}

{#if session}
  <button class="catcher" aria-label="Dismiss theme picker" tabindex="-1" onmousedown={e => e.preventDefault()} onclick={() => themePreview.cancel()}></button>
  <div class="picker" class:package={details} use:modal role="dialog" tabindex="-1" aria-modal="true"
    aria-label={details ? "Theme Details" : "Color Theme"} onkeydowncapture={keyboard}
    onmousedown={event => { if (event.target !== input) event.preventDefault(); }}>
    <div class="top">
      {#if details}
        <button class="glyph back" title="Back" aria-label="Back" onclick={back}><LucideIcon name="arrow-left" size={16} /></button>
      {/if}
      <strong>{details ? "Theme Details" : "Color Theme"}</strong>
      <button class="glyph exit" title="Close (Esc)" aria-label="Close" onclick={() => themePreview.cancel()}><LucideIcon name="x" size={15} /></button>
    </div>
    {#if details}
      {@const info = packageInfo(details)}
      <section class="info">
        <div class="identity">
          {@render chip(details)}
          <div><h2>{info.name}</h2><p>{[info.publisher, info.source].filter(Boolean).join(" · ")}</p></div>
        </div>
        {#if details.source !== "builtin"}
          <div class="facts">
            <span>Version</span><strong>{details.version || "Unknown"}</strong>
            <span>License</span><strong>{details.license || "Not specified"}</strong>
          </div>
        {/if}
        <div class="group">Included themes</div>
        <div class="variants settings-panel">
          {#each themes.filter(t => t.source === details?.source && t.packageId === details?.packageId) as variant (variant.id)}
            <div class="variant">
              {@render chip(variant)}
              <span class="name">{variant.name}</span><span class="grow"></span>
              {#if variant.id === saved.id}<span class="selected">Current</span>{/if}
            </div>
          {/each}
        </div>
      </section>
      <div class="buttons"><button bind:this={done} class="button primary" onclick={back}>Done</button></div>
    {:else}
      <div class="filter">
        <div class="search-control">
          <LucideIcon name="search" size={13} />
          <input bind:this={input} value={query} readonly={busy} oninput={event => filter(event.currentTarget.value)}
            placeholder="Search themes by name or publisher" aria-label="Search themes" role="combobox"
            aria-expanded="true" aria-autocomplete="list" aria-controls="theme-options"
            aria-activedescendant={picked ? "pick-" + picked.id : undefined} autocomplete="off" spellcheck="false" />
          {#if query}
            <button class="clear" title="Clear search" aria-label="Clear search" onclick={() => filter("")}><LucideIcon name="x" size={13} /></button>
          {/if}
        </div>
      </div>
      <div class="options" id="theme-options" role="listbox" aria-label="Color Theme" bind:this={list}>
        {#each results as theme, i (theme.id)}
          {@const info = packageInfo(theme)}
          {#if !i || themeGroup(results[i - 1]) !== themeGroup(theme)}
            <div class="group">{themeGroup(theme)}</div>
          {/if}
          <div class="lineup" class:active={theme === picked}>
            <button class="item" id={"pick-" + theme.id} role="option" aria-selected={theme === picked} aria-current={saved.id === theme.id} tabindex="-1"
              title={[theme.name, info.name, info.publisher].filter(Boolean).join(" · ")}
              onmousemove={e => { if (theme !== picked && (e.movementX || e.movementY)) highlight(theme); }}
              onclick={() => select(theme)}>
              {@render chip(theme)}
              <span class="name">{theme.name}</span>
              <span class="hint">{theme.source === "builtin" ? "" : (info.publisher || info.name) + " · " + info.source}</span>
              {#if saved.id === theme.id}<span class="tick" aria-label="Current theme"><LucideIcon name="check" size={15} /></span>{/if}
            </button>
            <button class="glyph gear" title={"Manage " + theme.name} aria-label={"Manage " + theme.name}
              tabindex={theme === picked ? 0 : -1} onclick={() => manage(theme)}><LucideIcon name="settings" size={14} /></button>
          </div>
        {:else}
          <div class="blank" role="status"><LucideIcon name="search" size={18} />{query ? "No matching themes" : "No themes found"}</div>
        {/each}
      </div>
      <div class="foot">
        <span class="state" role="status">
          {#if themePreview.error}{themePreview.error}
          {:else if themePreview.loading}<span class="spin"></span>Loading preview…
          {:else if slot === "oxbow.theme.manual"}Manual selection
          {:else}For {slot === "oxbow.theme.dark" ? "dark" : "light"} mode{/if}
        </span>
        <span class="grow"></span><span class="key"><kbd>↑</kbd><kbd>↓</kbd>Preview</span>
        <span class="key"><kbd>↵</kbd>Select</span><span class="key"><kbd>Esc</kbd>Cancel</span>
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
  .picker.package { top: 12%; width: min(418px,calc(100% - 32px)); max-height: 80%; }
  .picker :is(.top, .foot, .item, .glyph, .lineup, .key, .identity, .variant, .buttons, .state, .selected) { display: flex; align-items: center; }
  .picker .grow { flex: 1; }
  .picker :is(.top, .filter, .foot, .buttons) { flex: none; }
  .picker .top { justify-content: center; height: 36px; position: relative; gap: 8px; background: var(--field); }
  .picker strong { font-weight: 600; }
  .picker .glyph { justify-content: center; width: 24px; height: 24px; color: var(--icon); border-radius: var(--radius-m); flex: none; }
  .picker .glyph:hover { background: var(--hover-wash); color: var(--text); }
  .picker .exit, .picker .back { position: absolute; top: 6px; }
  .picker .exit { right: 8px; }
  .picker .back { left: 8px; }
  .picker .selected { color: var(--text2); font-size: var(--text-small); gap: 4px; }
  .picker .filter { padding: 10px 12px 6px; }
  .picker .search-control { width: 100%; height: 28px; }
  .lineup .item { border-radius: var(--radius-m); text-align: left; height: 30px; width: 100%; min-width: 0; padding: 0 10px; gap: 9px; }
  .lineup :global(svg) { color: var(--icon); flex-shrink: 0; }
  .picker .lineup.active { background: var(--side-sel); }
  .picker .lineup { border-radius: var(--radius-m); padding-right: 4px; }
  .picker .options { overflow: auto; min-height: 0; position: relative; padding: 4px 6px 6px; overscroll-behavior: contain; }
  .picker .group { padding: 8px 10px 4px; font-size: var(--text-caption); font-weight: 600; color: var(--text2); }
  .picker .name, .picker .hint { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .picker .name { flex-shrink: 0; max-width: 70%; }
  .picker .hint { flex: 1; font-weight: 400; color: var(--text2); font-size: var(--text-small); }
  .picker .gear { opacity: 0; }
  .picker .lineup:is(.active,:hover,:focus-within) .gear, .picker .gear:focus-visible { opacity: 1; }
  .picker .tick { display: flex; margin-right: 2px; }
  .picker .tick :global(svg), .picker .selected { color: var(--accent-text); }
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
  .picker .info { padding: 18px 20px; overflow: auto; overflow-wrap: anywhere; }
  .picker .identity { gap: 12px; }
  .picker h2 { font-size: var(--text-title); line-height: 1.25; font-weight: 600; margin: 0; }
  .picker p { margin: 12px 0 0; color: var(--text2); line-height: 1.5; font-size: var(--text-small); }
  .picker .identity p { margin: 1px 0 0; }
  .picker .identity .swatch { width: 38px; height: 36px; border-radius: var(--radius-l); gap: 3px; padding: 0 8px; }
  .picker .identity .swatch i { height: 3px; }
  .picker .facts { display: grid; grid-template-columns: auto 1fr auto auto; gap: 8px; font-size: var(--text-small); margin-top: 16px; }
  .picker .facts span { color: var(--text2); }
  .picker .info .group { padding: 16px 0 6px; }
  .picker .variant { padding: 8px 10px; gap: 8px; }
  .picker .variant+.variant { border-top: .5px solid var(--sep); }
  .picker .variant .name { flex-shrink: 1; white-space: normal; }
  .picker .buttons { gap: 8px; justify-content: end; padding: 12px 18px; flex-wrap: wrap; border-top: 1px solid var(--sep); }
  @media (max-width: 500px) {
    .picker, .picker.package { width: calc(100% - 16px); }
    .picker .foot { gap: 6px; padding: 0 8px; }
    .picker .state { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
    .picker .name { max-width: 68%; }
    .picker .hint { font-size: var(--text-caption); }
    .picker .item { gap: 6px; padding: 0 7px; }
    .picker .info { padding: 14px; }
    .picker .buttons { padding: 10px; }
  }
  @media (max-width: 370px) { .picker .key:last-child { display: none; } .picker .top { gap: 5px; } }
  @media (max-height: 900px) { .picker { max-height: min(480px,59%); } }
  @media (max-height: 730px) { .picker { max-height: 50%; top: 16px; } .picker.package { max-height: calc(100% - 64px); top: 16px; } }
  @media (max-height: 520px) { .picker { max-height: calc(100% - 64px); } }
</style>
