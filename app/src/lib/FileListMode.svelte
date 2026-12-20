<script lang="ts">
  import LucideIcon from "./LucideIcon.svelte";
  import { listView, setTree } from "./listView.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";

  let anchor = $state<HTMLButtonElement>();
  let at = $state<{ x: number; y: number } | null>(null);
  const entries: MenuEntry[] = $derived([
    { kind: "item", label: "View as List", checked: !listView.tree, icon: "align-left", run: () => setTree(false) },
    { kind: "item", label: "View as Tree", checked: listView.tree, icon: menuIcons.folder, run: () => setTree(true) },
  ]);
  function close() {
    at = null;
    if (document.hasFocus()) anchor?.focus({ preventScroll: true });
  }
</script>

<button type="button" bind:this={anchor} aria-label="File list view" data-tooltip="File List View"
  aria-haspopup="menu" aria-expanded={!!at}
  onclick={(event) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (at) close();
    else at = { x: box.right, y: box.bottom + 4 };
  }}
>
  <LucideIcon name="ellipsis" size={15} />
</button>
{#if at}
  <Menu x={at.x} y={at.y} label="File list view" {entries} onClose={close} alignRight />
{/if}

<style>
  button {
    width: var(--history-file-row-height);
    height: var(--history-file-row-height);
    border-radius: 6px;
    color: var(--text2);
    flex-shrink: 0;
    display: grid;
    place-items: center;
  }
  button:hover { color: var(--text); background: var(--field); }
  button[aria-expanded="true"] {
    color: var(--text);
    background: var(--side-sel);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--text) 10%, transparent);
  }
</style>
