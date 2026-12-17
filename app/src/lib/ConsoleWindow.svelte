<script lang="ts">
  // The Console window (⇧⌘U, as VS Code's Output): every process Oxbow ran, oldest at the top and the newest at the
  // bottom as in a terminal, with its output, exit code and how long it took. The commands Oxbow
  // runs for an action (checks, the secrets check, the snapshot for Undo) fold under it; reads of
  // the repository and the timer's fetches are quieter. Read-only: nothing here runs git.

  import { listen } from "@tauri-apps/api/event";
  import { onDestroy, tick } from "svelte";
  import { api } from "./api";
  import ConsoleLog from "./ConsoleLog.svelte";
  import ConsoleDetails from "./ConsoleDetails.svelte";
  import FindField from "./FindField.svelte";
  import { defaults, prefs } from "./prefs.svelte";
  import { resizeSplitter } from "./resizeSplitter";
  import { copyStillValid, findEntries, findPattern, highlights, hitAt, markdown, selectAllEntries, type Layout, type Shown } from "./consoleView";
  import {
    CONSOLE_KEEP,
    afterClear,
    consoleClearPlan,
    consoleClearTargets,
    consoleEntryFor,
    consoleEntryKey as keyOf,
    consoleRepoAt,
    entryText,
    ownCommands,
    picked,
    retainedFolds,
    revealFolds,
    shows,
    trimmed,
    type ConsoleEntry,
    type ConsoleFilter,
    type ConsoleReference,
    type ConsoleRepos,
  } from "./console";
  import { mac } from "./keys";
  import { pressed } from "./shortcuts";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import LucideIcon, { type LucideName } from "./LucideIcon.svelte";

  /** What the core sends of each entry as it is filled and once it is done. */
  type Followed = { repo: string | null; log: string | null; entry: ConsoleEntry };
  /** This Repository follows the window used last; a picked one stays. */
  type Source = { kind: "current" } | { kind: "repo"; path: string | null; log?: string } | { kind: "all" };

  let repos = $state.raw<ConsoleRepos | null>(null);
  let source = $state<Source>({ kind: "current" });
  let entries = $state.raw<Shown[]>([]);
  let loaded = $state(false);
  let filter = $state<ConsoleFilter>("all");
  /** Outputs and folds opened or closed by a click, against how they start. */
  let flipped = $state.raw(new Set<string>());
  /** Scrolled to the bottom: new entries keep it there. */
  let following = $state(true);
  let clearing = $state<(ReturnType<typeof consoleClearPlan> & { problem?: string }) | null>(null);
  let clearInProgress = $state(false);
  let clearPrompt = 0;
  let missingTarget = $state<ConsoleReference | null>(null);
  let pendingReveal: ConsoleReference | null = null;

  /** The path the source stands for; undefined for All Repositories. */
  const pinned = $derived(source.kind === "repo" ? consoleRepoAt(repos, source.path, source.log) : undefined);
  const path = $derived(source.kind === "current" ? (repos?.current ?? null) : source.kind === "repo" ? (pinned ? pinned.path : source.path) : undefined);
  const nameOf = (p: string | null) => consoleRepoAt(repos, p)?.name ?? (p ? (p.split(/[\\/]/).filter(Boolean).pop() ?? p) : "Outside Repositories");
  const sourceName = $derived(path === undefined ? "All Repositories" : nameOf(path));
  const allCount = $derived(repos?.repos.reduce((n, r) => n + r.count, 0) ?? 0);
  /** The log of the repository at `p`; undefined while the list of logs has none for it. */
  const logOf = (p: string | null) => source.kind === "repo" && path === p && source.log
    ? source.log
    : consoleRepoAt(repos, p)?.log;

  const layoutKey = "oxbow.console.layout";
  const layout = $derived({ ...defaults[layoutKey], ...prefs.get(layoutKey) });
  let width = $state(window.innerWidth);
  const narrow = $derived(width < 800);
  let bodyHeight = $state(0);
  let dragging = $state<number | null>(null);
  const size = $derived(clamp(dragging ?? (narrow ? layout.height : layout.width)));
  let expanded = $state(false);
  let log = $state<ConsoleLog>();
  let search = $state<FindField>();
  let more = $state<HTMLButtonElement>();
  let sheet = $state<HTMLDivElement>();
  let popup = $state.raw<{ x: number; y: number; label: string; items: MenuEntry[]; right: boolean; trigger?: HTMLElement; copied?: Shown[] } | null>(null);
  let failureOnly = $state(false);
  let unseen = $state(0);
  let selection = $state.raw(new Set<string>());
  let cursor = $state<string>();
  let anchor: string | null = null;
  let copyProblem = $state(false);
  let find = $state({ text: "", matchCase: false });
  let beforeFind: { keys: Set<string>; cursor?: string; anchor: string | null; top: number; follow: boolean } | null = null;
  let occurrence = $state(0);

  const filtered = $derived(entries.filter(e => shows(e, filter, "")));
  const failures = $derived(filtered.filter(e => e.failed));
  const shown = $derived(failureOnly ? failures : filtered);
  const commandTotal = $derived(shown.reduce((n, e) => n + e.commands.length, 0));
  let query = $state("");
  let searchTimer: ReturnType<typeof setTimeout>;
  onDestroy(() => clearTimeout(searchTimer));
  const pattern = $derived(findPattern(query, find.matchCase));
  const found = $derived(findEntries(shown, pattern, nameOf));
  const current = $derived((cursor ? shown.find(e => keyOf(e) === cursor) : undefined) ?? shown.at(-1));
  const active = $derived(current && keyOf(current));
  const selected = $derived(selection.size && cursor === active ? selection : new Set(active ? [active] : []));
  const copyItems = $derived(!current ? [] : expanded || selected.size === 1 ? [current] : shown.filter(e => selected.has(keyOf(e))));
  const result = $derived(active ? found.results.get(active) : undefined);
  const at = $derived(result ? result.first + Math.min(occurrence, result.count - 1) : -1);
  const hit = $derived(hitAt(result, at));
  const marks = $derived(highlights(result, pattern, at));
  const findModel = {
    get find() { return find; },
    set find(value: typeof find) { changeFind(value); },
    get found() { return { at, count: found.count }; },
    get pending() { return query !== find.text; },
    findStep,
  };

  function clamp(value: number) {
    return narrow ? Math.max(70, Math.min(bodyHeight - 130, value)) : Math.max(240, Math.min(width - 400, value));
  }
  function resize(event: PointerEvent) {
    const start = size;
    const axis = narrow ? "height" : "width";
    resizeSplitter(event, delta => dragging = clamp(start + delta), () => {
      if (dragging !== null) saveLayout({ [axis]: Math.round(dragging) });
      dragging = null;
    }, narrow ? "y" : "x");
  }
  function saveLayout(changes: Partial<Layout>) { void prefs.set(layoutKey, { ...layout, ...changes }); }
  function toggle(key: Exclude<keyof Layout, "width" | "height">) {
    if (key === "helpers" && layout.helpers) flipped = new Set([...flipped].filter(id => !id.endsWith(":h")));
    saveLayout({ [key]: !layout[key] });
  }
  function viewOptions(): MenuEntry[] {
    const option = (label: string, key: Exclude<keyof Layout, "width" | "height">, icon: LucideName): MenuEntry =>
      ({ kind: "item", label, icon, checked: layout[key], run: () => toggle(key) });
    return [
      { kind: "header", label: "Log" },
      option("Show Timestamps", "timestamps", "calendar-days"),
      option("Show Duration", "duration", "clock"),
      option("Group by Day", "days", "calendar-days"),
      option("Group Repeated Commands", "repeated", menuIcons.copy),
      option("Compact Mode", "compact", "chevrons-down-up"),
      { kind: "sep" }, { kind: "header", label: "Details" },
      option("Show Line Numbers", "numbers", "list-ordered"),
      option("Wrap Lines", "wrap", "wrap-text"),
      option("Show Supporting Commands", "helpers", menuIcons.terminal),
      { kind: "sep" }, { kind: "item", label: "Reset Layout", icon: menuIcons.reset, run: () => {
        expanded = false;
        flipped = new Set();
        log?.reset();
        void prefs.reset(layoutKey);
      } },
    ];
  }

  function menu(event: MouseEvent, label: string, items: MenuEntry[], right = true, copied?: Shown[]) {
    const trigger = event.currentTarget as HTMLElement;
    const box = trigger.getBoundingClientRect();
    popup = { x: right ? box.right : box.left, y: box.bottom + 5, label, items, right, trigger, copied };
  }
  function closeMenu() {
    popup?.trigger?.focus({ preventScroll: true });
    popup = null;
  }

  $effect(() => {
    if (popup?.copied && !copyStillValid(popup.copied, copyItems)) closeMenu();
  });

  function pause() {
    if (following) {
      cursor = active;
      following = false;
    }
  }

  function latest() {
    beforeFind = null;
    clearTimeout(searchTimer);
    query = find.text = "";
    selection = new Set();
    anchor = null;
    cursor = undefined;
    unseen = 0;
    following = true;
    log?.reset();
  }

  function chooseFilter(value: ConsoleFilter, failed = failureOnly) {
    filter = value;
    failureOnly = failed;
    beforeFind = null;
    latestForSource();
  }

  function latestForSource() {
    selection = new Set();
    anchor = null;
    cursor = undefined;
    occurrence = 0;
    unseen = 0;
    following = !pattern;
    if (pattern) selectMatch(0);
  }

  function selectMatch(index: number) {
    for (const match of found.results.values()) {
      if (index >= match.first + match.count) continue;
      cursor = anchor = match.key;
      selection = new Set([cursor]);
      occurrence = index - match.first;
      break;
    }
  }
  function findStep(by: number) {
    if (query !== find.text) {
      clearTimeout(searchTimer);
      query = find.text;
      selectMatch(by > 0 ? 0 : found.count - 1);
      return;
    }
    if (!found.count) return;
    selectMatch(at < 0 ? (by > 0 ? 0 : found.count - 1) : (at + by + found.count) % found.count);
  }
  function changeFind(value: typeof find) {
    if (value.text && !find.text) {
      beforeFind = { keys: selection, cursor, anchor, top: log?.position() ?? 0, follow: following };
    }
    clearTimeout(searchTimer);
    find = value;
    if (value.text) {
      pause();
      if (value.text === query) {
        selectMatch(0);
        return;
      }
      searchTimer = setTimeout(() => {
        query = find.text;
        selectMatch(0);
      }, 130);
      return;
    }
    query = "";
    if (beforeFind) {
      const prior = beforeFind;
      beforeFind = null;
      selection = prior.keys;
      cursor = prior.cursor;
      anchor = prior.anchor;
      following = prior.follow;
      if (following) unseen = 0;
      else void tick().then(() => log?.restore(prior.top));
    } else latestForSource();
  }

  function pick(entry: Shown, event: MouseEvent | KeyboardEvent) {
    pause();
    const key = keyOf(entry);
    const order = event.shiftKey ? shown.map(keyOf) : [];
    selection = picked(order, selected, anchor ?? active ?? null, key, { range: event.shiftKey, toggle: keyed(event) });
    if (!event.shiftKey) anchor = key;
    else anchor ??= active ?? key;
    cursor = selection.has(key) ? key : [...selection].at(-1) ?? key;
    occurrence = 0;
  }
  function openRowMenu(event: MouseEvent, entry: Shown) {
    event.preventDefault();
    pause();
    if (!selected.has(keyOf(entry))) {
      cursor = anchor = keyOf(entry);
      selection = new Set([cursor]);
    }
    popup = { x: event.clientX, y: event.clientY, label: "Entry", items: copyOptions(""), right: false, copied: copyItems };
  }

  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      copyProblem = false;
    } catch { copyProblem = true; }
  }
  function pickedText(items: Shown[]) {
    return items.map(e => entryText(e, source.kind === "all" ? nameOf(e.repo) : undefined)).join("\n\n") + "\n";
  }
  function copyOptions(text: string): MenuEntry[] {
    const items = copyItems;
    const single = items.length === 1 ? items[0] : undefined;
    const own = single && ownCommands(single);
    const commands = own?.length ? own : single?.commands;
    const output = commands?.flatMap(c => c.output?.map(line => line.t) ?? []).join("\n");
    return [
      { kind: "item", label: items.length > 1 ? "Copy " + items.length.toLocaleString("en-US") + " Entries" : "Copy Entry", icon: menuIcons.copy,
        keys: text ? undefined : mac ? "⌘C" : "Ctrl+C", run: () => void copy(pickedText(items)) },
      { kind: "item", label: commands && commands.length > 1 ? "Copy Commands" : "Copy Command", icon: menuIcons.terminal,
        off: !commands?.length, run: () => void copy(commands!.map(c => c.display).join("\n")) },
      { kind: "item", label: "Copy Output", icon: "scroll-text", off: !output, run: () => void copy(output!) },
      ...(text ? [{ kind: "item" as const, label: "Copy Selected Text", icon: menuIcons.copy,
        keys: mac ? "⌘C" : "Ctrl+C", run: () => void copy(text) }] : []),
      { kind: "sep" },
      { kind: "item", label: "Copy as Markdown", icon: "file-text", run: () => void copy(markdown(pickedText(items))) },
    ];
  }

  function onKey(event: KeyboardEvent) {
    if (event.defaultPrevented || popup || event.isComposing) return;
    if (clearing) {
      if (event.key === "Escape") dismissClear();
      if (event.key === "Tab") {
        const controls = [...(sheet?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
        const from = controls.indexOf(document.activeElement as HTMLButtonElement);
        controls[(from + (event.shiftKey ? -1 : 1) + controls.length) % controls.length]?.focus();
        event.preventDefault();
      }
      if (pressed("find", event)) event.preventDefault();
      return;
    }
    const target = event.target as HTMLElement;
    if (pressed("find", event)) search?.focus();
    else if (pressed("findNext", event)) findStep(1);
    else if (pressed("findPrevious", event)) findStep(-1);
    else if (target.closest?.("input, textarea")) return;
    else if (keyed(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "c" && current && window.getSelection()?.isCollapsed) {
      void copy(pickedText(target.closest?.(".details") ? [current] : copyItems));
    } else if (keyed(event) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "a" && current) {
      pause();
      selection = selectAllEntries(shown, current, !expanded && !!target.closest?.(".log"), window.getSelection());
    } else if (event.key === "Escape") {
      if (expanded) expanded = false;
      else if (find.text) changeFind({ ...find, text: "" });
      else selection = new Set();
    } else if (!expanded && (target === document.body || target.closest?.(".log"))) {
      log?.move(event);
      return;
    } else return;
    event.preventDefault();
  }
  const filters = [["all", "All"], ["mine", "My Actions"], ["background", "Background"]] as const;

  let generation = 0;
  /** What came while a load was on its way: laid over what it read once it is in. */
  let pending: Followed[] | null = null;
  async function load() {
    const mine = ++generation;
    const target = pendingReveal;
    pending ??= [];
    const next = await api.consoleRepos().catch(() => null);
    if (mine !== generation) return;
    const previousPath = path;
    repos = next;
    const switched = previousPath !== path;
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
    const loadedBefore = loaded;
    loaded = true;
    const exact = target && consoleEntryFor(entries, target);
    if (target) {
      pendingReveal = null;
      missingTarget = exact ? null : target;
    }
    if (switched || !loadedBefore || (cursor && active !== cursor)) {
      beforeFind = null;
      latestForSource();
    }
    take(late, false);
    if (exact) await revealEntry(exact, mine);
  }

  let queued: Followed[] = [];
  let frame = 0;
  function enqueue(payload: Followed) {
    if (pending) { pending.push(payload); return; }
    queued.push(payload);
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      const batch = queued;
      queued = [];
      take(batch);
    });
  }

  // Keep the last update of each operation, then trim and publish the batch once.
  function take(batch: Followed[], reload = true) {
    if (!batch.length) return;
    if (pending) { pending.push(...batch); return; }
    const logs = new Map<string | null, string | null>(repos?.repos.map(r => [r.log, r.path]));
    const updates = new Map<string, Shown>();
    const prior = new Map(entries.map(e => [keyOf(e), e]));
    const touched = new Set<string | null>();
    for (const payload of batch) {
      const key = keyOf({ ...payload.entry, log: payload.log });
      if (missingTarget && key === keyOf(missingTarget)) continue;
      const known = path === undefined ? logs.has(payload.log) : payload.log === (logOf(path) ?? null);
      if (!known && reload && (path === undefined || (logOf(path) === undefined && payload.repo === path))) {
        pending = batch;
        void load();
        return;
      }
      if (!known) continue;
      const prev = updates.get(key) ?? prior.get(key);
      if (prev && payload.entry.running && !prev.running) continue;
      const repo = path === undefined ? (logs.get(payload.log) ?? payload.repo) : path;
      updates.set(key, { ...payload.entry, repo, log: payload.log });
      touched.add(payload.log);
    }
    if (!updates.size) return;
    for (const [key, entry] of updates) {
      const previous = prior.get(key);
      if (!following && shows(entry, filter, "") &&
        (failureOnly ? entry.failed && !previous?.failed : !previous)) unseen++;
      prior.set(key, entry);
    }
    const updated = [...prior.values()].sort((a, b) => a.time - b.time);
    const kept = trimmed(updated, e => e.log);
    if (!following && kept !== updated) log?.keepPosition();
    entries = kept;
    if (kept !== updated) {
      flipped = retainedFolds(flipped, entries, [...touched]);
      if (cursor && cursor !== active) {
        cursor = shown.length ? keyOf(shown[0]) : undefined;
        selection = new Set();
        anchor = null;
      }
    }
  }

  $effect(() => {
    // The first load, and again when This Repository changes.
    void source;
    void load();
  });

  $effect(() => {
    const entry = listen<Followed>("console-entry", ({ payload }) => enqueue(payload));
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
        failureOnly = false;
        beforeFind = null;
        clearTimeout(searchTimer);
        query = find.text = "";
        selection = new Set();
        anchor = null;
        popup = null;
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
      cancelAnimationFrame(frame);
      entry.then((off) => off()).catch(() => {});
      changed.then((off) => off()).catch(() => {});
      reveal.then((off) => off()).catch(() => {});
    };
  });

  async function revealEntry(entry: Shown, mine: number) {
    const key = keyOf(entry);
    flipped = revealFolds(entry, flipped);
    following = false;
    cursor = anchor = key;
    selection = new Set([key]);
    expanded = false;
    await tick();
    if (mine !== generation) return;
    log?.reveal(entry);
    log?.focus();
  }

  function chooseSource(next: Source) {
    pendingReveal = null;
    missingTarget = null;
    loaded = false;
    entries = [];
    log?.reset();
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
    list.push({ kind: "sep" }, { kind: "item", label: "All Repositories", icon: "layers", run: () => chooseSource({ kind: "all" }) });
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
    await tick();
    sheet?.querySelector<HTMLButtonElement>(".buttons button")?.focus();
  }

  async function clearHistory() {
    const confirmation = clearing;
    if (!confirmation || confirmation.problem || clearInProgress) return;
    const targets = consoleClearTargets(confirmation).map(({ path, log }) => ({ path, log }));
    clearInProgress = true;
    try {
      await api.consoleClear(targets);
      if (clearing === confirmation) { clearing = null; void tick().then(() => more?.focus()); }
      // Only running entries in these logs survive the clear.
      const logs = targets.map((target) => target.log);
      queued = afterClear(queued, logs);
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
    if (!clearInProgress && clearing) { clearing = null; void tick().then(() => more?.focus()); }
  }

  const plural = (n: number, word: string) => `${n.toLocaleString("en-US")} ${word}${n === 1 ? "" : "s"}`;
  const entryCount = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "entry" : "entries"}`;
  const keyed = (event: KeyboardEvent | MouseEvent) => event.metaKey || event.ctrlKey;
</script>

<svelte:window bind:innerWidth={width} onkeydown={onKey} onresize={() => popup = null} />

{#snippet field()}
  <FindField bind:this={search} model={findModel} label="Find in console" />
{/snippet}

<div class="console" class:mac class:narrow>
  <div class="workspace" inert={!!clearing}>
    <header data-tauri-drag-region>
      <strong data-tauri-drag-region>Console</strong>
      <button class="toolbar-control toolbar-picker source" aria-haspopup="menu" aria-expanded={popup?.label === "Repository"}
        title={source.kind === "current" ? "This Repository · " + sourceName : sourceName}
        onclick={event => menu(event, "Repository", pickerEntries(), false)}>
        <LucideIcon name="folder" size={16} />
        <span>{sourceName}</span>
        <LucideIcon name="chevron-down" size={16} />
      </button>
      <span class="spacer" data-tauri-drag-region></span>
      {#if !narrow}{@render field()}{/if}
      <button class="toolbar-control" bind:this={more} aria-haspopup="menu" aria-expanded={popup?.label === "More"}
        title="More" aria-label="More" onclick={event => menu(event, "More", [
          { kind: "item", label: "Clear History…", icon: menuIcons.drop, off: clearInProgress || (!allCount && !entries.length), run: askClear },
        ])}>
        <LucideIcon name="circle-ellipsis" size={16} />
      </button>
    </header>
    <div class="tools">
      {#if narrow}
        <button class="toolbar-control toolbar-picker" aria-haspopup="menu" title="Show" onclick={event => menu(event, "Show",
          filters.map(([value, label]) => ({ kind: "item", label, checked: value === filter, run: () => chooseFilter(value) })), false)}>
          {filters.find(([value]) => value === filter)?.[1]}
          <LucideIcon name="chevron-down" size={16} />
        </button>
      {:else}
        <div class="segmented" role="radiogroup" aria-label="Show">
          {#each filters as [value, label]}
            <button role="radio" aria-checked={filter === value} onclick={() => chooseFilter(value)}>{label}</button>
          {/each}
        </div>
      {/if}
      <button class="toolbar-control failed" aria-pressed={failureOnly} onclick={() => chooseFilter(filter, !failureOnly)}>
        <LucideIcon name="triangle-alert" size={16} color="var(--orange)" /> Failed {failures.length}
      </button>
      <span class="spacer"></span>
      {#if narrow}{@render field()}{/if}
      <button class="toolbar-control toolbar-picker" title="View Options" aria-label="View Options" aria-haspopup="menu"
        aria-expanded={popup?.label === "View Options"} onclick={event => menu(event, "View Options", viewOptions())}>
        <LucideIcon name="sliders-horizontal" size={16} />
      </button>
    </div>

    {#if missingTarget}<div class="notice" role="status">This Console entry is no longer available.</div>{/if}
    {#if copyProblem}<div class="notice" role="alert">Couldn’t copy to the clipboard. <button onclick={() => copyProblem = false}>Dismiss</button></div>{/if}
    {#if prefs.failure?.key === layoutKey}
      <div class="notice" role="alert">Couldn’t save the layout. {prefs.failure.error}
        <button onclick={() => prefs.retry()}>Retry</button> <button onclick={() => prefs.failure = null}>Dismiss</button>
      </div>
    {/if}

    <div class="body" bind:clientHeight={bodyHeight} class:expanded={expanded && !!current}>
      <div class="list" style:flex-basis={current ? size + "px" : "100%"}>
        <ConsoleLog bind:this={log} entries={shown} {layout} {narrow} all={source.kind === "all"} {nameOf}
          {selected} {current} {following} {pause} {pick} context={openRowMenu} {pattern} matches={found.results} {at}
          empty={!loaded ? "Loading console…" : entries.length ? "No entries match these filters." :
            path === null && source.kind === "current" ? "Open a repository to see the git commands Oxbow runs in it." : "Nothing ran yet in " + sourceName + "."} />
      </div>
      {#if current}
        <div class="inspector">
          {#if !expanded}
            <button class="vertical-splitter" aria-label="Resize operation details" title="Drag to resize" onpointerdown={resize}
              onkeydown={event => {
                const keys = narrow ? ["ArrowUp", "ArrowDown"] : ["ArrowLeft", "ArrowRight"];
                if (!keys.includes(event.key)) return;
                event.preventDefault();
                saveLayout({ [narrow ? "height" : "width"]: clamp(size + (keys[0] === event.key ? -16 : 16)) });
              }}></button>
          {/if}
          {#key active}
            <ConsoleDetails entry={current} name={nameOf(current.repo)} {layout} {marks} {hit} bind:flipped bind:expanded
              {copy} flipWrap={() => toggle("wrap")} openCopy={event => menu(event, "Copy", copyOptions(window.getSelection()?.toString() ?? ""), true, copyItems)} />
          {/key}
        </div>
      {/if}
    </div>

    <footer>
      <span>{#if copyItems.length > 1}{copyItems.length.toLocaleString("en-US")} selected · {entryCount(shown.length)}{:else}{entryCount(shown.length)} · {plural(commandTotal, "command")}{/if}</span>
      <span class="spacer"></span>
      {#if !following}
        <button class="link" onclick={latest}>
          <LucideIcon name="arrow-down" size={16} />
          {unseen ? unseen.toLocaleString("en-US") + (unseen === 1 ? " new entry" : " new entries") : "Jump to Latest"}
        </button>
      {/if}
      <button class="follow" role="switch" aria-checked={following} onclick={() => following ? pause() : latest()}>
        Follow <span class="switch" class:on={following}><span class="knob"></span></span>
      </button>
    </footer>
  </div>

  {#if popup}
    <Menu x={popup.x} y={popup.y} label={popup.label} entries={popup.items} alignRight={popup.right} onClose={closeMenu} />
  {/if}

  {#if clearing}
    {@const onlyCount = clearing.only?.count ?? 0}
    {@const count = clearing.repos.reduce((n, repo) => n + repo.count, 0)}
    <div class="dim" role="presentation" onclick={dismissClear}></div>
    <div class="sheet" bind:this={sheet} role="dialog" aria-modal="true" aria-labelledby="clear-title">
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
        <LucideIcon name="info" size={14} />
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
  .console, .workspace { height: 100%; background: var(--win); position: relative; }
  .workspace { display: flex; flex-direction: column; }
  header, .tools, footer, .follow, .link { display: flex; align-items: center; gap: var(--space-2); }
  header, .tools, footer { flex-shrink: 0; padding: 0 14px; }
  header, .tools { border-bottom: 0.5px solid var(--sep); }
  header { height: 52px; }
  .mac header { padding-left: 92px; }
  strong { font-size: 15px; font-weight: 600; padding-right: 14px; border-right: 1px solid var(--sep); }
  .source { min-width: 0; flex-shrink: 1; margin-left: 5px; }
  .source span { max-width: 30ch; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .spacer { flex: 1; height: 100%; }
  .tools { height: 45px; gap: 12px; }
  .segmented button { padding: 0 14px; height: 24px; }
  .failed { gap: 7px; color: var(--text); }
  .toolbar-control:is([aria-pressed=true],[aria-expanded=true]) { background-color: var(--side-sel); color: var(--text); }
  .notice { padding: 6px 16px; background: var(--hover-wash); border-bottom: 1px solid var(--sep); }
  .notice button, .link { color: var(--accent-text); }
  .body { display: flex; flex: 1; min-height: 0; }
  .list { flex-shrink: 0; min-height: 0; min-width: 0; position: relative; }
  .list :global(.empty) { padding: 32px 16px; text-align: center; color: var(--text2); }
  .inspector { flex: 1; min-width: 0; min-height: 0; position: relative; }
  .body:not(.expanded) .inspector { border-left: 1px solid var(--sep); }
  .expanded .list { display: none; }
  .narrow header { height: 44px; }
  .narrow .tools { height: 36px; gap: 5px; }
  .narrow .tools :global(.field) { --search-height: 28px; }
  .narrow .body { flex-direction: column; }
  .narrow .body:not(.expanded) .inspector { border-left: none; border-top: 1px solid var(--sep); }
  .narrow .vertical-splitter { inset: -4px 0 auto; width: 100%; height: 9px; cursor: row-resize; }
  .narrow .vertical-splitter::after { inset: 3px 0; }
  .narrow .vertical-splitter::before { content: ""; display: block; margin: auto; width: 26px; height: 3px; border-radius: var(--radius-pill); background: var(--sep); }
  .narrow footer { height: 30px; }
  footer { height: 36px; border-top: 1px solid var(--sep); font-size: var(--text-small); color: var(--text2); }
  .link { margin-right: 6px; padding-right: 14px; border-right: 1px solid var(--sep); }
  .follow { color: var(--text); }
  .switch {
    position: relative;
    width: 28px;
    height: 16px;
    border-radius: var(--radius-pill);
    background: var(--switch-off);
    transition: background-color 0.15s;
  }
  .switch.on {
    background: var(--accent);
  }
  .knob {
    position: absolute;
    left: 2px;
    top: 2px;
    width: 12px;
    height: 12px;
    border-radius: var(--radius-pill);
    background: #fff;
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
    transition: transform 0.15s;
  }
  .switch.on .knob {
    transform: translateX(12px);
  }
  .dim {
    position: absolute;
    inset: 0 0 0 0;
    background: var(--dim);
    z-index: 5;
  }
  .sheet {
    position: absolute;
    left: 50%;
    top: min(96px, 12vh);
    max-height: 84vh;
    overflow: auto;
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
  .info :global(svg) { margin-top: 1px; }
  .buttons {
    display: flex;
    justify-content: flex-end;
    gap: 8px;
  }
</style>
