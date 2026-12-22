<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import { onMount, setContext, tick, untrack } from "svelte";
  import { useRepoScope } from "./repoScope";
  import { compareLabel } from "./compareRefs";
  import { sharedLeads } from "./refNames";
  import { popoverEscape } from "./popoverEscape";
  import { canCompare, defaultComparison, revisionId, revisionValue, scopeIcon, scopeLabel,
    type ComparisonDraft, type ComparisonQuery, type Revision } from "./customComparison";
  import type { History, CompareCommit } from "./types";
  import type { RecentComparisons } from "./recentComparisons.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import BranchName from "./BranchName.svelte";
  import ComparisonPicker from "./ComparisonPicker.svelte";
  import WorkingScopeMenu from "./WorkingScopeMenu.svelte";

  let { anchor, history, name, last, recent, onCompare, onClose }: {
    anchor: HTMLElement; history: History; name: string; last: ComparisonQuery | null; recent: RecentComparisons;
    onCompare: (query: ComparisonQuery) => void; onClose: () => void;
  } = $props();

  const scope = useRepoScope();
  let checking = $state(false);
  let problem = $state("");
  let attempt = 0;
  onMount(() => () => { attempt++; });

  type Choice = ComparisonQuery["target"];
  type Kind = Choice["kind"];
  type Side = { kind: Kind; reference: Revision | null; commit: Revision | null; workingCopy: Choice };
  const labels = { reference: "Reference", commit: "Commit", workingCopy: "Working Copy" };
  const kinds: Kind[][] = [["reference", "commit"], ["workingCopy", "reference", "commit"]];
  const leads = $derived(sharedLeads(history.refs.filter(r => r.kind === "local" || r.kind === "remote").map(r => r.name)));
  setContext("comparison-branch-leads", () => leads);

  function side(choice: Choice | null): Side {
    return {
      kind: choice?.kind ?? "reference",
      reference: choice?.kind === "reference" ? choice : null,
      commit: choice?.kind === "commit" ? choice : null,
      workingCopy: choice?.kind === "workingCopy" ? choice : { kind: "workingCopy", scope: "allChanges" },
    };
  }
  function sidesOf(draft: ComparisonDraft) {
    return [side(draft.base), side(draft.target)];
  }
  let sides = $state(untrack(() => sidesOf(last ?? defaultComparison(history))));
  let editing = $state.raw<ComparisonQuery | null>(null);
  let recentMenu = $state.raw<{ x: number; y: number; alignRight: boolean; row: HTMLButtonElement; id: string } | null>(null);
  let picker = $state(-1);
  let panel: HTMLDivElement;
  let buttons = $state<HTMLButtonElement[]>([]);
  let left = $state(0), top = $state(0), center = $state(0);
  const values = $derived(sides.map(s => s[s.kind]));
  const ids = $derived(values.map(v => revisionId(v, history)));
  const same = $derived(!!ids[0] && ids[0] === ids[1]);
  const missing = $derived(values.some((v, i) => v?.kind === "reference" && !ids[i]));
  const working = $derived(values[1]?.kind === "workingCopy");
  const draft: ComparisonDraft = $derived({ base: values[0]?.kind === "workingCopy" ? null : values[0], target: values[1] });

  function align() {
    const box = anchor.getBoundingClientRect();
    center = box.x + box.width / 2;
    left = Math.max(10, Math.min(center - 338, window.innerWidth - 686));
    top = box.bottom + 10;
  }
  $effect(() => {
    align();
    const observer = new ResizeObserver(align);
    observer.observe(anchor);
    if (anchor.parentElement) observer.observe(anchor.parentElement);
    return () => observer.disconnect();
  });
  onMount(() => buttons[0]?.focus({ preventScroll: true }));

  function dismiss() {
    buttons[picker]?.focus({ preventScroll: true });
    picker = -1;
  }
  function resetCheck() {
    attempt++;
    checking = false;
    problem = "";
  }
  function setKind(i: number, kind: Kind) {
    resetCheck();
    if (picker === i && sides[i].kind === kind) return dismiss();
    const next = { ...sides[i], kind };
    if (kind === "commit" && sides[i].kind === "reference" && ids[i]) {
      const id = ids[i]!;
      next.commit = { kind, id, summary: history.rows.find(r => r.id === id)?.summary ?? "" };
    }
    sides = sides.map((s, j) => i === j ? next : s);
    picker = picker >= 0 || kind === "commit" ? i : -1;
  }
  function pick(i: number, value: Choice) {
    resetCheck();
    sides = sides.map((s, j) => i === j ? { ...s, [value.kind]: value } : s);
    dismiss();
  }
  function select(i: number, value: string, row?: CompareCommit) {
    pick(i, row ? { kind: "commit", id: row.id, summary: row.summary } : { kind: "reference", ref: value });
  }
  function compare() {
    const { base, target } = draft;
    if (!base || !target || !canCompare(draft, history)) return;
    const source = editing ?? last;
    const unchanged = source && source.target.kind !== "workingCopy" && target.kind !== "workingCopy" &&
      revisionValue(source.base) === revisionValue(base) && revisionValue(source.target) === revisionValue(target);
    void launch($state.snapshot({ base, target, mode: unchanged ? source.mode : "tips" }));
  }
  // Match the saved identity across updates from other tabs, even if a commit title changes.
  function recentId({ base, target, mode }: ComparisonQuery) {
    return JSON.stringify([revisionValue(base), target.kind === "workingCopy" ? target.scope : revisionValue(target), mode]);
  }
  function showRecentMenu(event: MouseEvent | KeyboardEvent, entry: ComparisonQuery) {
    event.preventDefault();
    resetCheck();
    picker = -1;
    const row = event.currentTarget as HTMLButtonElement;
    const box = row.getBoundingClientRect();
    const point = event instanceof MouseEvent && (event.clientX || event.clientY)
      ? { x: event.clientX, y: event.clientY, alignRight: false } : { x: box.right, y: box.bottom, alignRight: true };
    recentMenu = { ...point, row, id: recentId(entry) };
  }
  function closeRecentMenu() {
    const row = recentMenu?.row;
    recentMenu = null;
    (row?.isConnected ? row : buttons[0])?.focus({ preventScroll: true });
  }
  const selected = $derived(recentMenu && recent.items.find(entry => recentId(entry) === recentMenu?.id));
  $effect(() => {
    if (recentMenu && !selected) closeRecentMenu();
  });
  function editRecent(entry: ComparisonQuery) {
    editing = entry;
    sides = sidesOf(entry);
    void tick().then(() => buttons[0]?.focus({ preventScroll: true }));
  }
  async function removeRecent(entry: ComparisonQuery) {
    const index = recent.items.indexOf(entry);
    if (!await recent.remove(entry)) return;
    await tick();
    if (!panel?.isConnected || document.activeElement !== document.body) return;
    const rows = panel.querySelectorAll<HTMLButtonElement>(".recent");
    (rows[Math.min(index, rows.length - 1)] ?? buttons[0])?.focus();
  }
  function recentEntries(entry: ComparisonQuery): MenuEntry[] {
    const { base, target, mode } = entry;
    const local = target.kind === "workingCopy";
    return [
      { kind: "item", label: "Edit Comparison", icon: menuIcons.edit, run: () => editRecent(entry) },
      { kind: "item", label: "Reverse Comparison", icon: "arrow-left-right", off: local,
        tooltip: local ? "Working Copy is only available on the right" : undefined,
        run: () => { if (!local) void launch(structuredClone({ base: target, target: base, mode })); } },
      { kind: "sep" },
      { kind: "item", label: "Remove from Recent", icon: "list-x", run: () => void removeRecent(entry) },
    ];
  }
  // A recent commit can be outside the loaded graph, or gone after garbage collection.
  async function launch(query: ComparisonQuery) {
    resetCheck();
    const token = attempt;
    if (!canCompare(query, history)) {
      sides = sidesOf(query);
      return;
    }
    checking = true;
    try {
      for (const value of [query.base, query.target]) {
        if (value.kind !== "commit" || history.rows.some(row => row.id === value.id)) continue;
        if (await scope.api.resolveCommit(value.id) !== value.id) {
          throw new Error("A commit is no longer available. Choose another one.");
        }
        if (token !== attempt) return;
        if (!value.summary) {
          const [row] = await scope.api.compareCandidates(value.id);
          if (row?.id === value.id) value.summary = row.summary;
        }
        if (token !== attempt) return;
      }
      if (token === attempt && scope.isActive()) onCompare(query);
    } catch (error) {
      if (token !== attempt) return;
      sides = sidesOf(query);
      problem = String(error);
    } finally {
      if (token === attempt) checking = false;
    }
  }
  function icon(value: Choice | null) {
    if (value?.kind === "workingCopy") return scopeIcon(value.scope);
    if (value?.kind === "commit") return "git-commit-horizontal";
    return value?.ref.startsWith("refs/tags/") ? "tag" : value?.ref.startsWith("refs/remotes/") ? "cloud" : "git-branch";
  }
  function label(value: Choice | null, kind?: Kind) {
    if (!value) return kind === "commit" ? "Select a commit…" : "Select a reference…";
    if (value.kind === "workingCopy") return "Working Copy";
    return value.kind === "reference" ? compareLabel(value.ref) : value.summary || "Untitled commit";
  }
  function tip(value: Choice | null) {
    if (!value) return;
    if (value.kind === "workingCopy") return value.scope === "allChanges" ? "Compare with files on disk" : "Compare with the Git index";
    if (value.kind === "commit") return label(value) + " · " + compareLabel(value.id);
    return value.ref;
  }
  function key(e: KeyboardEvent) {
    if (e.defaultPrevented || picker >= 0) return;
    const tab = e.key === "Tab";
    if (recentMenu) {
      if (tab) { e.preventDefault(); closeRecentMenu(); }
      return;
    }
    if (!tab && (!(e.target instanceof Element) || !e.target.closest(".recent") || !["ArrowUp", "ArrowDown"].includes(e.key))) return;
    const targets = [...panel.querySelectorAll<HTMLButtonElement>(tab ? "button:not(:disabled)" : ".recent")];
    if (!targets.length) return;
    e.preventDefault();
    const i = targets.findIndex(node => node === document.activeElement);
    targets[(i + (e.shiftKey || e.key === "ArrowUp" ? -1 : 1) + targets.length) % targets.length]?.focus();
  }
