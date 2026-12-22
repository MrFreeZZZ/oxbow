<script lang="ts">
  import { fromAction } from "svelte/attachments";
  import CheckboxMark from "./CheckboxMark.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { onDestroy, tick, untrack, type ComponentProps } from "svelte";
  import { lane } from "./format";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { modal } from "./modal";
  import DeepRecoveryView from "./DeepRecoveryView.svelte";
  import type OperationLog from "./OperationLog.svelte";
  import OperationLogFilters from "./OperationLogFilters.svelte";
  import { filterSteps, reflogKey, riskyKinds, stepDates } from "./operationLogFilters";
  import { operationLogMenu, type OperationActions } from "./operationLogMenu";
  import OperationChanges from "./OperationChanges.svelte";
  import { SnapshotComparisonState } from "./snapshotComparison.svelte";
  import OperationOverview from "./OperationOverview.svelte";
  import OperationSavedFiles from "./OperationSavedFiles.svelte";
  import OperationTable from "./OperationTable.svelte";
  import { dayGroup, nextOperationUpdate, snapshotLabel, stepTarget, type OperationColumn } from "./operationLogView";
  import { cannotRestore, entryIcon, isRedo, unreadable } from "./oplog.svelte";
  import { popoverEscape } from "./popoverEscape";
  import { defaults, prefs } from "./prefs.svelte";
  import { useRepoScope } from "./repoScope";
  import ReflogView from "./ReflogView.svelte";
  import type { HistoryRow, OpEntry, ReflogEntry } from "./types";

  const scope = useRepoScope();
  const { api, confirm, oplog, isActive } = scope;
  let { colorOf, moveColor, lookup, branchName, copy, onCommit, onBranchAt, ...props }: ComponentProps<typeof OperationLog> & {
    colorOf: (branch: string) => number;
    moveColor: (entry: ReflogEntry) => number;
    lookup: (id: string) => HistoryRow | undefined;
    branchName: string | null;
    copy: OperationActions["copy"];
    onCommit: (sha: string) => void;
    onBranchAt: (sha: string) => void;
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
  const comparison = new SnapshotComparisonState(scope);
  const target = $derived(steps.expanded ? stepTarget(oplog.entries, steps.expanded) : null);
  let panel = $state<HTMLDivElement>();
  let changesPane = $state<OperationChanges>();
  let zoom = $state.raw<{ height: number; restore?: () => void } | null>(null);
  let deepView = $state<DeepRecoveryView>();
  let reflogView = $state<ReflogView>();
  let jump = $state<HTMLButtonElement>();
  let options = $state(false);
  $effect(() => {
    if (!writable) options = false;
  });

  let toolsHeight = $state(0);
  let foldHeight = $state(0);
  let optionsButton = $state<HTMLButtonElement>();
  let dialog = $state<HTMLDivElement>();
  let menu = $state.raw<{ anchor?: HTMLElement; x?: number; y?: number; entry?: OpEntry; entries: OpEntry[] }>();
  let hidden = $state.raw<{ anchor: HTMLElement; id: string }>();
  let now = $state(Math.floor(Date.now() / 1000));
  const today = $derived(new Date(now * 1000).setHours(0, 0, 0, 0) / 1000);
  const filters = $derived(steps.filters);
  const filtered = $derived(!!(filters.text || filters.kind || filters.branch || filters.risky || filters.failed || steps.date !== "Any date"));
  const bounds = $derived(stepDates(steps.date, new Date(today * 1000)));
  let search = $state(untrack(() => filters.text));
  $effect(() => {
    const next = filters.text;
    if (!next) { search = ""; return; }
    const timer = setTimeout(() => search = next, 130);
    return () => clearTimeout(timer);
  });
  const kind = $derived(filters.kind), filterBranch = $derived(filters.branch);
  const risky = $derived(filters.risky), failed = $derived(filters.failed);
  const criteria = $derived({ text: search, kind, branch: filterBranch, risky, failed });
  const visible = $derived(bounds ? filterSteps(oplog.entries, { ...criteria, ...bounds }) : []);
  const groupFor = $derived.by(() => {
    const date = today;
    const days = new Map<number, ReturnType<typeof dayGroup>>();
    return (time: number) => dayGroup(time, date, days);
  });
  const rows = $derived(visible.map(entry => ({
    key: entry.id, entry, group: layout.days ? groupFor(entry.time) : undefined,
  })));
  const isDeep = $derived(view.tab === "deep");
  const isReflog = $derived(view.tab === "reflog");
  const log = $derived(view.reflog);
  const moves = $derived(log.entries.map(entry => ({
    key: reflogKey(entry), entry, group: layout.days ? groupFor(entry.time) : undefined,
  })));
  const active = $derived(isReflog ? log : steps);
  const groups = $derived([...new Set((isReflog ? moves : rows).flatMap(row => row.group ? [row.group.key] : []))]);
  const allFolded = $derived(groups.length > 0 && groups.every(key => active.collapsed.includes(key)));
  const branch = (entry: OpEntry) => entry.headAfter.branch ?? "Detached";
  const clock = $derived(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", second: layout.seconds ? "2-digit" : undefined }));
  const date = (seconds: number) => new Date(seconds * 1000).toLocaleString();

  $effect(() => {
    untrack(() => oplog.loadOnOpen());
  });

  // Only Compare with Now reads the live working copy.
  $effect.pre(() => {
    const version = props.version ?? 0;
    if (!target || view.tab !== "steps") {
      comparison.invalidate();
      zoom = null;
      if (!steps.expanded) steps.details = "overview";
    } else if ((steps.details === "now" || steps.details === "saved") && !oplog.entries[target.later].before.worktree) {
      comparison.invalidate();
      zoom = null;
      steps.details = "overview";
    } else if (steps.details === "now" && panel) {
      void comparison.load(target, version);
    } else {
      comparison.invalidate();
    }
  });
  $effect(() => {
    if (!panel) zoom = null;
  });
  onDestroy(() => comparison.invalidate());

  function retry() {
    if (!target) return;
    comparison.invalidate();
    void comparison.load(target, props.version ?? 0);
  }

  function toggleZoom() {
    if (!panel) return;
    if (!zoom) {
      zoom = { height: panel.offsetHeight, restore: changesPane?.savePosition() };
    } else {
      const previous = zoom;
      zoom = null;
      previous.restore?.();
    }
  }

  let keepDays = $state(untrack(() => prefs.get("oxbow.undo.keepDays")));

  // Refresh after the backend's inclusive retention boundary, and update day headings at midnight.
  $effect(() => {
    const { next, refresh } = nextOperationUpdate(oplog.entries, keepDays, now);
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      timer = setTimeout(() => {
        const current = Math.floor(Date.now() / 1000);
        if (current < next) return schedule();
        now = current;
        if (current >= refresh) void oplog.load();
      }, Math.max(1, next * 1000 - Date.now() + 50));
    }
    schedule();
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
    if (isDeep) return deepView?.escape() ?? false;
    if (isReflog) {
      if (reflogView?.closeDetails()) return true;
      if (!log.filters.text) return false;
      view.updateReflog({ text: "" });
      return true;
    }
    if (zoom) {
      toggleZoom();
      return true;
    }
    if (table?.closeDetails()) return true;
    if (!filters.text) return false;
    steps.filters = { ...filters, text: "" };
    return true;
  }

  export function focusFileFilter() {
    deepView?.focusFileFilter();
  }

  export function focusRow() {
    if (isDeep) deepView?.focusRow();
    else if (isReflog) reflogView?.focusRow();
    else table?.focusRow();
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

  function changeSource(tab: "steps" | "reflog" | "deep") {
    options = false;
    menu = undefined;
    view.tab = tab;
  }

  const busy = $derived(!!confirm.request || oplog.loading);
  const unread = $derived(oplog.entriesError ? "The Operation Log can’t be read now" : null);

  function blocked(entry: OpEntry, after: boolean) {
    const reason = after ? oplog.restoreReason(entry, stepTarget(oplog.entries, entry.id)?.later ?? 0) : cannotRestore(entry, false);
    return unread ?? reason ?? (busy ? "Wait for the current operation to finish." : null);
  }

  async function write(entries: OpEntry[], id: string | null) {
    if (busy || unread || !isActive()) return;
    const owner = view;
    const tab = owner.tab;
    const { selected, expanded, details } = steps;
    const opened = panel;
    const request = await oplog.prepareWrite(entries, id);
    if (!isActive() || !screen?.isConnected || view !== owner || view.tab !== tab || confirm.request ||
        selected !== steps.selected || expanded !== steps.expanded || details !== steps.details || opened !== panel) return;
    if (!request) {
      if (!oplog.entriesError) confirm.say("The Operation Log changed. Review the steps and try again.", "warn");
      return;
    }
    oplog.open = false;
    if (opened && id === expanded && details === "now") {
      request.after = () => {
        if (opened === panel && opened.isConnected && view === owner && steps.expanded === id && steps.details === details) table?.closeDetails();
      };
    }
    props.run(request);
  }

  export function undoLatest(redo: boolean) {
    const latest = oplog.entries[0];
    if (unread) return confirm.say(unread, "error");
    if (redo && (!latest || !isRedo(latest))) return confirm.say("Nothing to redo: the newest step isn’t an undo.");
    if (!latest) return confirm.say("Nothing to undo yet.");
    const reason = blocked(latest, false);
    if (reason) return confirm.say(reason, "warn");
    return write(oplog.entries, latest.id);
  }

  function actionsFor(entries: OpEntry[], entry: OpEntry, after: boolean): OperationActions {
    const redo = !after && isRedo(entry);
    return {
      busy,
      label: after ? "Restore to Here…" : redo ? "Redo…" : "Undo…",
      icon: after ? "history" : redo ? "rotate-cw" : "undo-2",
      reason: blocked(entry, after),
      write: () => write(entries, entry.id),
      compare: () => { oplog.open = false; props.onCompare(entry, after); },
      series: () => { oplog.open = false; props.onSeries(entry); },
      saved: () => {
        if (stepTarget(oplog.entries, entry.id)?.after !== after) {
          confirm.say("The Operation Log changed. Review the steps and try again.", "warn");
          return;
        }
        void reveal(entry.id, "saved");
      },
      copy, show: onCommit, branch: onBranchAt,
    };
  }

  function menuItems(entries: OpEntry[], entry?: OpEntry): MenuEntry[] {
    if (isDeep) return [
      { kind: "item", label: "Clear Filters", icon: "list-x", run: () => view.filterDeep({ text: "", size: "all" }) },
      { kind: "item", label: "Collapse All", icon: "chevrons-down-up", off: !view.deep.expanded, run: () => view.deep.expanded = null },
    ];
    if (isReflog) return [
      { kind: "item", label: "Refresh Git Reflog", icon: "rotate-cw", off: log.loading, run: () => oplog.loadReflog(view) },
      { kind: "item", label: "Clear Filters", icon: "list-x", run: () => view.filter() },
    ];
    if (entry) {
      const target = stepTarget(entries, entry.id);
      if (!target) return [];
      return operationLogMenu(entry, target.after, actionsFor(entries, entry, target.after));
    }
    return [{
      kind: "item", label: "Clear Log…", icon: menuIcons.drop, danger: true,
      off: !!unread || busy || !entries.length, run: () => write(entries, null),
    }];
  }

  function rowMenu(entry: OpEntry, event: MouseEvent) {
    event.preventDefault();
    menu = { x: event.clientX, y: event.clientY, entry, entries: oplog.entries };
  }

  async function reveal(id: string, details: "overview" | "saved" = "overview") {
    const row = rows.find(row => row.key === id);
    if (!row || !isActive() || view.tab !== "steps") return;
    zoom = null;
    steps.collapsed = steps.collapsed.filter(key => key !== row.group?.key);
    steps.details = details;
    steps.selected = steps.expanded = id;
    await tick();
    void table?.focusRow(id);
  }

  function selectPoint(id: string, anchor: HTMLElement) {
    if (!visible.some(entry => entry.id === id)) hidden = { id, anchor };
    else void reveal(id);
  }
</script>

<section bind:this={screen} class="screen" aria-label="Operation Log">
    <div class="tools" bind:offsetHeight={toolsHeight}>
      <div class="segmented" role="tablist" aria-label="Source">
        <button role="tab" aria-selected={view.tab === "steps"} onclick={() => changeSource("steps")}>Oxbow</button>
        <button role="tab" aria-selected={isReflog} onclick={() => changeSource("reflog")}>Git Reflog</button>
        <button role="tab" aria-selected={isDeep} onclick={() => changeSource("deep")}>Deep Recovery</button>
      </div>
      {#if isDeep}
        <span class="status" role="status">
          {#if oplog.scanning}{oplog.scanning}
          {:else if oplog.scanStopped}Scan stopped
          {:else if oplog.scanError}Scan failed
          {:else if oplog.scanCompleted !== null}
            <LucideIcon name="check" size={16} color="var(--green)" />
            Scan complete · {clock.format(oplog.scanCompleted)}
          {/if}
        </span>
        {#if oplog.scanning}
          <button class="button" onclick={() => oplog.stopScan()}>Stop</button>
        {:else}
          <button class="button" onclick={() => oplog.scan(view)}>
            <LucideIcon name="refresh-cw" size={16} />
            {oplog.recovery || oplog.scanStopped || oplog.scanError ? "Scan Again" : "Scan"}
          </button>
        {/if}
      {:else}
        {#key view.tab}<OperationLogFilters />{/key}
        {@render viewButtons()}
      {/if}
    </div>
    {#if !isDeep}
    <div class="fold" bind:offsetHeight={foldHeight}>
      {#if isReflog}
        <button role="switch" aria-checked={!log.filters.allMoves} onclick={() => view.updateReflog({ allMoves: !log.filters.allMoves })}>
          <span class={["switch", { on: !log.filters.allMoves }]}></span> Lost only
        </button>
        <span class="lost-count" role="status">
          <LucideIcon name="git-branch" size={16} color="var(--orange)" />
          {log.loading ? "Reading…" : log.lostTotal.toLocaleString("en-US") + (log.lostTotal === 1 ? " lost commit" : " lost commits")}
        </span>
      {:else}
        <button role="switch" aria-checked={filters.risky} onclick={() => steps.filters = { ...filters, risky: !filters.risky }}>
          <LucideIcon name="triangle-alert" size={16} color="var(--orange)" />
          Only risky <span class={["switch", { on: filters.risky }]}></span>
        </button>
        <button role="switch" aria-checked={filters.failed} onclick={() => steps.filters = { ...filters, failed: !filters.failed }}>
          <LucideIcon name="circle-x" size={16} />
          Failed <span class={["switch", { on: filters.failed }]}></span>
        </button>
        {#if filtered}
          <button class="link" onclick={() => { view.clearStepFilters(); void tick().then(focusRow); }}>Clear Filters</button>
        {/if}
      {/if}
      <span class="grow"></span>
      <button disabled={!groups.length && !active.expanded} onclick={() => {
        active.expanded = null;
        active.collapsed = allFolded ? [] : groups;
      }}>
        <LucideIcon name={allFolded ? "chevrons-up-down" : "chevrons-down-up"} size={13} />
        {allFolded ? "Expand All" : "Collapse All"}
      </button>
    </div>
    {/if}
    {#if options}
      <div class="catcher" role="presentation" onclick={closeOptions}></div>
      <div class="options" role="dialog" aria-modal="true" aria-label="View Options" tabindex="-1" bind:this={dialog} {@attach fromAction(modal)} {@attach fromAction(popoverEscape, () => closeOptions)}
        style:--below-tools={toolsHeight + foldHeight + "px"}>
        <strong>Row density</strong>
        <div class="segmented" role="radiogroup" aria-label="Row density">
          {#each [true, false] as compact}
            <button role="radio" aria-checked={layout.compact === compact} disabled={!writable} onclick={() => save({ compact })}>
              {compact ? "Compact" : "Comfortable"}
            </button>
          {/each}
        </div>
        {#if !isDeep}
        <hr />
        <button class="group" role="switch" aria-checked={layout.days} disabled={!writable} onclick={() => save({ days: !layout.days })}>
          Group by date <span class={["switch", { on: layout.days }]}></span>
        </button>
        <hr />
        <strong>Columns</strong>
        {#each optional as [key, label]}
          {#if !isReflog || key === "time"}{@render check(key, label)}{/if}
        {/each}
        <hr />
        {@render check("seconds", "Show seconds")}
        {/if}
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
    {#if isDeep}
      <DeepRecoveryView bind:this={deepView} compact={layout.compact} {copy} {viewButtons} bind:toolsHeight={foldHeight}
        onShow={props.onShow} onBranch={props.onBranch} onRestore={props.onRestore} />
    {:else if isReflog}
      <ReflogView bind:this={reflogView} rows={moves} {clock} {today} compact={layout.compact} time={columns.find(c => c.key === "time")}
        {lookup} {moveColor} {branchName} {copy} {onCommit} onShow={props.onShow} onBranch={props.onBranch}
        version={props.version ?? 0} onDeep={() => changeSource("deep")} />
    {:else}
    {#if oplog.entriesError}
      <div class="notice" role="alert">{unreadable(oplog.entriesError)}
        {oplog.entries.length ? "Showing the last successful read." : ""}
        <button class="link" disabled={oplog.loading} onclick={() => oplog.load()}>{oplog.loading ? "Reading…" : "Retry"}</button>
      </div>
    {/if}

    <OperationTable bind:this={table} {rows} {columns} onContext={rowMenu} tip={oplog.entries[0]?.id} compact={layout.compact} state={steps} label="Operations"
      name={entry => entry.title} empty={oplog.loading ? "Reading Operation Log…"
        : oplog.entries.length ? "No matching operations." : oplog.entriesError ? "" : "No recorded steps yet. Git Reflog shows commit and branch moves from other apps."}>
      {#snippet cell(entry, column)}
        {#if column === "time"}
          <span class="mono" data-tooltip={date(entry.time)}>{clock.format(entry.time * 1000)}</span>
        {:else if column === "operation"}
          <LucideIcon name={entryIcon(entry)} size={16} color={riskyKinds.has(entry.kind) ? "var(--orange)" : undefined} />
          {#if entry.failed}<span class="warn" data-tooltip="Stopped half way">Failed</span>{/if}
          <span class="truncate" data-tooltip={entry.title + (entry.detail ? " · " + entry.detail : "")}>
            {entry.title}{#if entry.detail}<span class="detail"> · {entry.detail}</span>{/if}
          </span>
        {:else if column === "branch"}
          {#if entry.headAfter.branch}
            <LucideIcon name="git-branch" size={16} color={lane(colorOf(branch(entry)))} />
          {/if}
          <span class="truncate" data-tooltip={branch(entry)}>{branch(entry)}</span>
        {:else if column === "head"}
          <span class="mono" data-tooltip={entry.headAfter.commit ?? "No commit yet"}>{entry.headAfter.commit?.slice(0, 7) ?? "Unborn"}</span>
        {:else if column === "snapshot"}
          <span class={["snapshot", { warn: entry.expires - now < 86400 }]} data-tooltip={"Expires " + date(entry.expires)}>
            <LucideIcon name="layers" size={16} />
            {snapshotLabel(entry.expires, now)}
          </span>
        {/if}
      {/snippet}
      {#snippet actions(entry)}
        {#if entry === oplog.entries[0] && steps.expanded !== entry.id}
          {const action = $derived(actionsFor(oplog.entries, entry, false))}
          <button class="button mini undo" disabled={!!action.reason} data-tooltip={action.reason ?? action.label}
            onclick={action.write}>{action.label}</button>
        {:else}
          <button class="toolbar-control" aria-label="Actions for {entry.title}" aria-haspopup="menu"
            onclick={e => menu = { anchor: e.currentTarget, entry, entries: oplog.entries }}>
            <LucideIcon name="ellipsis" size={16} />
          </button>
        {/if}
      {/snippet}
      {#snippet details(entry)}
        {#if target && target.id === entry.id}
          {const actions = $derived(actionsFor(oplog.entries, entry, target.after))}
          {const changes = $derived(steps.details === "changes")}
          {const live = $derived(steps.details === "now" && !!entry.before.worktree)}
          <div style:height={zoom ? zoom.height + "px" : undefined}>
            <div class={["detail-panel", { zoomed: !!zoom }]} bind:this={panel}>
              <div class="tabs">
                <button aria-current={steps.details === "overview" ? "page" : undefined} onclick={() => { zoom = null; steps.details = "overview"; }}>Overview</button>
                <button aria-current={changes ? "page" : undefined} onclick={() => steps.details = "changes"}>Changes</button>
                {#if entry.before.worktree}
                  <button aria-current={live ? "page" : undefined} onclick={() => steps.details = "now"}>Compare with Now</button>
                  <button aria-current={steps.details === "saved" ? "page" : undefined} onclick={actions.saved}>Saved Files</button>
                {/if}
                {#if changes || live}
                  <div class="segmented" role="radiogroup" aria-label="Diff layout">
                    {#each ["unified", "split"] as mode}
                      <button role="radio" aria-checked={prefs.get("oxbow.diff.layout") === mode}
                        onclick={() => prefs.set("oxbow.diff.layout", mode === "split" ? "split" : "unified")}>
                        {mode === "split" ? "Side by Side" : "Unified"}
                      </button>
                    {/each}
                  </div>
                  {const label = $derived(zoom ? "Exit expanded view" : "Expand changes")}
                  <button class="toolbar-control" data-tooltip={label} aria-label={label} onclick={toggleZoom}>
                    <LucideIcon name={zoom ? "minimize-2" : "maximize-2"} size={16} />
                  </button>
                {:else if steps.details === "overview" && entry.rewrites?.length}
                  <button class="series" onclick={actions.series}>
                    <LucideIcon name="git-compare-arrows" size={16} /> Compare Series
                  </button>
                {/if}
              </div>
              {#if changes || live}
                {#key steps.details}
                  <OperationChanges bind:this={changesPane} {entry} {target} {actions} {live} {comparison} color={colorOf(branch(entry))} {retry} />
                {/key}
              {:else if steps.details === "saved" && entry.before.worktree}
                {#key target.after}
                  <OperationSavedFiles {entry} after={target.after} {copy} />
                {/key}
              {:else}
                <OperationOverview {entry} {target} all={oplog.entries} {actions} {clock} {colorOf} onSelect={selectPoint} />
              {/if}
            </div>
          </div>
        {/if}
      {/snippet}
    </OperationTable>

    <footer>
      <span role="status">{rows.length.toLocaleString("en-US")}{filtered ? " of " + oplog.entries.length.toLocaleString("en-US") : ""}
        {oplog.entries.length === 1 ? "operation" : "operations"}</span>
      <span class="grow"></span>
      <button class="link" disabled={!oplog.entries.length} onclick={e => {
        if (visible[0] !== oplog.entries[0]) jump = e.currentTarget;
        else table?.latest();
      }}>
        <LucideIcon name="arrow-up" size={16} /> Jump to Latest
      </button>
      <button class="retention" data-tooltip="Open Recovery in Settings. Untracked files over 50 MB and files git ignores are not in snapshots."
        onclick={() => api.openSettings("undo-history").catch(error => confirm.fail(error))}>
        <LucideIcon name="settings" size={16} />
        {keepDays}-day retention
        <LucideIcon name="chevron-down" size={16} />
      </button>
    </footer>
    {#if jump}
      <Menu anchor={jump} label="Jump to Latest" entries={[
        { kind: "note", label: "Filters hide the latest operation." },
        { kind: "item", label: "Clear Filters and Jump to Latest", icon: menuIcons.up, run: clearAndJump },
      ]} onClose={() => { jump?.focus(); jump = undefined; }} />
    {/if}
    {#if hidden}
      {const point = $derived(hidden)}
      <Menu anchor={point.anchor} label="Hidden Operation" entries={[
        { kind: "note", label: "Filters hide this operation." },
        { kind: "item", label: "Clear Filters and Show Operation", icon: menuIcons.history, run: () => { view.clearStepFilters(); void reveal(point.id); } },
      ]} onClose={() => { point.anchor.focus(); hidden = undefined; }} />
    {/if}
    {/if}
    {#if menu}
      <Menu anchor={menu.anchor} x={menu.x} y={menu.y} label={menu.entry ? "Operation Actions" : "More Actions"}
        entries={menuItems(menu.entries, menu.entry)} onClose={() => {
          if (menu?.anchor?.isConnected) menu.anchor.focus();
          else if (steps.selected) void table?.focusRow(steps.selected);
          menu = undefined;
        }} />
    {/if}
</section>

{#snippet viewButtons()}
  <button class="toolbar-control toolbar-picker" aria-label="View Options" data-tooltip="View Options" aria-haspopup="dialog"
    bind:this={optionsButton} disabled={!writable} aria-expanded={options} onclick={() => {
      options = !options;
      if (options) void tick().then(() => (dialog?.querySelector<HTMLButtonElement>('[aria-checked="true"]:enabled') ?? dialog)?.focus());
    }}>
    <LucideIcon name="sliders-horizontal" size={16} />
  </button>
  <button class="toolbar-control" aria-label="More Actions" data-tooltip="More Actions" aria-haspopup="menu" onclick={e => menu = { anchor: e.currentTarget, entries: oplog.entries }}>
    <LucideIcon name="ellipsis" size={16} />
  </button>
{/snippet}

{#snippet check(key: typeof optional[number][0] | "seconds", label: string)}
  <label><CheckboxMark on={layout[key]}><input type="checkbox" checked={layout[key]} disabled={!writable} onchange={() => save({ [key]: !layout[key] })} /></CheckboxMark>{label}</label>
{/snippet}

<style>
  .screen { display: flex; flex-direction: column; min-height: 0; min-width: 0; flex: 1; }
  .screen { position: relative; border-top: 1px solid var(--sep); }
  .detail-panel { padding: 0 var(--space-6) var(--space-3) 40px; margin-inline: 5px; box-shadow: inset 0 -0.5px var(--sep); }
  .tabs, .tabs > button { display: flex; align-items: center; gap: var(--space-2); }
  .tabs { gap: 0; border-bottom: 1px solid var(--sep); flex-wrap: wrap; }
  .tabs > button:not(.toolbar-control) { padding-inline: var(--space-5); min-height: 32px; }
  .tabs [aria-current] { box-shadow: inset 0 -2px var(--accent); font-weight: 600; }
  .tabs button:hover { background: var(--row-hover); }
  .tabs .segmented, .tabs > button.series { margin-left: auto; }
  .tabs > button.series:not(.toolbar-control) { padding-inline: var(--space-2); color: var(--accent-text); }
  .tabs .toolbar-control { margin-left: var(--space-2); }
  .screen:has(:global(.zoomed)) { contain: layout; }
  .screen:has(:global(.zoomed)) > :global(:not(.zoomed)) { visibility: hidden; }
  .detail-panel.zoomed {
    visibility: visible; position: fixed; inset: 0; z-index: 3; margin: 0; padding: var(--space-3);
    display: flex; flex-direction: column; overflow: auto;
  }
  @media (max-width: 900px) {
    .detail-panel, .tabs > button:not(.toolbar-control) { padding-inline: var(--space-2); }
  }
  .status { display: flex; align-items: center; gap: var(--space-2); margin-left: auto; }
  .tools, footer, footer button, .fold button, .snapshot, label, .group {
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
  .lost-count { display: flex; align-items: center; gap: var(--space-2); font-size: var(--text-small); }
  .fold [role=switch] + button, .lost-count { border-left: 1px solid var(--sep); padding-left: var(--space-4); }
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
  .options :global(.checkbox-mark) { margin-right: 3px; }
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
  .button.undo { width: min(60px, 100%); padding: 0; border: 1px solid var(--orange); border-radius: var(--radius-s); }
  footer { height: 42px; border-top: 1px solid var(--sep); font-size: var(--text-small); }
  .retention { border-left: 1px solid var(--sep); padding-left: 14px; margin-left: 6px; }
  .link { color: var(--accent-text); }
  @media (max-width: 1000px) {
    .tools .segmented button { min-width: 0; }
  }
</style>
