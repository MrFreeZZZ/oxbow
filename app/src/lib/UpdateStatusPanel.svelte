<script lang="ts">
  import { api } from "./api";
  import { confirm } from "./confirm.svelte";
  import { updates } from "./updates.svelte";
  import { downloadProgress } from "./updates";

  let { expanded = false }: { expanded?: boolean } = $props();
  const available = $derived(!!updates.available && updates.status?.state === "available");
</script>

<section class={["status", { idle: updates.notice.idle && !updates.switchLabel && !updates.busy, problem: updates.notice.error }]} aria-label="Update status" aria-live="polite" aria-busy={updates.busy || updates.loading}>
  <header class={{ available }}>
    <h3>{updates.notice.title}</h3>
    {#if available && updates.canDownload}
      <button class="button small primary update-cta" disabled={updates.loading} onclick={() => updates.download()}>Download Update</button>
    {/if}
  </header>
  {#if updates.notice.message}<p>{updates.notice.message}</p>{/if}
  {#if updates.status?.state === "downloading"}
    {const progress = $derived(downloadProgress(updates.status.received, updates.status.total))}
    <!-- Indeterminate progress requires an absent value attribute. Svelte's value binding would set it to zero. -->
    <progress class="sr-only" aria-label="Update download" max="100" aria-valuetext={progress.label}
      {@attach (node) => {
        const value = progress.percent === null ? null : String(progress.percent);
        if (node.getAttribute("value") === value) return;
        if (value === null) node.removeAttribute("value");
        else node.setAttribute("value", value);
      }}></progress>
    <!-- Preserve the themed fill and its reduced-motion behavior across WebViews. -->
    <div class="track" aria-hidden="true">
      <span class={["fill", { busy: progress.percent === null }]} style:width="{progress.percent ?? 30}%"></span>
    </div>
  {/if}
  {#if updates.available || updates.notice.error || updates.switchLabel}
    <div class={["footer", { compact: available && !updates.switchLabel }]}>
      {#if updates.available?.notes?.trim()}
        {const release = $derived(updates.available)}
        <details open={expanded}>
          <summary>Release Notes</summary>
          <div class="notes">
            {#await import("./ReleaseNotes.svelte")}
              <p>Loading release notes…</p>
            {:then { default: ReleaseNotes }}
              <ReleaseNotes body={release.notes!} version={release.version}
                open={(url) => api.openGitHub(url).catch((error) => confirm.fail(error))} />
            {:catch}
              <div class="selectable fallback">{release.notes}</div>
            {/await}
          </div>
        </details>
      {/if}
      <div class="actions">
        {#if updates.switchLabel}<button class="button small" disabled={!updates.canSwitch} onclick={() => updates.switchChannel()}>{updates.switching ? "Switching…" : updates.switchLabel}</button>{/if}
        {#if updates.notice.error && !updates.available}<button class="button small" disabled={updates.loading || updates.busy} onclick={() => updates.check()}>Retry</button>{/if}
        {#if updates.available || updates.notice.error}
          <button class="button small" disabled={updates.restarting} onclick={() => updates.open()}>{updates.available ? "View Release" : "View Releases"}</button>
        {/if}
        {#if updates.status?.state === "downloading"}<button class="button small" onclick={() => updates.cancel()}>Cancel</button>{/if}
        {#if updates.status?.state === "downloadFailed" && updates.canDownload}<button class="button small primary" disabled={updates.loading} onclick={() => updates.download()}>Retry Download</button>{/if}
        {#if updates.ready || updates.installed}<button class="button small primary update-cta" disabled={updates.loading || updates.busy} onclick={() => updates.install()}>{updates.installed ? "Restart Now" : "Restart & Install"}</button>{/if}
      </div>
    </div>
  {/if}
</section>

<style>
  .status {
    container-type: inline-size;
    padding: var(--space-3) 14px;
    border-top: 0.5px solid var(--sep);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
    color: var(--text);
  }
  .status.idle { display: none; }
  .status.problem { background: color-mix(in srgb, var(--orange-soft) 55%, transparent); }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .available h3 { color: var(--accent-text); }
  .button.primary.update-cta { animation: none; }
  .button.primary.update-cta::after { display: none; }
  h3 { overflow-wrap: anywhere; margin: 0; font-size: var(--text-body); font-weight: 600; }
  p { margin: 0; color: var(--text2); font-size: var(--text-small); line-height: 1.5; overflow-wrap: anywhere; }
  .problem p { color: var(--text); }
  .footer { display: grid; gap: var(--space-2); }
  details { min-width: 0; }
  @container (min-width: 451px) {
    .compact details, .compact .actions { grid-area: 1 / 1; }
    .compact .actions { justify-self: end; align-self: start; }
  }
  summary { line-height: 26px; width: fit-content; color: var(--accent-text); font-size: var(--text-small); cursor: pointer; }
  summary:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; border-radius: var(--radius-xs); }
  .fallback { white-space: pre-wrap; overflow-wrap: anywhere; }
  .notes { margin-top: var(--space-3); padding: var(--space-3); border-radius: var(--radius-m); background: var(--win); max-height: 260px; overflow: auto; }
  .actions { display: flex; justify-content: flex-end; flex-wrap: wrap; gap: var(--space-2); }
  .sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .track { height: 4px; border-radius: var(--radius-pill); background: var(--field); overflow: hidden; }
  .fill { display: block; height: 4px; border-radius: var(--radius-pill); background: var(--theme-progress, var(--accent)); transition: width 0.25s; }
  .fill.busy { animation: slide 1.2s ease-in-out infinite alternate; }
  @keyframes slide { from { transform: translateX(-60%); } to { transform: translateX(300%); } }
  @media (prefers-reduced-motion: reduce) { .fill { transition: none; } .fill.busy { animation: none; } }
</style>
