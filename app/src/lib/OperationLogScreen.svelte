<script lang="ts">
  import { tick, untrack, type ComponentProps } from "svelte";
  import { lane } from "./format";
  import { actionIcons } from "./icons";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { modal } from "./modal";
  import OperationLog from "./OperationLog.svelte";
  import OperationLogFilters from "./OperationLogFilters.svelte";
  import { filterSteps, riskyKinds, stepDates } from "./operationLogFilters";
  import OperationTable from "./OperationTable.svelte";
  import { dayGroup, nextOperationUpdate, snapshotLabel, stepTarget, type OperationColumn } from "./operationLogView";
  import { cannotRestore, clearRequest, entryIcon, isRedo, restoreRequest, undoRequest, unreadable } from "./oplog.svelte";
  import { popoverEscape } from "./popoverEscape";
  import { defaults, prefs } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";
  import type { OpEntry } from "./types";
  import WhyNote from "./WhyNote.svelte";

  const { api, confirm, oplog } = useRepoScope();
  let { colorOf, settingsIcon, ...props }: Omit<ComponentProps<typeof OperationLog>, "screen"> & {
    colorOf: (branch: string) => number; settingsIcon: string;
  } = $props();

  const view = $derived(oplog.screen);
  const steps = $derived(view.steps);
  const layoutKey = "oxbow.operationLog.layout";
  type Layout = typeof defaults[typeof layoutKey];
  const layout = $derived({ ...defaults[layoutKey], ...prefs.get(layoutKey) });
  const writable = $derived(prefs.loaded && !prefs.unreadable);
  const optional = [
    ["time", "Time", 4], ["branch", "Branch", 3], ["head", "HEAD", 2],
    ["snapshot", "Snapshot", 1], ["actions", "Actions", 5],
  ] as const;
  const columns = $derived.by(() => {
    const list: OperationColumn[] = [];
    for (const [key, label, priority] of optional) {
      if (key === "branch") list.push({ key: "operation", label: "Operation" });
      if (!layout[key]) continue;
      const field = `${key}Width` as const;
      list.push({ key, label, priority, width: layout[field], resize: writable ? width => save({ [field]: width }) : undefined });
    }
    return list;
  });

  function save(changes: Partial<Layout>) {
    if (writable) void prefs.set(layoutKey, { ...layout, ...changes });
  }

  let table = $state<OperationTable<OpEntry>>();
  let screen = $state<HTMLElement>();
  let legacy = $state<HTMLDivElement>();
  let jump = $state<HTMLButtonElement>();
  let options = $state(false);
  $effect(() => {
    if (!writable) options = false;
  });

  let toolsHeight = $state(0);
  let foldHeight = $state(0);
  let optionsButton = $state<HTMLButtonElement>();
  let dialog = $state<HTMLDivElement>();
  let menu = $state.raw<{ anchor: HTMLElement; entry?: OpEntry }>();
  let now = $state(Math.floor(Date.now() / 1000));
  const today = $derived(new Date(now * 1000).setHours(0, 0, 0, 0) / 1000);
  const filters = $derived(steps.filters);
  const filtered = $derived(!!(filters.text || filters.kind || filters.branch || filters.risky || filters.failed || steps.date !== "Any date"));
  const bounds = $derived(stepDates(steps.date, new Date(today * 1000)));
  const visible = $derived(filterSteps(oplog.entries, { ...filters, ...bounds }));
  const rows = $derived(visible.map(entry => ({
    key: entry.id, entry, group: layout.days ? dayGroup(entry.time, today) : undefined,
  })));
  const groups = $derived([...new Set(rows.flatMap(row => row.group ? [row.group.key] : []))]);
  const allFolded = $derived(groups.length > 0 && groups.every(key => steps.collapsed.includes(key)));
  const branch = (entry: OpEntry) => entry.headAfter.branch ?? "Detached";
  const clock = $derived(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: layout.seconds ? "2-digit" : undefined }));
  const date = (seconds: number) => new Date(seconds * 1000).toLocaleString();

  $effect(() => {
    untrack(() => oplog.loadOnOpen());
  });

  let keepDays = $state(untrack(() => prefs.get("oxbow.undo.keepDays")));

  // Refresh after the backend's inclusive retention boundary, and update day headings at midnight.
  $effect(() => {
    if (view.tab !== "steps") return;
    const { next, refresh } = nextOperationUpdate(oplog.entries, keepDays, now);
    const timer = setTimeout(() => {
      now = Math.floor(Date.now() / 1000);
      if (now >= refresh) void oplog.load();
    }, Math.max(1, next * 1000 - Date.now()));
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const days = prefs.get("oxbow.undo.keepDays");
    if (days !== keepDays) {
      keepDays = days;
      void oplog.load();
    }
  });

  export function escape(event: KeyboardEvent, search?: HTMLInputElement) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return false;
    if (target !== search && (!screen?.contains(target) || target.closest("input, textarea, select, [contenteditable], [role=tree], [role=dialog]"))) return false;
    if (!window.getSelection()?.isCollapsed) return false;
    if (table?.closeDetails()) return true;
    if (!filters.text) return false;
    steps.filters = { ...filters, text: "" };
    return true;
  }

  export function focusReflog() {
    const field = legacy?.querySelector<HTMLInputElement>('input[type="search"]');
    field?.focus();
    field?.select();
  }

  export function focusRow() {
    table?.focusRow();
  }

  async function clearAndJump() {
    view.clearStepFilters();
    await tick();
    table?.latest();
  }

  function closeOptions() {
    options = false;
    optionsButton?.focus();
  }

  function changeSource(tab: "reflog" | "deep") {
    options = false;
    menu = undefined;
    view.tab = tab;
  }

  function blocked(entry: OpEntry, after: boolean) {
    return oplog.entriesError ? "The Operation Log can’t be read now" : cannotRestore(entry, after);
  }

  function actionsFor(entry: OpEntry) {
    const target = stepTarget(oplog.entries, entry.id);
    if (!target) return [];
    const { after } = target;
    const reason = blocked(entry, after);
    const actions = [{
      label: "Compare", aria: `Compare ${after ? "after" : "before"} “${entry.title}” with now`,
      run: () => { oplog.open = false; props.onCompare(entry, after); },
      reason: null as string | null,
    }];
    if (entry.rewrites?.length) actions.push({
      label: "Compare Series", aria: `Compare the series “${entry.title}” rewrote`,
      run: () => { oplog.open = false; props.onSeries(entry); }, reason: null,
    });
    const label = after ? "Restore to Here" : isRedo(entry) ? "Redo" : "Undo";
    actions.push({
      label, aria: after ? `Restore to right after “${entry.title}”` : label, reason,
      run: () => {
        const current = stepTarget(oplog.entries, entry.id);
        if (!current || current.after !== after || blocked(entry, after)) return;
        oplog.open = false;
        props.run(after ? restoreRequest(entry, current.later) : undoRequest(entry));
      },
    });
    return actions;
  }

  function menuItems(entry?: OpEntry): MenuEntry[] {
    if (entry) return actionsFor(entry).map(action => ({
      kind: "item", label: action.label, run: action.run, detail: action.reason ?? undefined, off: !!action.reason,
    }));
    return [{
      kind: "item", label: "Clear Log…", icon: menuIcons.drop, danger: true,
      off: !!oplog.entriesError || !oplog.entries.length,
      run: () => {
        if (!oplog.entriesError && oplog.entries.length) props.run(clearRequest(oplog.entries.length));
      },
    }];
  }
