<script lang="ts" module>
  import type { FileDiff } from "./types";
  export type FilterView = {
    result?: FileDiff;
    total?: number;
    detail: string;
    paused: boolean;
    pause: () => void;
    expand: () => void;
    expanded: boolean;
  };
</script>

<script lang="ts">
  import { untrack } from "svelte";
  import { diffSettings, prefs } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";
  import { projected, showMarks, textOptions } from "./textFilters";

  let { source, whole, update }: {
    source: FileDiff; whole: boolean;
    update: (file: FileDiff, view?: FilterView) => void;
  } = $props();
  const scope = useRepoScope();
  // A display-only toggle must not restart reads or cancel Original.
  const processingKey = $derived(JSON.stringify([...scope.textSelection].filter(id => id !== showMarks)));
  const active = $derived(JSON.parse(processingKey) as string[]);
  const rules = $derived(prefs.get("oxbow.diff.textFilters"));
  let pausedFor = $state.raw<string[]>();
  const paused = $derived(pausedFor === active);
  let expanded = $state(false);
  let cached: { key: string; result: FileDiff; total: number } | undefined;

  $effect(() => {
    if (!active.length || !source.old || !source.new || !scope.isActive()) return;
    const base = source;
    const options = textOptions(active, rules, whole || expanded, paused, source.file.path);
    const view: FilterView = {
      paused, expanded, detail: "Comparing…",
      pause: () => pausedFor = paused ? undefined : active, expand: () => expanded = !expanded,
    };
    const publish = (next?: FilterView) => untrack(() => update(base, next));
    if (paused) {
      publish({ ...view, detail: "" });
      return () => publish();
    }
    const key = JSON.stringify([base.old, base.new, options, diffSettings()]);

    if (cached?.key === key) {
      publish({ ...view, result: projected(base, cached.result.hunks), total: cached.total, detail: "" });
      return () => publish();
    }
    const lane = "text-filter-" + crypto.randomUUID();
    let live = true;
    publish(view);
    scope.api.filteredDiff([source.old, source.new], options, lane).then(
      ({ hunks, total, unchanged }) => {
        if (!live) return;
        if (unchanged) return publish();
        const result = projected(base, hunks);
        if (!options.original) cached = { key, result, total };
        publish({ ...view, result, total, detail: "" });
      },
      error => {
        if (live) publish({ ...view, detail: "Showing original diff. " + String(error) });
      },
    );
    return () => {
      live = false;
      publish();
      void scope.api.stopReads([lane]).catch(() => {});
    };
  });
</script>
