<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { showMarks } from "./textFilters";
  import LucideIcon from "./LucideIcon.svelte";
  import { useTextSelection } from "./textSelection.svelte";
  const tab = useTextSelection();

  // WebKit can reserve different widths for an empty gutter and a visible thin scrollbar.
  function alignWithFiles(node: HTMLElement) {
    const scroll = node.nextElementSibling;
    if (!(scroll instanceof HTMLElement)) return;
    const align = () => {
      node.style.marginInlineEnd = (scroll.offsetWidth - scroll.clientWidth) + "px";
    };
    const observer = new ResizeObserver(align);
    observer.observe(scroll);
    align();
    return { destroy: () => observer.disconnect() };
  }
</script>

{#if tab.active.length || tab.defaults.length}
  <div class="notice-wrap" {@attach fromAction(alignWithFiles)}>
    <div class={["notice", { off: !tab.active.length }]} role="status">
      {#if tab.active.length}
        <LucideIcon name="info" size={15} color="var(--orange)" />
        <div class="summary">
          <strong>This tab</strong> · {tab.active.map(c => c.label).join(" · ")}
          {#if tab.active.some(c => c.id !== showMarks)}
            <small>Filters may hide differences. Line numbers refer to the displayed text.</small>
          {/if}
          {#if tab.active.some(c => c.id === showMarks)}
            <small>Spaces, tabs and line endings are marked for display only. Very long lines may omit space and tab markers.</small>
          {/if}
        </div>
      {:else}
        <LucideIcon name="eye-off" size={15} />
        <div class="summary">
          <strong>Filters off in this tab</strong>
          <small>Defaults · {tab.defaults.map(c => c.label).join(" · ")}</small>
        </div>
      {/if}
      <button class="button small" onclick={tab.reset} disabled={tab.atDefaults}>{tab.resetLabel}</button>
    </div>
  </div>
{/if}

<style>
  .notice-wrap {
    flex: none;
    padding-inline: calc(var(--diff-rail-inset) + var(--diff-file-inset)) var(--diff-file-inset);
  }
  /* File History already has this space inside its non-compact header. */
  .notice-wrap + :global(.diff-paint-contained) {
    margin-top: var(--space-2);
  }
  .notice {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding: var(--space-2) 10px;
    border-radius: 9px;
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--orange) 32%, transparent);
    background: color-mix(in srgb, var(--orange-soft) 70%, transparent);
    font-size: var(--text-small);
  }
  .notice.off {
    background: var(--side);
    box-shadow: inset 0 0 0 1px var(--sep);
  }
  .summary { flex: 1 1 205px; overflow-wrap: anywhere; }
  strong { font-weight: 650; }
  small { display: block; margin-top: 2px; color: var(--text2); font: inherit; }
  button { margin-left: auto; }
</style>