</script>

<section bind:this={screen} class="screen" aria-label="Operation Log">
  {#if view.tab !== "steps"}
    <div class="legacy" bind:this={legacy}><OperationLog {...props} screen={view} /></div>
  {:else}
    <div class="tools" bind:offsetHeight={toolsHeight}>
      <div class="segmented" role="tablist" aria-label="Source">
        <button role="tab" aria-selected="true">Oxbow</button>
        <button role="tab" aria-selected="false" onclick={() => changeSource("reflog")}>Git Reflog</button>
        <button role="tab" aria-selected="false" onclick={() => changeSource("deep")}>Deep Recovery</button>
      </div>
      <OperationLogFilters />
      <button class="toolbar-control toolbar-picker" aria-label="View Options" title="View Options" aria-haspopup="dialog"
        bind:this={optionsButton} disabled={!writable} aria-expanded={options} onclick={() => {
          options = !options;
          if (options) void tick().then(() => (dialog?.querySelector<HTMLButtonElement>('[aria-checked="true"]:enabled') ?? dialog)?.focus());
        }}>
        <svg class="icon" viewBox="0 0 24 24"><path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4" /></svg>
      </button>
      <button class="toolbar-control" aria-label="More Actions" title="More Actions" aria-haspopup="menu" onclick={e => menu = { anchor: e.currentTarget }}>
        {@render dots()}
      </button>
    </div>
    <div class="fold" bind:offsetHeight={foldHeight}>
      <button role="switch" aria-checked={filters.risky} onclick={() => steps.filters = { ...filters, risky: !filters.risky }}>
        <svg class="icon warn" viewBox="0 0 16 16"><path d={actionIcons.warn} /></svg>
        Only risky <span class="switch" class:on={filters.risky}></span>
      </button>
      <button role="switch" aria-checked={filters.failed} onclick={() => steps.filters = { ...filters, failed: !filters.failed }}>
        <svg class="icon" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" /><path d="M6 6l4 4M6 10l4-4" /></svg>
        Failed <span class="switch" class:on={filters.failed}></span>
      </button>
      {#if filtered}
        <button class="link" onclick={() => { view.clearStepFilters(); void tick().then(focusRow); }}>Clear Filters</button>
      {/if}
      <span class="grow"></span>
      <button disabled={!groups.length && !steps.expanded} onclick={() => {
        steps.expanded = null;
        steps.collapsed = allFolded ? [] : groups;
      }}>
        <svg class="icon" viewBox="0 0 16 16"><path d={allFolded ? "M4 4l4 4 4-4M4 8l4 4 4-4" : "M4 8l4-4 4 4M4 12l4-4 4 4"} /></svg>
        {allFolded ? "Expand All" : "Collapse All"}
      </button>
    </div>
    {#if options}
      <div class="catcher" role="presentation" onclick={closeOptions}></div>
      <div class="options" role="dialog" aria-modal="true" aria-label="View Options" tabindex="-1" bind:this={dialog} use:modal use:popoverEscape={closeOptions}
        style:--below-tools={toolsHeight + foldHeight + "px"}>
        <strong>Row density</strong>
        <div class="segmented" role="radiogroup" aria-label="Row density">
          {#each [true, false] as compact}
            <button role="radio" aria-checked={layout.compact === compact} disabled={!writable} onclick={() => save({ compact })}>
              {compact ? "Compact" : "Comfortable"}
            </button>
          {/each}
        </div>
        <hr />
        <button class="group" role="switch" aria-checked={layout.days} disabled={!writable} onclick={() => save({ days: !layout.days })}>
          Group by date <span class="switch" class:on={layout.days}></span>
        </button>
        <hr />
        <strong>Columns</strong>
        {#each optional as [key, label]}{@render check(key, label)}{/each}
        <hr />
        {@render check("seconds", "Show seconds")}
        <hr />
        <button class="link reset" disabled={!writable} onclick={() => prefs.reset(layoutKey)}>Reset View</button>
      </div>
    {/if}

    {#if prefs.failure?.key === layoutKey}
      <div class="notice" role="alert">Couldn’t save the layout. {prefs.failure.error}
        <button class="link" disabled={!writable} onclick={() => prefs.retry()}>Retry</button>
        <button class="link" onclick={() => prefs.failure = null}>Dismiss</button>
      </div>
    {/if}
    {#if prefs.unreadable}<div class="notice" role="alert">View options are unavailable. {prefs.unreadable}</div>{/if}
    {#if oplog.entriesError}
      <div class="notice" role="alert">{unreadable(oplog.entriesError)}
        {oplog.entries.length ? "Showing the last successful read." : ""}
        <button class="link" disabled={oplog.loading} onclick={() => oplog.load()}>{oplog.loading ? "Reading…" : "Retry"}</button>
      </div>
    {/if}

    <OperationTable bind:this={table} {rows} {columns} compact={layout.compact} state={steps} label="Operations"
      name={entry => entry.title} empty={oplog.loading ? "Reading Operation Log…"
        : oplog.entries.length ? "No matching operations." : oplog.entriesError ? "" : "No recorded steps yet. Git Reflog shows commit and branch moves from other apps."}>
      {#snippet cell(entry, column)}
        {#if column === "time"}
          <span class="mono" title={date(entry.time)}>{clock.format(entry.time * 1000)}</span>
        {:else if column === "operation"}
          <svg class="icon" class:warn={riskyKinds.has(entry.kind)} viewBox="0 0 16 16"><path d={entryIcon(entry)} /></svg>
          {#if entry.failed}<span class="warn" title="Stopped half way">Failed</span>{/if}
          <span class="truncate" title={entry.title + (entry.detail ? " · " + entry.detail : "")}>
            {entry.title}{#if entry.detail}<span class="detail"> · {entry.detail}</span>{/if}
          </span>
        {:else if column === "branch"}
          {#if entry.headAfter.branch}
            <svg class="icon" viewBox="0 0 16 16" style:color={lane(colorOf(branch(entry)))}><path d={menuIcons.branch} /></svg>
          {/if}
          <span class="truncate" title={branch(entry)}>{branch(entry)}</span>
        {:else if column === "head"}
          <span class="mono" title={entry.headAfter.commit ?? "No commit yet"}>{entry.headAfter.commit?.slice(0, 7) ?? "Unborn"}</span>
        {:else if column === "snapshot"}
          <span class="snapshot" class:warn={entry.expires - now < 86400} title={"Expires " + date(entry.expires)}>
            <svg class="icon" viewBox="0 0 16 16"><path d={actionIcons.box} /></svg>
            {snapshotLabel(entry.expires, now)}
          </span>
        {/if}
      {/snippet}
      {#snippet actions(entry)}
        <button class="toolbar-control" aria-label="Actions for {entry.title}" aria-haspopup="menu"
          onclick={e => { steps.selected = entry.id; menu = { anchor: e.currentTarget, entry }; }}>
          {@render dots()}
        </button>
      {/snippet}
      {#snippet details(entry)}
        {@const actions = actionsFor(entry)}
        {@const reason = actions.at(-1)?.reason}
        <div class="overview">
          <strong>{entry.title}</strong>
          {#if entry.detail}<span>{entry.detail}</span>{/if}
          {#if entry.failed}<span class="warn">Stopped half way</span>{/if}
          <span class="detail">{date(entry.time)} · {branch(entry)} · {entry.headAfter.commit ?? "Unborn"} · Expires {date(entry.expires)}</span>
          {#if reason}<WhyNote text={reason} />{/if}
          <div class="buttons">
            {#each actions as action, i}
              <button class="button small" class:primary={i === actions.length - 1} aria-label={action.aria}
                disabled={!!action.reason} title={action.reason ?? action.aria} onclick={action.run}>{action.label}</button>
            {/each}
          </div>
        </div>
      {/snippet}
    </OperationTable>

    <footer>
      <span role="status">{rows.length.toLocaleString("en-US")}{#if filtered} of {oplog.entries.length.toLocaleString("en-US")}{/if}
        {oplog.entries.length === 1 ? "operation" : "operations"}</span>
      <span class="grow"></span>
      <button class="link" disabled={!oplog.entries.length} onclick={e => {
        if (visible[0] !== oplog.entries[0]) jump = e.currentTarget;
        else table?.latest();
      }}>
        <svg class="icon" viewBox="0 0 16 16"><path d={menuIcons.up} /></svg> Jump to Latest
      </button>
      <button class="retention" title="Open Undo history in Settings. Untracked files over 50 MB and files git ignores are not in snapshots."
        onclick={() => api.openSettings("undo-history").catch(error => confirm.fail(error))}>
        <svg class="icon" viewBox="0 0 16 16"><path d={settingsIcon} /></svg>
        {keepDays}-day retention
        <svg class="icon" viewBox="0 0 16 16"><path d="M4 6l4 4 4-4" /></svg>
      </button>
    </footer>
    {#if jump}
      <Menu anchor={jump} label="Jump to Latest" entries={[
        { kind: "note", label: "Filters hide the latest operation." },
        { kind: "item", label: "Clear Filters and Jump to Latest", run: clearAndJump },
      ]} onClose={() => { jump?.focus(); jump = undefined; }} />
    {/if}
    {#if menu && (!menu.entry || oplog.entries.includes(menu.entry))}
      <Menu anchor={menu.anchor} label={menu.entry ? "Operation Actions" : "More Actions"} entries={menuItems(menu.entry)}
        onClose={() => {
          if (menu?.anchor.isConnected) menu.anchor.focus();
          else if (menu?.entry) table?.focusRow(menu.entry.id);
          menu = undefined;
        }} />
    {/if}
  {/if}
</section>

{#snippet check(key: typeof optional[number][0] | "seconds", label: string)}
  <label><input type="checkbox" checked={layout[key]} disabled={!writable} onchange={() => save({ [key]: !layout[key] })} />{label}</label>
{/snippet}

{#snippet dots()}
  <svg class="icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h.1M8 8h.1M13 8h.1" stroke-width="2.5" /></svg>
{/snippet}

<style>
  .screen, .legacy { display: flex; flex-direction: column; min-height: 0; min-width: 0; flex: 1; }
  .screen { position: relative; border-top: 1px solid var(--sep); }
  .legacy { padding: var(--space-4) var(--space-4) 0; }
  .legacy > :global(*) { width: 100%; max-width: 880px; }
  .legacy :global(.list) { flex-grow: 1; max-height: none; }
  .legacy :global(.row) { border-radius: var(--radius-m); }
  .legacy :global(.row):hover { background: var(--row-hover); }
  .legacy :global(.foot) { margin-top: 0; padding: var(--space-3) 10px; }
  .tools, footer, footer button, .fold button, .buttons, .snapshot, label, .group {
    display: flex; align-items: center; gap: var(--space-2);
  }
  .tools, footer { padding-inline: var(--space-4); flex: none; }
  .tools { position: relative; min-height: 46px; flex-wrap: wrap; padding-block: var(--space-2); }
  .tools .segmented { margin-right: auto; }
  .grow { flex: 1; }
  .segmented button { flex: 1 0 auto; text-align: center; white-space: nowrap; padding-inline: var(--space-2); height: 24px; }
  .tools .segmented button { min-width: 100px; }
  .toolbar-control[aria-expanded=true] { background: var(--side-sel); color: var(--text); }
  .fold { display: flex; align-items: center; gap: var(--space-4); margin-inline: var(--space-4); min-height: 38px; border-top: 1px solid var(--sep); }
  .fold button { font-size: var(--text-small); }
  .fold [role=switch] + button { border-left: 1px solid var(--sep); padding-left: var(--space-4); }
  .fold button:not([role=switch]) .icon { width: 13px; }
  .catcher { position: fixed; inset: 0; z-index: 30; }
  .options {
    position: absolute; z-index: 31; top: var(--below-tools); right: var(--space-2); width: 230px;
    max-height: calc(100% - var(--below-tools) - var(--space-2));
    display: flex; flex-direction: column; overflow: auto; padding: var(--space-3) 14px;
    background: var(--menu-bg); color: var(--menu-fg); border: 0.5px solid var(--menu-border);
    -webkit-backdrop-filter: var(--menu-backdrop); backdrop-filter: var(--menu-backdrop);
    border-radius: var(--radius-xl); box-shadow: var(--shadow-pop);
  }
  .options > * { flex-shrink: 0; }
  .options strong { font-weight: 600; padding-bottom: 6px; }
  .options hr { border: 0; border-top: 1px solid var(--menu-border); width: 100%; margin: var(--space-2) 0; }
  .options label, .reset, .group { height: 24px; padding-inline: 3px; border-radius: var(--radius-s); }
  .options label:hover, .reset:hover, .group:hover { background: var(--row-hover); }
  .options input { width: 16px; height: 16px; margin: 0 3px 0 0; accent-color: var(--accent); }
  .group { justify-content: space-between; padding-inline: 0; }
  .switch { position: relative; width: 30px; height: 17px; border-radius: var(--radius-pill); background: var(--switch-off); }
  .switch.on { background: var(--accent); }
  .switch::after { content: ""; position: absolute; left: 2px; top: 2px; width: 13px; height: 13px; border-radius: 50%; background: white; }
  .switch.on::after { transform: translateX(13px); }
  .reset { text-align: left; }
  button:disabled { opacity: 0.45; }
  .notice { padding: 6px 16px; background: var(--hover-wash); border-bottom: 1px solid var(--sep); overflow-wrap: anywhere; }
  .notice button { margin-left: var(--space-2); }
  .truncate, .mono { overflow: hidden; text-overflow: ellipsis; }
  .detail { color: var(--text2); }
  .warn { color: var(--orange); }
  .overview {
    display: flex; flex-direction: column; gap: 6px; padding: var(--space-3) 40px;
    background: var(--field); overflow-wrap: anywhere; user-select: text;
  }
  .buttons { flex-wrap: wrap; margin-top: 4px; }
  footer { height: 42px; border-top: 1px solid var(--sep); font-size: var(--text-small); }
  .retention { border-left: 1px solid var(--sep); padding-left: 14px; margin-left: 6px; }
  .link { color: var(--accent-text); }
  @media (max-width: 1000px) {
    .tools .segmented button { min-width: 0; }
  }
</style>