</script>

<svelte:window onresize={align} onkeydown={key} onpointerdown={e => {
  if (picker >= 0 && e.target instanceof Element && panel.contains(e.target) && !e.target.closest(".pick, .segmented button")) dismiss();
}} />

{#snippet endpoint(value: Choice | null, field?: Kind)}
  {const kind = $derived(field === "commit" ? "git-commit-horizontal" : icon(value))}
  <LucideIcon name={kind} size={15} color={!value ? "var(--text2)" : kind === "tag" ? "var(--tag-border)" : "var(--lane-0)"} />
  {#if field && value?.kind === "commit"}<span class="sha">{compareLabel(value.id)}</span>{/if}
  <span class={["value", { placeholder: !value }]}>
    {#if value && (kind === "git-branch" || kind === "cloud")}
      <BranchName name={label(value)} />
    {:else if field && value?.kind === "workingCopy"}
      {scopeLabel(value.scope)}
    {:else}
      {label(value, field)}
    {/if}
  </span>
{/snippet}

<button class="backdrop" tabindex="-1" aria-label="Dismiss comparison" onclick={onClose}></button>
<div role="dialog" aria-label="Custom Comparison" class={["panel", { context: !!recentMenu }]} aria-modal={picker < 0 && !recentMenu ? "true" : undefined}
  {@attach fromAction(popoverEscape, () => onClose)} bind:this={panel} style:left={left + "px"} style:top={top + "px"} style:--point={center - left + "px"}>
  <div class="body">
    <div class="heading">
      <span class="value"><strong>Custom Comparison</strong> in {name}</span>
      <button class="button primary" disabled={checking || !!problem || !canCompare(draft, history)} onclick={compare}>Compare</button>
    </div>
    {#if !history.head.commit}
      <div class="notice">No commits to compare yet.</div>
    {:else}
      <div class="pair">
        {#each sides as s, i (i)}
          {const value = $derived(values[i])}
          {const title = $derived(i ? "Compare" : "Base")}
          {#if i}
            <button class="toolbar-control swap" aria-label="Swap Base and Compare" disabled={working || !values[0] || !values[1]}
              data-tooltip={working ? "Working Copy is only available on the right" : "Swap"} onclick={() => { resetCheck(); sides = [{ ...sides[1], workingCopy: sides[0].workingCopy }, { ...sides[0], workingCopy: sides[1].workingCopy }]; }}>
              <LucideIcon name="arrow-left-right" size={16} />
            </button>
          {/if}
          <div class="side">
            <div>{title}</div>
            <div class="segmented" role="group" aria-label={title + " type"}>
              {#each kinds[i] as kind (kind)}
                <button aria-pressed={s.kind === kind} class={{ chosen: s.kind === kind }} onclick={() => setKind(i, kind)}>{labels[kind]}</button>
              {/each}
            </div>
            <button class="toolbar-control toolbar-picker pick" bind:this={buttons[i]}
              aria-label={value?.kind === "workingCopy" ? "Working Copy " + scopeLabel(value.scope) : title + " " + label(value, s.kind)}
              aria-haspopup={s.kind === "workingCopy" ? "menu" : "dialog"} aria-expanded={picker === i}
              onclick={() => picker === i ? dismiss() : picker = i} data-tooltip={tip(value)}>
              {@render endpoint(value, s.kind)}
              <LucideIcon name="chevron-down" size={13} />
            </button>
          </div>
        {/each}
      </div>
      {#if problem}<div class="notice" role="alert">{problem}</div>
      {:else if same || missing}
        <div class="notice" role="status">{same ? "Choose two different commits." : "A reference is no longer available. Choose another one."}</div>
      {/if}
      {#if recent.items.length}
        <div class="recents" role="group" aria-label="Recent Comparisons">
          <div class="recent-title">
            <LucideIcon name="clock" size={14} />Recent Comparisons
            <button class="button small text" aria-label="Clear Recent Comparisons"
              onclick={async () => { resetCheck(); if (await recent.clear()) buttons[0]?.focus({ preventScroll: true }); }}>Clear</button>
          </div>
          {#each recent.items as entry (recentId(entry))}
            {const mode = $derived(entry.target.kind === "workingCopy" ? scopeLabel(entry.target.scope) : entry.mode === "split" ? "From Common Ancestor" : "Tip to Tip")}
            <button class="recent" aria-haspopup="menu" aria-expanded={selected === entry}
              oncontextmenu={event => showRecentMenu(event, entry)}
              onkeydown={event => {
                if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) showRecentMenu(event, entry);
              }}
              onclick={() => void launch(structuredClone(entry))} data-tooltip={tip(entry.base) + " → " + tip(entry.target) + " · " + mode}>
              <span class="endpoint base">{@render endpoint(entry.base)}</span>
              <LucideIcon name="arrow-right" size={14} color="var(--text2)" />
              <span class="endpoint">{@render endpoint(entry.target)}<span class="recent-mode">{mode}</span></span>
            </button>
          {/each}
        </div>
      {/if}
      {#if recent.error}<p role="alert">{recent.error}</p>{/if}
    {/if}
  </div>
</div>

{#if recentMenu && selected}
  <Menu x={recentMenu.x} y={recentMenu.y} alignRight={recentMenu.alignRight}
    label="Recent Comparison" entries={recentEntries(selected)} onClose={closeRecentMenu} />
{:else if picker >= 0 && buttons[picker]}
  {const i = $derived(picker)}
  {const value = $derived(values[i])}
  {const other = $derived(values[1 - i])}
  {#key i + sides[i].kind}
    {#if value?.kind === "workingCopy"}
      <!-- Menu closes before running the action. Working Copy always belongs to Compare. -->
      <WorkingScopeMenu anchor={buttons[1]} selected={value.scope}
        onPick={scope => pick(1, { kind: "workingCopy", scope })} onClose={dismiss} />
    {:else}
      <ComparisonPicker {history} reference={sides[i].kind === "reference"} anchor={buttons[i]} otherId={ids[1 - i] ?? ""}
        field={{ label: i ? "Compare" : "Base", value: value ? revisionValue(value) : "",
          other: other && other.kind !== "workingCopy" ? revisionValue(other) : "" }}
        onPick={(value, row) => select(i, value, row)} onClose={dismiss} />
    {/if}
  {/key}
{/if}

<style>
  .placeholder { color: var(--text2); }
  .side .segmented > button.chosen {
    color: var(--text);
    font-weight: 400;
    background: var(--pearl-sheen), var(--pearl-base);
    box-shadow: var(--pearl-shadow);
    border-radius: 7px;
  }
  :global(:root[data-theme="dark"]) .side .segmented > button.chosen {
    color: color-mix(in srgb, var(--text) 70%, white);
    background: color-mix(in srgb, var(--text) 19%, var(--field));
    box-shadow: 0 1px 2.5px rgb(0 0 0 / 36%), inset 0 0 0 1px color-mix(in srgb, var(--text) 16%, transparent), inset 0 1px 0 rgb(255 255 255 / 10%);
  }
  :global(:root[data-contrast="more"]) .side .segmented > button.chosen {
    background: color-mix(in srgb, var(--text) 15%, var(--field));
    box-shadow: inset 0 0 0 1.5px var(--text);
  }
  .backdrop {
    position: fixed;
    inset: 0;
    z-index: 25;
    width: 100%;
    height: 100%;
    background: transparent;
  }
  /* Keep the outside-click layer behind the two fields and above the backdrop. */
  .panel:not(.context) + :global(.catcher) { z-index: 25; }
  .panel {
    position: fixed;
    z-index: 26;
    width: min(676px, calc(100vw - 20px));
    filter: drop-shadow(0 9px 18px #0002);
  }
  .panel::before {
    content: "";
    position: absolute;
    top: -6px;
    left: calc(var(--point) - 7px);
    width: 14px;
    height: 14px;
    background: var(--sheet);
    border-top: 1px solid var(--glass-border);
    border-left: 1px solid var(--glass-border);
    border-radius: 3px;
    transform: rotate(45deg);
    z-index: 1;
  }
  .body {
    background: var(--sheet);
    backdrop-filter: blur(32px) saturate(1.6);
    border: 1px solid var(--glass-border);
    border-radius: var(--radius-xl);
    padding: 19px 19px 15px;
    box-shadow: var(--shadow-sheet);
    max-height: calc(100vh - 106px);
    overflow: auto;
  }
  .heading {
    display: flex;
    align-items: center;
    gap: 12px;
    color: var(--text2);
    font-size: 14px;
    margin: -5px 0 12px;
  }
  strong { color: var(--text); font-weight: 600; }
  .pair {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 28px minmax(0, 1fr);
    align-items: end;
    gap: 6px;
  }
  .side { display: flex; flex-direction: column; gap: 10px; }
  .side, .value { min-width: 0; }
  .side > div:first-child { color: var(--text2); font-weight: 500; }
  .segmented > button {
    flex: 1;
    height: 23px;
    text-align: center;
    white-space: nowrap;
    min-width: 0;
  }
  .side:last-child .segmented > button:first-child { flex: 1.28; }
  .pick { width: 100%; color: var(--text); padding: 0 9px; }
  .value {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    text-align: left;
    flex: 1;
  }
  .sha { font-family: var(--mono); }
  .swap { width: 28px; padding: 0; justify-content: center; }
  .primary { flex: none; min-width: 96px; }
  .notice { color: var(--text2); margin-top: 15px; gap: 6px; }
  .recents { border-top: 1px solid var(--sep); margin-top: 16px; padding-top: 10px; }
  .recent-title, .endpoint { display: flex; align-items: center; gap: 7px; min-width: 0; }
  .recent-title, .recent-mode { color: var(--text2); font-size: var(--text-caption); }
  .recent-title { font-weight: 600; margin-bottom: 5px; height: 20px; }
  .recent-title button { margin-left: auto; margin-right: -6px; }
  .recent {
    width: calc(100% + 12px);
    margin: 0 -6px;
    padding: 0 6px;
    min-height: 28px;
    display: grid;
    grid-template-columns: minmax(0, 1fr) 14px minmax(0, 1fr);
    align-items: center;
    gap: 9px;
    border-radius: var(--radius-m);
    color: var(--text);
  }
  .endpoint .value { flex: 0 1 auto; }
  .endpoint { gap: 5px; }
  .endpoint.base { flex-direction: row-reverse; }
  .recent :global(svg) { flex: none; }
  .recent:hover, .recent:focus-visible, .recent[aria-expanded="true"] { background: var(--side-sel); }
  .recent[aria-expanded="true"] { font-weight: 600; }
  .recent-mode {
    flex: none;
    margin-inline-start: auto;
    padding-inline-start: 7px;
    text-align: right;
    white-space: nowrap;
    font-size: var(--text-small);
    font-weight: 500;
    color: color-mix(in srgb, var(--text2) 70%, var(--text));
  }
  @media (max-width: 535px) {
    .recent { align-items: start; padding-block: 4px; gap: 6px; }
    .recent > :global(svg) { margin-top: 2px; }
    .endpoint:not(.base) { display: grid; grid-template-columns: 15px minmax(0, 1fr); row-gap: 1px; }
    .recent-mode { grid-column: 2; white-space: normal; padding-inline-start: 0; }
  }
  @media (max-width: 620px) {
    .body { padding: 14px; }
  }
  @media (max-width: 590px) {
    .pair { grid-template-columns: 1fr; gap: 2px; }
    .swap { justify-self: center; transform: rotate(90deg); }
    .heading { margin-bottom: 12px; }
    .side { gap: 6px; }
  }
</style>
