<script lang="ts">
  import type { ComponentProps } from "svelte";
  import { untrack } from "svelte";
  import { useRepoScope } from "./repoScope";
  import OperationLog from "./OperationLog.svelte";

  const { oplog } = useRepoScope();
  let props: Omit<ComponentProps<typeof OperationLog>, "screen"> = $props();

  $effect(() => {
    untrack(() => oplog.loadOnOpen());
  });
</script>

<section class="screen" aria-label="Operation Log">
  <OperationLog {...props} screen={oplog.screen} />
</section>

<style>
  /* The screen: the popover's content with room to breathe, under a hairline like Stashes. */
  .screen {
    flex-grow: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
    border-top: 1px solid var(--sep);
    padding: var(--space-4) var(--space-4) 0;
  }
  .screen > :global(*) {
    width: 100%;
    max-width: 880px;
  }
  .screen :global(.list) {
    flex-grow: 1;
    max-height: none;
  }
  .screen :global(.row) {
    border-radius: var(--radius-m);
  }
  .screen :global(.row):hover {
    background: var(--row-hover);
  }
  .screen :global(.foot) {
    margin-top: 0;
    padding: var(--space-3) 10px;
  }
</style>
