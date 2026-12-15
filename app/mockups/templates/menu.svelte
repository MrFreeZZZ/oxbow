<script>
  import Frame from "@preview/Frame.svelte";
  import Menu, { menuIcons } from "@lib/Menu.svelte";
  import { repository } from "@preview/fixtures.js";

  let { state: mode } = $props();
  let anchor = $state();
  let open = $state(false);
  let branch = $state(repository.branch);

  function close() {
    open = false;
    anchor.focus();
  }
</script>

<Frame title="Branches" {branch} state={mode}>
  <button class="button" bind:this={anchor} aria-haspopup="menu" aria-expanded={open}
    onclick={() => open = !open}>{branch}</button>
  {#if open}
    <Menu {anchor} belowAnchor label="Switch branch" onClose={close}
      entries={repository.branches.map(label => ({
        kind: "item", label, icon: menuIcons.checkout, checked: label === branch, run: () => branch = label,
      }))} />
  {/if}
</Frame>
