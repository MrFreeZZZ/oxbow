import type { RepoScope } from "./repoScope";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { getContext, onDestroy, onMount, setContext, untrack } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import { menuIcons, type MenuEntry } from "./Menu.svelte";
import { keepWorkingFileStatuses, loadWorkingFileStatuses, workingFileAction, type WorkingFileStatus } from "./openFile";
import { repoWorkOnFocus } from "./tabWork";
import type { OutsideChange } from "./types";

export function openWorkingFile(scope: RepoScope, path: string, line: number | null = null) {
  return scope.api.openWorkingFile(path, line).catch((err) => scope.confirm.fail(err));
}

const key = Symbol("working file statuses");

export function provideWorkingFileStatuses(scope: RepoScope) {
  setContext(key, createWorkingFileStatuses(scope));
}

export function watchWorkingFiles(scope: RepoScope, paths: () => string[]) {
  const files = getContext<ReturnType<typeof createWorkingFileStatuses>>(key) ?? createWorkingFileStatuses(scope);
  files.consumers.add(paths);
  onDestroy(() => files.consumers.delete(paths));
  return files.statusOf;
}

/** Refresh one union of visible paths when the diff changes or something touches the working tree. */
function createWorkingFileStatuses(scope: RepoScope) {
  const consumers = new SvelteSet<() => string[]>();
  let statuses = $state.raw<ReadonlyMap<string, WorkingFileStatus>>(new Map());
  let version = $state(0);
  let failure = $state<WorkingFileStatus>();
  onMount(() => {
    const refresh = () => version++;
    const stop = scope.id === null ? getCurrentWindow().listen<OutsideChange>("outside-change", ({ payload }) => {
      if (!payload.refsOnly) refresh();
    }).catch(() => {}) : null;
    scope.filesChanged.add(refresh);
    const onFocus = () => { if (repoWorkOnFocus(scope.isActive())) refresh(); };
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      scope.filesChanged.delete(refresh);
      void stop?.then((unlisten) => unlisten?.());
    };
  });
  let sawFocus = false;
  let wasActive = false;
  $effect(() => {
    const active = repoWorkOnFocus(scope.isActive());
    untrack(() => {
      if (sawFocus && active && !wasActive) version++;
      sawFocus = true;
      wasActive = active;
    });
  });
  let checked: ReadonlyMap<string, WorkingFileStatus> = new Map();
  const pending = new Map<string, { batch: Promise<WorkingFileStatus[]>; index: number }>();
  const read = (paths: string[]) => {
    const missing = paths.filter((path) => !pending.has(path));
    if (missing.length) {
      const batch = scope.api.workingFileStatuses(missing);
      missing.forEach((path, index) => pending.set(path, { batch, index }));
      void batch.finally(() => {
        for (const path of missing) if (pending.get(path)?.batch === batch) pending.delete(path);
      }).catch(() => {});
    }
    return Promise.all(paths.map((path) => {
      const { batch, index } = pending.get(path)!;
      return batch.then((results) => results[index]);
    }));
  };
  let checkedVersion = -1;
  let checkedRepo: typeof scope.nav.repo;
  $effect(() => {
    const repo = scope.nav.repo;
    const change = checkedRepo !== repo ? "repo" : checkedVersion !== version ? "disk" : "none";
    checkedRepo = repo;
    checkedVersion = version;
    if (change !== "none") pending.clear();
    const files = new Set<string>();
    for (const paths of consumers) for (const path of paths()) files.add(path);
    const shown = untrack(() => statuses);
    const kept = keepWorkingFileStatuses({ shown, checked }, files, change);
    checked = kept.checked;
    if (kept.shown.size !== shown.size) statuses = kept.shown;
    failure = undefined;
    if (files.size === checked.size) return;
    let current = true;
    void loadWorkingFileStatuses(files, checked, read).then(
      (next) => {
        if (!current) return;
        checked = next;
        statuses = next;
      },
      (err) => { if (current) failure = { kind: "unavailable", reason: String(err) }; },
    );
    return () => { current = false; };
  });
  return { consumers, statusOf: (path: string) => statuses.get(path) ?? failure };
}

/** Probe afresh for a menu, without waiting to show its other items. */
export function workingFileMenuItem(scope: RepoScope, path: string, historical: boolean): MenuEntry {
  let status = $state<WorkingFileStatus>();
  void scope.api.workingFileStatuses([path]).then(
    ([result]) => { status = result; },
    (err) => { status = { kind: "unavailable", reason: String(err) }; },
  );
  const action = $derived(workingFileAction(status, historical));
  return {
    kind: "item",
    icon: menuIcons.open,
    get label() { return action.label; },
    get detail() { return action.reason; },
    get off() { return action.reason !== undefined; },
    run: () => openWorkingFile(scope, path),
  };
}
