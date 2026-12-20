<script lang="ts">
  import Menu, { type MenuEntry } from "../Menu.svelte";
  import LucideIcon from "../LucideIcon.svelte";
  import type { RunSummary, RunKey } from "./types";

  import { useRepoScope } from "../repoScope";
  import { fullSha } from "./navigation";
  import { mergePage } from "./selection";
  import type { CiState } from "./state.svelte";

  let { ci, sha, review, rows: known, open }: {
    ci: CiState; sha: string; review?: number; rows: RunSummary[]; open: (key: RunKey) => void
  } = $props();
  const scope = useRepoScope();
  let extra = $state.raw<RunSummary[]>([]);
  const rows = $derived(mergePage(known, extra, true));
  $effect(() => {
    const target = ci.target, ref = sha, number = review;
    extra = [];
    menu = null;
    if (!scope.isActive() || !target?.account || target.projectId === target.path || ci.error ||
      (!fullSha(ref) && !(number && target.provider === "gitlab"))) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const records = await ci.api.ciRelated(target, ref, number?.toString());
        if (active && ci.target === target) extra = records;
      } catch { /* The locally known links remain available offline. */ }
    }, 350);
    return () => { active = false; clearTimeout(timer); };
  });
  let menu = $state<{ x: number; y: number; entries: MenuEntry[] } | null>(null);
  const noun = $derived(rows[0]?.key.target.provider === "gitlab" ? "pipeline" : "run");
  function choose(anchor: HTMLButtonElement) {
    if (rows.length === 1) return open(rows[0].key);
    const { left, bottom } = anchor.getBoundingClientRect();
    menu = { x: left, y: bottom, entries: rows.map(row => ({
      kind: "item", label: `View ${noun} #${row.number}`, detail: row.workflow?.name ?? row.refName,
      run: () => open(row.key),
    })) };
  }
</script>

{#if rows.length}
  <button class="button small ci-run-link" aria-haspopup={rows.length > 1 ? "menu" : undefined}
    onclick={(event) => choose(event.currentTarget)}>
    {#if review === undefined}
      <LucideIcon name={noun === "pipeline" ? "git-graph" : "square-play"} size={16} />
    {/if}
    {#if rows.length === 1}View {noun} #{rows[0].number}
    {:else}View {noun}s <LucideIcon name="chevron-down" size={12} />{/if}
  </button>
  {#if menu}
    <Menu {...menu} label="View {noun}" onClose={() => (menu = null)} />
  {/if}
{/if}

<style>
  button { align-self: flex-start; max-width: 100%; }
</style>
