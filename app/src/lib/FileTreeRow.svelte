<script lang="ts">
  import type { Snippet } from "svelte";

  let { depth, folderOpen, fileKey, children }: {
    depth: number;
    folderOpen?: boolean;
    fileKey?: string;
    children: Snippet;
  } = $props();
</script>

<div class={["tree-row", { leaf: folderOpen === undefined }]} data-file-tree-key={fileKey} style:--tree-depth={depth}>
  {@render children()}
  <span class={["guides", { branch: folderOpen }]} aria-hidden="true">
    {#each Array(depth + Number(!!folderOpen)) as _, level (level)}
      <span class="guide" style:--tree-depth={level}></span>
    {/each}
  </span>
</div>

<style>
  .tree-row {
    --tree-twistie: 14px;
    position: relative;
  }
  :global(.tree-row) + .tree-row { margin-top: var(--fl-row-gap); }
  .tree-row, .guide {
    --tree-pad: min(calc(var(--tree-depth) * var(--tree-indent) + var(--tree-twistie) + var(--tree-file-inset, 0px)), 40%);
  }
  .tree-row.leaf { --tree-file-inset: var(--fl-folder-gap); }
  :global(.history-file-list) .tree-row.leaf > :global(.diff-list-file),
  :global(.history-file-list) .tree-row.leaf :global(.diff-list-file > button.name) {
    column-gap: var(--fl-gap);
  }
  :global(.history-file-list) .tree-row, :global(.history-file-list) .tree-row > :global(.diff-list-file) {
    height: var(--history-file-row-height);
  }
  .guides {
    position: absolute;
    inset: 0;
    opacity: 0;
    pointer-events: none;
    transition: opacity 100ms linear;
  }
  .tree-row:has(+ :global(.tree-row)) .guides,
  :global([data-history-file-index]:not([data-last-history-file])) > .tree-row .guides { bottom: calc(-1 * var(--fl-row-gap)); }
  .guide {
    --tree-file-inset: 0px;
    position: absolute;
    inset-block: 0;
    inset-inline-start: calc(var(--history-file-indent) + var(--tree-pad) - (var(--tree-twistie) + 1px) / 2);
    width: 1px;
    background: var(--sep);
  }
  .guides.branch > .guide:last-child { inset-block-start: calc(50% + 4px); }
  :global(.file-tree:is(:hover, :focus-within)) .guides { opacity: 1; }
  @media (prefers-reduced-motion: reduce) { .guides { transition: none; } }
</style>
