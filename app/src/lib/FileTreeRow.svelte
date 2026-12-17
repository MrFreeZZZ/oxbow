<script lang="ts">
  import type { Snippet } from "svelte";

  let { depth, folderOpen, fileKey, children }: {
    depth: number;
    folderOpen?: boolean;
    fileKey?: string;
    children: Snippet;
  } = $props();
</script>

<div class="tree-row" class:leaf={folderOpen === undefined} data-file-tree-key={fileKey} style:--tree-depth={depth}>
  {@render children()}
  <span class="guides" class:branch={folderOpen} aria-hidden="true">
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
  .tree-row, .guide {
    --tree-pad: min(calc(var(--tree-depth) * var(--tree-indent, 8px) + var(--tree-twistie) + var(--tree-file-inset, 0px)), 40%);
  }
  .tree-row.leaf { --tree-file-inset: var(--fl-folder-gap, 5px); }
  :global(.history-file-list) .tree-row.leaf > :global(.diff-list-file),
  :global(.history-file-list) .tree-row.leaf :global(.diff-list-file > button.name) {
    column-gap: calc(var(--fl-folder-gap, 5px) + 2px);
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
  .guide {
    --tree-file-inset: 0px;
    position: absolute;
    inset-block: 0;
    inset-inline-start: calc(var(--history-file-indent, 22px) + var(--tree-pad) - (var(--tree-twistie) + 1px) / 2);
    width: 1px;
    background: var(--sep);
  }
  .guides.branch > .guide:last-child { inset-block-start: calc(50% + 4px); }
  :global(.file-tree:is(:hover, :focus-within)) .guides { opacity: 1; }
  @media (prefers-reduced-motion: reduce) { .guides { transition: none; } }
</style>
