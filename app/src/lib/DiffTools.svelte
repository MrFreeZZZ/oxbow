<script lang="ts">
  // Over a diff, once for all its files: Previous and Next Change, then how the diff is drawn.
  // A file's own bar keeps only what acts on that file.

  import TextFilterMenu from "./TextFilterMenu.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { useTextSelection } from "./textSelection.svelte";
  import { ignoreSpaces } from "./textFilters";
  import { prefs } from "./prefs.svelte";
  import { stepChange } from "./diffRows";
  import { withKeys } from "./keys";
  import { combo } from "./shortcuts";

  let {
    whole,
    onToggleWhole,
    working = false,
    textFilters = false,
  }: {
    whole: boolean;
    onToggleWhole: () => void;
    /** Uncommitted changes: git stages whitespace as it is, so there is no Ignore Whitespace. */
    working?: boolean;
    textFilters?: boolean;
  } = $props();

  const tabFilters = useTextSelection();
  const split = $derived(prefs.get("oxbow.diff.layout") === "split");
  const wrap = $derived(prefs.get("oxbow.diff.wrap"));
  const ignoring = $derived(!working && tabFilters.ignoring);
</script>

<span class="tools" class:grouped={textFilters} role="group" aria-label="Diff view">
  <button onclick={() => stepChange(-1)} aria-label="Previous change" data-tooltip={withKeys("Previous Change", combo("previousChange"))}>
    <LucideIcon name="chevron-up" size={15} />
  </button>
  <button onclick={() => stepChange(1)} aria-label="Next change" data-tooltip={withKeys("Next Change", combo("nextChange"))}>
    <LucideIcon name="chevron-down" size={15} />
  </button>
  <span class="divider" aria-hidden="true"></span>
  {#if textFilters && !working}
    <TextFilterMenu />
    <span class="divider" aria-hidden="true"></span>
  {:else if !working}
    <button
      class:on={ignoring}
      onclick={() => tabFilters.toggle(ignoreSpaces)}
      aria-pressed={ignoring}
      aria-label="Ignore whitespace changes"
      data-tooltip={ignoring ? "Whitespace changes are left out, so the counts can be lower than in the list of files. Click to show them" : "Leave out changes of whitespace only"}
    >
      <LucideIcon name="space" size={15} />
    </button>
  {/if}
  <button
    class:on={!wrap}
    onclick={() => prefs.set("oxbow.diff.wrap", !wrap)}
    aria-pressed={!wrap}
    aria-label="No wrap"
    data-tooltip={withKeys(wrap ? "Don't wrap long lines: they run on and scroll sideways" : "Wrap long lines at the edge", combo("wrap"))}
  >
    <LucideIcon name={wrap ? "wrap-text" : "text"} size={15} />
  </button>
  <button
    class:on={split}
    onclick={() => prefs.set("oxbow.diff.layout", split ? "unified" : "split")}
    aria-pressed={split}
    aria-label={split ? "Show unified" : "Show side by side"}
    data-tooltip={split ? "Show old and new lines one under the other" : "Show old and new lines side by side"}
  >
    <LucideIcon name={split ? "columns-2" : "rows-2"} size={15} />
  </button>
  <button class:on={whole} onclick={onToggleWhole} aria-pressed={whole} aria-label={whole ? "Show changes only" : "Show whole file"} data-tooltip={whole ? "Show changes only" : "Show whole file"}>
    <LucideIcon name={whole ? "fold-vertical" : "unfold-vertical"} size={15} />
  </button>
</span>

<style>
  .tools {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }
  :global(.fold-all) + .tools.grouped::before {
    content: "";
    width: 1px;
    height: 16px;
    margin-inline: 2px 6px;
    background: var(--sep);
  }
  .grouped .divider { margin-inline: 6px; }
  button {
    width: var(--diff-tool-width, 26px);
    height: 26px;
    border-radius: var(--radius-pill);
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--icon);
  }
  button:hover {
    background: var(--field);
  }
  button.on {
    background: var(--side-sel);
    color: var(--text);
  }
  .divider {
    width: 1px;
    height: 16px;
    margin: 0 4px;
    background: var(--sep);
  }
</style>
