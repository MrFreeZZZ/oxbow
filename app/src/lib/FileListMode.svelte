<script lang="ts">
  import { listView, setTree } from "./listView.svelte";
  import { actionIcons } from "./icons";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";

  let anchor = $state<HTMLButtonElement>();
  let at = $state<{ x: number; y: number } | null>(null);
  const entries: MenuEntry[] = $derived([
    { kind: "item", label: "View as List", checked: !listView.tree, icon: actionIcons.lines, run: () => setTree(false) },
    { kind: "item", label: "View as Tree", checked: listView.tree, icon: menuIcons.folder, run: () => setTree(true) },
  ]);
  function close() {
    at = null;
    if (document.hasFocus()) anchor?.focus({ preventScroll: true });
  }
</script>

<button type="button" bind:this={anchor} aria-label="File list view" title="File List View"
  aria-haspopup="menu" aria-expanded={!!at}
  onclick={(event) => {
    const box = event.currentTarget.getBoundingClientRect();
    if (at) close();
    else at = { x: box.right, y: box.bottom + 4 };
  }}
>
  <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="3.5" cy="8" r=".6" /><circle cx="8" cy="8" r=".6" /><circle cx="12.5" cy="8" r=".6" /></svg>
</button>
{#if at}
  <Menu x={at.x} y={at.y} label="File list view" {entries} onClose={close} alignRight />
{/if}

<style>
  button {
    width: 22px;
    height: 22px;
    border-radius: var(--radius-s);
    color: var(--text2);
    flex-shrink: 0;
    display: grid;
    place-items: center;
  }
  button:hover, button[aria-expanded="true"] { color: var(--text); background: var(--field); }
  .icon { width: 15px; height: 15px; }
</style>
