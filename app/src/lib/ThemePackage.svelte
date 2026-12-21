<script lang="ts">
  import type { Snippet } from "svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { packageInfo, type PickerTheme } from "./themePicker";
  import { reimportKind, type CandidatePackage, type ImportSummary } from "./themeImport";
  import type { ThemeSlot } from "./themePreview.svelte";

  let { theme, variants, saved, slot, summary, confirming, busy, error, chip, back, confirm, apply, cancel, reimport, uninstall, replacing,
    checkUpdate, checking, offer, update }: {
    theme: PickerTheme;
    variants: readonly PickerTheme[];
    saved: string;
    slot: ThemeSlot;
    summary?: ImportSummary;
    confirming: boolean;
    busy: boolean;
    error?: string;
    chip: Snippet<[PickerTheme]>;
    back: () => void;
    confirm: () => void;
    apply: () => void;
    cancel: () => void;
    reimport: () => void;
    uninstall: () => void;
    replacing: boolean;
    checkUpdate: () => void;
    checking: boolean;
    offer?: CandidatePackage | null;
    update: () => void;
  } = $props();

  const info = $derived(packageInfo(theme));
  const existing = $derived(summary?.duplicate);
  let primary = $state<HTMLButtonElement>();
  export function focus() { primary?.focus(); }
</script>

<section class="info">
  <div class="identity">
    {@render chip(theme)}
    <div><h2>{info.name}</h2><p>{info.publisher || "Unknown publisher"} · {info.source}</p></div>
  </div>
  {#if theme.source !== "builtin"}
    <div class="facts">
      <span>Version</span><strong>{theme.version || "Unknown"}</strong>
      <span>License</span><strong>{theme.license || "Not specified"}</strong>
    </div>
  {/if}
  <div class="group">{confirming && !existing ? "Themes to install" : "Included themes"}</div>
  <div class="variants settings-panel">
    {#each variants as variant (variant.id)}
      <div class="variant">
        {@render chip(variant)}
        <span class="name">{variant.name}</span><span class="grow"></span>
        {#if confirming && variant.id === theme.id}
          <span class="selected"><LucideIcon name="check" size={13} />Apply</span>
        {:else if variant.id === saved}<span class="selected">Current</span>{/if}
      </div>
    {/each}
  </div>
  {#each summary?.warnings ?? [] as warning}<p>{warning}</p>{/each}
  {#if existing}
    <p>Already installed from {packageInfo(existing).source} as <strong>{packageInfo(existing).name}</strong>.</p>
  {/if}
  {#if confirming}
    <p>{existing ? "Use the installed copy and" : "Install " + (variants.length === 1 ? "this theme" : variants.length === 2 ? "both themes" : "all " + variants.length + " themes") + " and"}
      apply <strong>{theme.name}</strong>{slot === "oxbow.theme.manual" ? "" : slot === "oxbow.theme.dark" ? " for dark mode" : " for light mode"}?
      {#if !existing}Only theme data will be imported.{/if}</p>
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if offer !== undefined}
    <p role="status">{offer ? "Version " + offer.version + " is available." : "This package is up to date."}</p>
  {/if}
</section>
<div class="buttons">
  {#if confirming}
    <button class="button" disabled={busy} onclick={cancel}>Cancel</button>
    <button class="button primary" disabled={busy} bind:this={primary} onclick={apply}>
      {busy ? "Applying…" : existing ? "Use Installed" : "Install & Apply"}
    </button>
  {:else if !summary && theme.source !== "builtin"}
    <button class="button danger" disabled={busy} onclick={uninstall}>Uninstall…</button>
    <span class="grow"></span>
    {#if reimportKind(theme.source)}
      <button class="button" bind:this={primary} disabled={busy} onclick={reimport}>Reimport…</button>
    {:else if offer}
      <button class="button primary" bind:this={primary} disabled={busy} onclick={update}>{busy ? "Updating…" : "Update…"}</button>
    {:else if theme.source === "openvsx"}
      <button class="button" bind:this={primary} disabled={busy} onclick={checkUpdate}>{checking ? "Checking…" : error ? "Retry" : "Check for Updates"}</button>
    {/if}
  {:else}
    <button class={["button", { primary: !summary }]} bind:this={primary} onclick={back}>{summary && theme.source === "openvsx" ? "Back" : "Done"}</button>
    {#if summary}<button class="button primary" onclick={confirm}>{replacing ? "Reimport…" : existing ? "Use Installed…" : "Install…"}</button>{/if}
  {/if}
</div>

<style>
  :is(.identity, .variant, .buttons, .selected) { display: flex; align-items: center; }
  .grow { flex: 1; }
  .selected { flex: none; white-space: nowrap; color: var(--accent-text); font-size: var(--text-small); gap: 4px; }
  .info { padding: 18px 20px; overflow: auto; overflow-wrap: anywhere; }
  .identity { gap: 12px; }
  strong { font-weight: 600; }
  h2 { font-size: var(--text-title); line-height: 1.25; font-weight: 600; margin: 0; }
  p { margin: 12px 0 0; color: var(--text2); line-height: 1.5; font-size: var(--text-small); }
  .identity p { margin: 1px 0 0; }
  .info .identity :global(.swatch) { width: 38px; height: 36px; border-radius: var(--radius-l); gap: 3px; padding: 0 8px; }
  .info .identity :global(.swatch i) { height: 3px; }
  .facts { display: grid; grid-template-columns: auto 1fr auto minmax(0, auto); gap: 8px; font-size: var(--text-small); margin-top: 16px; }
  .facts span, .group { color: var(--text2); }
  .group { padding: 16px 0 6px; font-size: var(--text-caption); font-weight: 600; }
  .variant { padding: 8px 10px; gap: 8px; }
  .variant+.variant { border-top: .5px solid var(--sep); }
  .buttons { flex: none; gap: 8px; justify-content: end; padding: 12px 18px; flex-wrap: wrap; border-top: 1px solid var(--sep); }
  @media (max-width: 500px) { .info { padding: 14px; } .buttons { padding: 10px; } }
</style>
