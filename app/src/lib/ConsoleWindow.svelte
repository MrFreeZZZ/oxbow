<script lang="ts">
  // The Console window (⇧⌘U, as VS Code's Output): every process Oxbow ran, oldest at the top and the newest at the
  // bottom as in a terminal, with its output, exit code and how long it took. The commands Oxbow
  // runs for an action (checks, the secrets check, the snapshot for Undo) fold under it; reads of
  // the repository and the timer's fetches are quieter. Read-only: nothing here runs git.

  import { listen } from "@tauri-apps/api/event";
  import { tick } from "svelte";
  import { api } from "./api";
  import CommandWords from "./CommandWords.svelte";
  import ConsoleOutput from "./ConsoleOutput.svelte";
  import {
    CONSOLE_KEEP,
    afterClear,
    clock,
    consoleClearPlan,
    consoleClearTargets,
    consoleDays,
    consoleEntryFor,
    consoleEntryKey as keyOf,
    consoleRepoAt,
    duration,
    entryText,
    exitOf,
    failed,
    helperCommands,
    outputOpen,
    ownCommands,
    picked,
    retainedFolds,
    revealFolds,
    shows,
    trimmed,
    upsert,
    type ConsoleEntry,
    type ConsoleFilter,
    type ConsoleLine,
    type ConsoleRan,
    type ConsoleReference,
    type ConsoleRepos,
  } from "./console";
  import { mac } from "./keys";
  import { pressed } from "./shortcuts";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";

  /** An entry with the repository it is of, for All Repositories, and the log it is in. */
  type Shown = ConsoleEntry & { repo: string | null; log: string | null };
  /** What the core sends of each entry as it is filled and once it is done. */
  type Followed = { repo: string | null; log: string | null; entry: ConsoleEntry };
  /** This Repository follows the window used last; a picked one stays. */
  type Source = { kind: "current" } | { kind: "repo"; path: string | null; log?: string } | { kind: "all" };

  const CLOCK = "M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11M8 5v3l2 1.5";
  const CHECK = "M3.5 8.5 6.5 11.5 12.5 4.5";
  const TRASH = "M2.5 4.5h11M6 4.5V3a.8.8 0 0 1 .8-.8h2.4A.8.8 0 0 1 10 3v1.5M4 4.5l.7 8.6a1 1 0 0 0 1 .9h4.6a1 1 0 0 0 1-.9l.7-8.6";
  const INFO = "M8 1.8a6.2 6.2 0 1 0 0 12.4a6.2 6.2 0 1 0 0-12.4M8 7.2v4M8 4.8v.1";

  let repos = $state.raw<ConsoleRepos | null>(null);
  let source = $state<Source>({ kind: "current" });
  let entries = $state.raw<Shown[]>([]);
  let loaded = $state(false);
  // What the user did comes first; All and Background are a click away.
  let filter = $state<ConsoleFilter>("mine");
  let query = $state("");
  /** Outputs and folds opened or closed by a click, against how they start. */
  let flipped = $state(new Set<string>());
  /** Scrolled to the bottom: new entries keep it there. */
  let following = $state(true);
  let picker = $state<{ x: number; y: number } | null>(null);
  let clearing = $state<(ReturnType<typeof consoleClearPlan> & { problem?: string }) | null>(null);
  let clearInProgress = $state(false);
  let clearPrompt = 0;
  /** The picked entries, by {@link keyOf}, and the one a Shift-click picks from. */
  let selected = $state(new Set<string>());
  let anchor: string | null = null;
  let rowMenu = $state<{ x: number; y: number; text: string } | null>(null);
  let log = $state<HTMLDivElement>();
  let search = $state<HTMLInputElement>();
  let missingTarget = $state<ConsoleReference | null>(null);
  let pendingReveal: ConsoleReference | null = null;

  /** The path the source stands for; undefined for All Repositories. */
  const pinned = $derived(source.kind === "repo" ? consoleRepoAt(repos, source.path, source.log) : undefined);
  const path = $derived(source.kind === "current" ? (repos?.current ?? null) : source.kind === "repo" ? (pinned ? pinned.path : source.path) : undefined);
  const nameOf = (p: string | null) => consoleRepoAt(repos, p)?.name ?? (p ? (p.split(/[\\/]/).filter(Boolean).pop() ?? p) : "Outside Repositories");
  const sourceName = $derived(path === undefined ? "All Repositories" : nameOf(path));
  const pickerLabel = $derived(source.kind === "current" ? "This Repository" : sourceName);
  const shown = $derived(entries.filter((e) => shows(e, filter, query)));
  const picks = $derived(shown.filter((e) => selected.has(keyOf(e))));
  const commandTotal = $derived(shown.reduce((n, e) => n + e.commands.length, 0));
  const allCount = $derived(repos?.repos.reduce((n, r) => n + r.count, 0) ?? 0);
  /** The log of the repository at `p`; undefined while the list of logs has none for it. */
  const logOf = (p: string | null) => source.kind === "repo" && path === p && source.log
    ? source.log
    : consoleRepoAt(repos, p)?.log;

  /** The days of the shown entries, each with its entries in time order. */
  const days = $derived(consoleDays(shown));

  let generation = 0;
  /** What came while a load was on its way: laid over what it read once it is in. */
  let pending: Followed[] | null = null;
  async function load() {
    const mine = ++generation;
    const target = pendingReveal;
    pending ??= [];
    const next = await api.consoleRepos().catch(() => null);
    if (mine !== generation) return;
    repos = next;
    const paths: (string | null)[] = path === undefined ? (next?.repos.map((r) => r.path) ?? []) : [path];
    const lists = await Promise.all(
      paths.map((p) => {
        const log = logOf(p) ?? null;
        return api
          .consoleEntries(p, log ?? undefined)
          .then((list) => list.map((e): Shown => ({ ...e, repo: p, log })))
          .catch(() => [] as Shown[]);
      }),
    );
    if (mine !== generation) return;
    const late = pending ?? [];
    pending = null;
    entries = lists.flat().sort((a, b) => a.time - b.time);
    flipped = retainedFolds(flipped, entries, paths.map((p) => logOf(p) ?? null), next?.repos.map((r) => r.log));
    loaded = true;
    const exact = target && consoleEntryFor(entries, target);
    if (target) {
      pendingReveal = null;
      missingTarget = exact ? null : target;
    }
    following = !exact;
    for (const payload of late) take(payload, false);
    if (exact) await revealEntry(exact, mine);
    else await toBottom();
  }

  /** Show an entry the core sent, when it is of the shown source; `reload` when that may be
   *  one the list of logs doesn't know yet. */
  function take(payload: Followed, reload = true) {
    if (pending) {
      pending.push(payload);
      return;
    }
    if (missingTarget && keyOf({ ...payload.entry, log: payload.log }) === keyOf(missingTarget)) return;
    const known = path === undefined ? (repos?.repos.some((r) => r.log === payload.log) ?? false) : payload.log === (logOf(path) ?? null);
    // A repository new to All Repositories, or a source before its first entry.
    if (!known && reload && (path === undefined || (logOf(path) === undefined && payload.repo === path))) {
      pending = [payload];
      void load();
      return;
    }
    if (!known) return;
    // In All Repositories it shows under the repository listed for its log.
    const repo = path === undefined ? (repos?.repos.find((r) => r.log === payload.log)?.path ?? payload.repo) : path;
    const updated = upsert(entries, { ...payload.entry, repo, log: payload.log });
    entries = trimmed(updated, (e) => e.log);
    if (entries !== updated) flipped = retainedFolds(flipped, entries, [payload.log]);
    if (following) void toBottom();
  }

  async function toBottom() {
    await tick();
    if (log) log.scrollTop = log.scrollHeight;
  }

  function onScroll() {
    if (!log) return;
    following = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
  }

  $effect(() => {
    // The first load, and again when This Repository changes.
    void source;
    void load();
  });

  $effect(() => {
    const entry = listen<Followed>("console-entry", ({ payload }) => take(payload));
    const changed = listen("repo-changed", () => {
      if (source.kind === "current") void load();
    });
    let active = true;
    let reveals = Promise.resolve();
    function checkReveal() {
      reveals = reveals.then(async () => {
        if (!active) return;
        const reveal = await api.consoleReveal().catch(() => null);
        if (!active || !reveal) return;
        pendingReveal = reveal.target;
        missingTarget = null;
        filter = "all";
        query = "";
        selected = new Set();
        anchor = null;
        picker = null;
        rowMenu = null;
        dismissClear();
        entries = [];
        loaded = false;
        source = { kind: "repo", path: reveal.source.path, log: reveal.target.log };
      });
    }
    const reveal = listen("console-reveal", checkReveal);
    reveal.then(checkReveal).catch(() => {});
    return () => {
      active = false;
      entry.then((off) => off()).catch(() => {});
      changed.then((off) => off()).catch(() => {});
      reveal.then((off) => off()).catch(() => {});
    };
  });

  async function revealEntry(entry: Shown, mine: number) {
    const key = keyOf(entry);
    flipped = revealFolds(entry, flipped);
    selected = new Set([key]);
    anchor = key;
    await tick();
    if (mine !== generation) return;
    const row = log?.querySelector<HTMLElement>(`[data-entry-id="${entry.id}"][data-entry-time="${entry.time}"]`);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }

  const isOpen = (key: string, initially: boolean) => initially !== flipped.has(key);
  function flip(key: string) {
    const next = new Set(flipped);
    if (!next.delete(key)) next.add(key);
    flipped = next;
  }

  function chooseSource(next: Source) {
    pendingReveal = null;
    missingTarget = null;
    source = next;
  }

  function pickerEntries(): MenuEntry[] {
    const list: MenuEntry[] = [];
    const current = repos?.current;
    list.push({
      kind: "item",
      label: "This Repository",
      icon: menuIcons.folder,
      detail: current ? nameOf(current) : "No repository is open",
      run: () => chooseSource({ kind: "current" }),
    });
    const others = (repos?.repos ?? []).filter((r) => r.path !== current);
    if (others.length) list.push({ kind: "sep" });
    for (const repo of others) {
      // Two folders of one name tell apart by where they are.
      const twin = (repos?.repos ?? []).some((r) => r !== repo && r.name === repo.name);
      const where = twin && repo.path ? ` · ${repo.path.split(/[\\/]/).slice(-2, -1)[0] ?? repo.path}` : "";
      list.push({ kind: "item", label: repo.name, icon: repo.path ? menuIcons.folder : menuIcons.open, detail: entryCount(repo.count) + where, run: () => chooseSource({ kind: "repo", path: repo.path, log: repo.log }) });
    }
    list.push({ kind: "sep" }, { kind: "item", label: "All Repositories", icon: menuIcons.history, run: () => chooseSource({ kind: "all" }) });
    return list;
  }

  /** Ask which logs to clear, with them counted again: the list of logs is not kept up to date
   *  as entries come. A single source always starts with its own journal selected. */
  async function askClear() {
    if (clearInProgress) return;
    const mine = ++clearPrompt;
    const was = repos?.current;
    const requested = source;
    const { next, problem } = await api.consoleRepos().then(
      (next) => ({ next, problem: undefined }),
      (error) => ({ next: null, problem: String(error) }),
    );
    if (mine !== clearPrompt || clearInProgress || source !== requested) return;
    if (next) repos = next;
    if (source.kind === "current" && next && next.current !== was) void load();
    clearing = { ...consoleClearPlan(repos, path, source.kind === "repo" ? source.log : undefined), problem };
  }

  async function clearHistory() {
    const confirmation = clearing;
    if (!confirmation || confirmation.problem || clearInProgress) return;
    const targets = consoleClearTargets(confirmation).map(({ path, log }) => ({ path, log }));
    clearInProgress = true;
    try {
      await api.consoleClear(targets);
      if (clearing === confirmation) clearing = null;
      // Only running entries in these logs survive the clear.
      const logs = targets.map((target) => target.log);
      if (pending) pending = afterClear(pending, logs);
      flipped = retainedFolds(flipped, entries.filter((entry) => entry.running), logs);
    } catch (error) {
      if (clearing === confirmation) confirmation.problem = String(error);
    } finally {
      clearInProgress = false;
      await load();
    }
  }

  function dismissClear() {
    if (!clearInProgress) clearing = null;
  }

  /** Pick the entry clicked; Shift picks the run from the last one, ⌘ (Ctrl) adds or takes it away.
   *  A drag that selected text keeps it. */
  function pick(event: MouseEvent, entry: Shown) {
    if (!event.shiftKey && !window.getSelection()?.isCollapsed) return;
    const key = keyOf(entry);
    selected = picked(shown.map(keyOf), selected, anchor, key, { range: event.shiftKey, toggle: keyed(event) });
    if (!event.shiftKey) anchor = key;
  }

  function openRowMenu(event: MouseEvent, entry: Shown) {
    event.preventDefault();
    const key = keyOf(entry);
    // A right-click on one not picked picks it alone, as in Finder.
    if (!selected.has(key)) {
      selected = new Set([key]);
      anchor = key;
    }
    const text = window.getSelection()?.toString() ?? "";
    rowMenu = { x: event.clientX, y: event.clientY, text };
  }

  function rowMenuEntries(text: string): MenuEntry[] {
    const n = picks.length;
    const list: MenuEntry[] = [];
    if (text) list.push({ kind: "item", label: "Copy Selected Text", icon: menuIcons.copy, run: () => void copy(text) });
    list.push({ kind: "item", label: n > 1 ? `Copy ${n} Entries` : "Copy", icon: menuIcons.copy, keys: text ? undefined : mac ? "⌘C" : "Ctrl+C", run: copyPicked });
    return list;
  }

  const copy = (text: string) => navigator.clipboard.writeText(text).catch(() => {});
  function copyPicked() {
    if (!picks.length) return;
    void copy(picks.map((e) => entryText(e, source.kind === "all" ? nameOf(e.repo) : undefined)).join("\n\n") + "\n");
  }

  const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
  const entryCount = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "entry" : "entries"}`;
  const keyed = (event: KeyboardEvent | MouseEvent) => event.metaKey || event.ctrlKey;
</script>

<svelte:window
  onkeydown={(event) => {
    if (pressed("find", event)) {
      event.preventDefault();
      search?.focus();
      search?.select();
    } else if (event.key === "Escape" && clearing) {
      dismissClear();
    } else if (clearing || rowMenu || picker || (event.target as HTMLElement)?.closest?.("input, textarea")) {
      // Fields and sheets keep their own keys.
    } else if (keyed(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "c" && picks.length && window.getSelection()?.isCollapsed) {
      event.preventDefault();
      copyPicked();
    } else if (keyed(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a" && shown.length) {
      event.preventDefault();
      window.getSelection()?.removeAllRanges();
      selected = new Set(shown.map(keyOf));
    } else if (event.key === "Escape" && selected.size) {
      selected = new Set();
      anchor = null;
    }
  }}
/>

{#snippet output(lines: ConsoleLine[])}
  <ConsoleOutput {lines} />
{/snippet}

{#snippet command(ran: ConsoleRan)}
  <div class="cmd mono selectable"><span class="prompt">%</span> <CommandWords text={ran.display} /></div>
{/snippet}

<!-- Amber for the action's own commands; a check or a read often asks git what may not be there, so
     its exit code stays grey. -->
{#snippet status(ran: ConsoleRan, own: boolean)}
  {#if ran.running}
    <span class="spinner" aria-label="Running"></span>
  {:else if ran.stopped}
    <span class="badge">stopped</span>
  {:else if failed(ran)}
    <span class="badge" class:exit={own}>{ran.code === null ? "did not start" : `exit ${ran.code}`}</span>
  {/if}
{/snippet}

{#snippet ownCommand(entry: Shown, ran: ConsoleRan, i: number)}
  {@const lines = ran.output?.length ?? 0}
  {@const key = `${keyOf(entry)}:o${i}`}
  {@const open = isOpen(key, outputOpen(entry, ran))}
  <div class="own">
    {@render command(ran)}
    {#if entry.kind === "read"}{@render status(ran, false)}{/if}
  </div>
  {#if lines && open}
    {@render output(ran.output ?? [])}
  {/if}
  {#if lines && (!open || !outputOpen(entry, ran))}
    <button class="more" class:open aria-expanded={open} onclick={() => flip(key)}>
      <svg class="icon chev" viewBox="0 0 16 16"><path d="M6 4l4 4-4 4" /></svg>{open ? "Hide output" : plural(lines, "line") + " of output"}
    </button>
  {:else if !lines && entry.kind === "background" && !ran.running}
    <div class="more still">no output</div>
  {/if}
{/snippet}

{#snippet entryRow(entry: Shown)}
  {@const own = entry.kind === "read" && entry.commands.length > 1 ? [] : entry.kind === "read" ? entry.commands : ownCommands(entry)}
  {@const helpers = entry.kind === "read" && entry.commands.length > 1 ? entry.commands : helperCommands(entry)}
  {@const exit = exitOf(entry)}
  {@const foldKey = `${keyOf(entry)}:h`}
  {@const folded = !isOpen(foldKey, false)}
  <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_noninteractive_element_interactions (the row groups selectable output and its own buttons) -->
  <div
    class="entry"
    class:quiet={entry.kind !== "action"}
    class:failed={entry.failed}
    class:picked={selected.has(keyOf(entry))}
    data-entry-id={entry.id}
    data-entry-time={entry.time}
    role="group"
    aria-label={entry.title}
    tabindex="-1"
    onmousedown={(event) => {
      // Shift-click picks entries, not the text between them.
      if (event.shiftKey) event.preventDefault();
    }}
    onclick={(event) => pick(event, entry)}
    oncontextmenu={(event) => openRowMenu(event, entry)}
  >
    <span class="time mono">{clock(entry.time)}</span>
    <div class="body">
      <div class="head">
        <span class="title">{entry.title}</span>
        {#if source.kind === "all"}<span class="repo">{nameOf(entry.repo)}</span>{/if}
        {#if entry.kind === "background"}
          <span class="tag"><svg class="icon" viewBox="0 0 16 16"><path d={CLOCK} /></svg>background</span>
        {/if}
        {#if entry.gitoxide}<span class="gix">gitoxide{entry.commands.length ? "" : " · no git process"}</span>{/if}
        <span class="ms">{entry.running ? "running…" : duration(entry.millis)}</span>
        {#if entry.running}
          <span class="spinner" aria-label="Running"></span>
        {:else if entry.stopped}
          <span class="badge">stopped</span>
        {:else if entry.failed}
          <span class="badge exit">{exit === null ? "failed" : `exit ${exit}`}</span>
        {:else}
          <svg class="icon ok" viewBox="0 0 16 16" aria-label="Done"><path d={CHECK} /></svg>
        {/if}
      </div>
      {#if entry.note}<div class="note mono">{entry.note}</div>{/if}
      {#each own as ran, i (i)}
        {@render ownCommand(entry, ran, i)}
      {/each}
      {#if helpers.length}
        <button class="more" class:open={!folded} aria-expanded={!folded} onclick={() => flip(foldKey)}>
          <svg class="icon chev" viewBox="0 0 16 16"><path d="M6 4l4 4-4 4" /></svg>
          {#if entry.kind === "read"}{plural(helpers.length, "git command")}{:else}{plural(helpers.length, own.length ? "more command" : "command")} Oxbow ran for it{/if}
        </button>
        {#if !folded}
          <div class="helpers">
            {#each helpers as ran, i (i)}
              {@const key = `${keyOf(entry)}:h${i}`}
              {@const lines = ran.output?.length ?? 0}
              <button class="helper" class:roled={entry.kind !== "read"} disabled={!lines} aria-expanded={lines ? isOpen(key, false) : undefined} onclick={() => flip(key)} title={lines ? (isOpen(key, false) ? "Hide its output" : `Show its output: ${plural(lines, "line")}`) : "No output"}>
                {#if entry.kind !== "read"}<span class="role">{ran.role}</span>{/if}
                <span class="mono"><span class="prompt">%</span> <CommandWords text={ran.display} /></span>
                <span class="ms">{ran.running ? "running…" : duration(ran.millis)}</span>
                {@render status(ran, false)}
              </button>
              {#if lines && isOpen(key, false)}{@render output(ran.output ?? [])}{/if}
            {/each}
          </div>
        {/if}
      {/if}
    </div>
  </div>
{/snippet}

<div class="console" class:mac>
  <header data-tauri-drag-region>
    <div class="title" data-tauri-drag-region>Console<small>{sourceName}</small></div>
    <button
      class="toolbar-control toolbar-picker"
      aria-haspopup="menu"
      aria-expanded={!!picker}
      title={pickerLabel}
      onclick={(event) => {
        const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
        picker = picker ? null : { x: box.left, y: box.bottom + 6 };
      }}
    >
      <svg class="icon" viewBox="0 0 16 16"><path d={menuIcons.folder} /></svg>
      <span class="source-label">{pickerLabel}</span>
      <svg class="icon chevron" viewBox="0 0 16 16"><path d="M4.5 6.5 8 10l3.5-3.5" /></svg>
    </button>
    <div class="segmented" role="radiogroup" aria-label="Show">
      {#each [["all", "All"], ["mine", "My Actions"], ["background", "Background"]] as [value, label] (value)}
        <button role="radio" aria-checked={filter === value} class:on={filter === value} onclick={() => (filter = value as ConsoleFilter)}>{label}</button>
      {/each}
    </div>
    <label class="search search-control">
      <svg class="icon" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></svg>
      <input bind:this={search} type="search" aria-label="Filter commands and output" placeholder="Filter commands and output" bind:value={query} spellcheck="false" />
      {#if query}<button type="button" class="clear" onclick={() => { query = ""; }} aria-label="Clear the filter" title="Clear the filter">×</button>{/if}
    </label>
    <button class="toolbar-control" aria-label="Clear History…" title="Clear History…" disabled={clearInProgress || (!allCount && !entries.length)} onclick={askClear}>
      <svg class="icon" viewBox="0 0 16 16"><path d={TRASH} /></svg>
    </button>
  </header>

  {#if missingTarget}
    <div class="notice" role="status">This Console entry is no longer available.</div>
  {/if}

  <div class="log" bind:this={log} onscroll={onScroll}>
    {#if loaded && !shown.length}
      <div class="empty">
        {#if entries.length}
          Nothing here matches. Try another filter.
        {:else if path === undefined || path === null || repos?.current || source.kind !== "current"}
          Nothing ran yet in {sourceName}. Every git command Oxbow runs shows up here, with what it printed.
        {:else}
          Open a repository to see the git commands Oxbow runs in it.
        {/if}
      </div>
    {/if}
    {#each days as day (day.day)}
      <div class="day">{day.day}</div>
      {#each day.entries as entry (keyOf(entry))}
        {@render entryRow(entry)}
      {/each}
    {/each}
  </div>

  <footer>
    <span>{entryCount(shown.length)} · {plural(commandTotal, "command")}</span>
    <span class="dot-sep">·</span>
    <span>Keeps the last {CONSOLE_KEEP.toLocaleString("en-US")} for {path === undefined ? "each repository" : "this repository"}</span>
    <span class="spacer"></span>
    {#if following}
      <span class="live"><i></i>Follows new commands</span>
    {:else}
      <button class="link" onclick={() => ((following = true), toBottom())}>Jump to Latest</button>
    {/if}
  </footer>

  {#if picker}
    <Menu x={picker.x} y={picker.y} label="Repository" entries={pickerEntries()} onClose={() => (picker = null)} />
  {/if}

  {#if rowMenu}
    <Menu x={rowMenu.x} y={rowMenu.y} label="Entry" entries={rowMenuEntries(rowMenu.text)} onClose={() => (rowMenu = null)} />
  {/if}

  {#if clearing}
    {@const onlyCount = clearing.only?.count ?? 0}
    {@const count = clearing.repos.reduce((n, repo) => n + repo.count, 0)}
    <div class="dim" role="presentation" onclick={dismissClear}></div>
    <div class="sheet" role="dialog" aria-modal="true" aria-labelledby="clear-title">
      <h2 id="clear-title">Do you really want to clear the console history?</h2>
      <p>The commands and their output go away for good. Your commits, branches and the Undo history stay as they are.</p>
      <div class="choices" role="radiogroup" aria-label="Clear">
        <button role="radio" aria-checked={!clearing.all} disabled={clearInProgress || !onlyCount} onclick={() => clearing && (clearing.all = false)}>
          <span class="radio" class:on={!clearing.all}></span>Only {clearing.only?.name ?? nameOf(path === undefined ? repos?.current ?? null : path)}<small>{entryCount(onlyCount)}</small>
        </button>
        <button role="radio" aria-checked={clearing.all} disabled={clearInProgress} onclick={() => clearing && (clearing.all = true)}>
          <span class="radio" class:on={clearing.all}></span>All repositories<small>{entryCount(count)} in {clearing.repos.length}</small>
        </button>
      </div>
      <div class="info">
        <svg class="icon" viewBox="0 0 16 16"><path d={INFO} /></svg>
        {#if clearing.problem}
          <span role="alert">{clearing.problem} Close this dialog and reopen Clear History to try again.</span>
        {:else}
          <span>Oxbow keeps the last {CONSOLE_KEEP.toLocaleString("en-US")} entries per repository on its own, so clearing is only needed when you want a clean log.</span>
        {/if}
      </div>
      <div class="buttons">
        <button class="button" disabled={clearInProgress} onclick={dismissClear}>Cancel</button>
        <button class="button primary danger" disabled={clearInProgress || !!clearing.problem || !(clearing.all ? count : onlyCount)} onclick={clearHistory}>Clear History</button>
      </div>
    </div>
  {/if}
</div>

<style>
  .console {
    height: 100%;
    display: flex;
    flex-direction: column;
    background: var(--win);
    position: relative;
  }
  header {
    height: 56px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: 0 14px 0 18px;
    border-bottom: 0.5px solid var(--sep);
  }
  /* Room for the traffic lights, which macOS draws over the bar. */
  .mac header {
    padding-left: 92px;
  }
  .title {
    font-weight: 600;
    font-size: var(--text-body);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
  }
  .title small {
    font-weight: 400;
    color: var(--text2);
    font-size: var(--text-small);
    margin-left: 6px;
  }
  .spacer {
    flex: 1;
  }
  header .toolbar-picker {
    margin-left: auto;
  }
  .source-label {
    max-width: 13ch;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  header .toolbar-picker .chevron {
    width: 10px;
    height: 10px;
    margin-left: -2px;
  }
  header .toolbar-picker .icon {
    width: 14px;
    height: 14px;
  }
  .segmented button {
    height: 24px;
    padding: 0 var(--space-2);
    font-size: var(--text-small);
  }
  .search {
    width: 220px;
    min-width: 64px;
    flex-shrink: 1;
  }
  .log {
    flex: 1;
    min-height: 0;
    overflow: auto;
    background: var(--term);
    padding-bottom: 12px;
  }
  .empty {
    margin: 60px auto;
    max-width: 380px;
    text-align: center;
    color: var(--text2);
    line-height: 1.5;
  }
  .day {
    position: sticky;
    top: 0;
    z-index: 1;
    padding: 10px 18px 6px;
    font-size: var(--text-caption);
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
    color: var(--term-dim);
    background: var(--term);
  }
  .entry {
    display: grid;
    grid-template-columns: max-content minmax(0, 1fr);
    column-gap: 18px;
    padding: 8px 18px;
    border-top: 0.5px solid var(--term-border);
  }
  /* Picked: a soft grey wash, as other lists that are not the graph. */
  .entry.picked {
    background: var(--hover-wash);
  }
  .entry:focus {
    outline: 1px solid var(--accent);
    outline-offset: -1px;
  }
  .notice {
    padding: var(--space-2) 18px;
    background: var(--hover-wash);
    border-bottom: 0.5px solid var(--sep);
    color: var(--text2);
  }
  /* Commands, their output and the times follow Diff & Text › Console & Activity; the time column
     grows with them, so it never runs into the titles. */
  .mono {
    font-family: var(--term-font);
  }
  .time {
    color: var(--term-dim);
    font-size: calc(var(--term-size) - 1px);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
    padding-top: 2px;
  }
  .head {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
    font-size: var(--text-small);
    color: var(--text2);
  }
  .head .title {
    font-size: var(--text-small);
    color: var(--text);
    font-weight: 600;
  }
  .quiet .head .title {
    color: var(--text2);
    font-weight: 500;
  }
  .ms {
    color: var(--term-dim);
    font-size: var(--text-caption);
  }
  .ok {
    width: 13px;
    height: 13px;
    color: var(--term-dim);
  }
  .tag {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-size: var(--text-caption);
    color: var(--term-dim);
  }
  .tag .icon {
    width: 11px;
    height: 11px;
  }
  .gix {
    font-size: var(--text-caption);
    color: var(--term-dim);
    border: 0.5px solid var(--term-border);
    padding: 0 7px;
    border-radius: var(--radius-pill);
  }
  .repo {
    font-size: var(--text-caption);
    color: var(--accent-ink);
    background: var(--accent-quiet);
    padding: 1px 7px;
    border-radius: var(--radius-pill);
  }
  .badge {
    font-size: var(--text-caption);
    font-weight: 500;
    color: var(--text2);
    background: var(--field);
    padding: 1px 7px;
    border-radius: var(--radius-pill);
    white-space: nowrap;
  }
  /* A failure is amber, never red: red is for what can't be undone. */
  .badge.exit {
    color: var(--orange);
    background: var(--orange-soft);
  }
  .spinner {
    width: 11px;
    height: 11px;
    border-radius: 50%;
    border: 1.5px solid var(--term-border);
    border-top-color: var(--accent);
    animation: spin 0.8s linear infinite;
  }
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
  .note {
    margin-top: 3px;
    color: var(--term-dim);
    font-style: italic;
    font-size: var(--term-size);
    white-space: pre-wrap;
  }
  .own {
    display: flex;
    align-items: baseline;
    gap: 8px;
  }
  .cmd {
    margin-top: 3px;
    color: var(--term-git);
    font-size: var(--term-size);
    line-height: var(--term-line);
    white-space: pre-wrap;
    word-break: break-word;
    text-indent: -1.3em;
    padding-left: 1.3em;
  }
  .prompt {
    color: var(--term-dim);
  }
  .quiet .cmd,
  .quiet .cmd :global(span),
  .quiet .cmd :global(button) {
    color: var(--term-dim) !important;
  }
  .more {
    margin-top: 3px;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: var(--text-caption);
    color: var(--term-dim);
    border-radius: var(--radius-xs);
  }
  button.more:hover,
  .more.open {
    color: var(--text2);
  }
  .more.still {
    display: block;
  }
  .more .chev {
    width: 10px;
    height: 10px;
    transition: transform 0.15s ease;
  }
  .more.open .chev {
    transform: rotate(90deg);
  }
  .helpers {
    margin-top: 3px;
    padding-left: 14px;
    border-left: 2px solid var(--term-border);
    display: flex;
    flex-direction: column;
  }
  .helper {
    display: flex;
    align-items: baseline;
    gap: 10px;
    padding: 2px 6px 2px 0;
    border-radius: var(--radius-xs);
    white-space: normal;
    color: var(--term-dim);
  }
  .helper:not(:disabled):hover {
    background: var(--term-button);
  }
  .helper .role {
    flex: 0 0 130px;
    font-size: var(--text-caption);
  }
  .helper .mono {
    font-size: var(--term-size);
    line-height: var(--term-line);
    word-break: break-word;
  }
  /* Quieter than the action's own commands: there to check, not to read first. */
  .helper .mono {
    opacity: 0.72;
  }
  .helper .mono :global(.bold) {
    font-weight: 400;
  }

  footer {
    height: 34px;
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 16px;
    border-top: 0.5px solid var(--sep);
    font-size: var(--text-caption);
    color: var(--text2);
    white-space: nowrap;
    overflow: hidden;
  }
  .dot-sep {
    color: var(--term-dim);
  }
  .live {
    display: inline-flex;
    align-items: center;
    gap: 5px;
  }
  .live i {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--accent);
  }
  .link {
    color: var(--accent-text);
    font-size: var(--text-caption);
  }

  .dim {
    position: absolute;
    inset: 56px 0 0 0;
    background: var(--dim);
    z-index: 5;
  }
  .sheet {
    position: absolute;
    left: 50%;
    top: 96px;
    transform: translateX(-50%);
    z-index: 6;
    width: min(440px, calc(100% - 32px));
    padding: 22px 22px 18px;
    border-radius: var(--radius-sheet);
    background: var(--sheet);
    -webkit-backdrop-filter: blur(30px) saturate(1.8);
    backdrop-filter: blur(30px) saturate(1.8);
    border: 0.5px solid var(--glass-border);
    box-shadow: var(--shadow-sheet);
  }
  .sheet h2 {
    margin: 0 0 6px;
    font-size: var(--text-heading);
    font-weight: 600;
  }
  .sheet p {
    margin: 0 0 14px;
    color: var(--text2);
    line-height: 1.45;
  }
  .choices {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 4px;
    margin-bottom: 12px;
    border-radius: var(--radius-l);
    background: var(--panel);
    border: 0.5px solid var(--panel-border);
  }
  .choices button {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 7px 10px;
    border-radius: var(--radius-m);
  }
  .choices button:disabled {
    opacity: 0.45;
  }
  .choices small {
    margin-left: auto;
    color: var(--text2);
    font-size: var(--text-small);
  }
  .radio {
    width: 16px;
    height: 16px;
    flex-shrink: 0;
    border-radius: 50%;
    border: 1.5px solid var(--text2);
    opacity: 0.6;
  }
  .radio.on {
    border: 5px solid var(--accent);
    opacity: 1;
  }
  .info {
    display: flex;
    gap: 8px;
    margin-bottom: 16px;
    color: var(--text2);
    font-size: var(--text-small);
    line-height: 1.4;
  }
  .info .icon {
    width: 14px;
    height: 14px;
    margin-top: 1px;
  }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
