<script lang="ts">
  import { Lazy } from "./lazyScreen.svelte";
  import { filesWidth, resizeFiles } from "./listView.svelte";
  import { operationName, savedTree } from "./operationLogView";
  import type { OperationActions } from "./operationLogMenu";
  import type { OpEntry } from "./types";

  let { entry, after, copy }: {
    entry: OpEntry;
    after: boolean;
    copy: OperationActions["copy"];
  } = $props();

  const BrowseView = new Lazy(() => import("./BrowseView.svelte"));
  const tree = $derived(savedTree(entry, after));
  const label = $derived((after ? "After " : "Before ") + operationName(entry).toLowerCase());
  let path = $state<string | null>(null);
  let width = $state(0);
</script>

<section aria-label="Saved files" bind:clientWidth={width}>
  <BrowseView.component
    snapshot rev={tree} {label} {path} {copy}
    lookup={() => undefined} onPath={selected => path = selected}
    panelWidth={Math.max(0, width - filesWidth(width))} panelMaxWidth="100%"
    onGrip={event => resizeFiles(event, width)}
  />
</section>

<style>
  section {
    display: flex; height: clamp(240px, 34vh, 480px); margin-top: var(--space-1);
    border: 1px solid var(--sep); border-radius: var(--radius-m); overflow: hidden;
  }
  section :global(.screen) { border-top: 0; }
  section :global(.main) { overflow: auto; }
</style>
