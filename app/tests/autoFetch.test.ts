import { Store, entry, snapshot, tick } from "./favoritesFixture.ts";
import { workingChange } from "../src/lib/customComparison.ts";
import { ReadLane } from "../src/lib/reads.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import * as ts from "./transpile.ts";
import { Reloads, Tickets } from "../src/lib/loads.ts";
import { confirmedClean, reloadNews, settle, withRows } from "../src/lib/reads.ts";
import { autoFetchScheduled, repoWorkOnFocus } from "../src/lib/tabWork.ts";
import type { FileChange, FileStatus, History } from "../src/lib/types.ts";

const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");

test("auxiliary popovers can use the fallback scope without subscribing to fetch events", () => {
  const source = fs.readFileSync(new URL("../src/lib/repoScope.ts", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  let created = 0;
  const globals = {
    ReadLane,
    ...Object.fromEntries("api confirm draftSaves github lens lfs nav oplog search start tips".split(" ").map(key => [key, {}])),
    getContext: () => undefined,
    SvelteSet: Set,
    KeptScreens: class {},
    CiState: class {},
    FavoritesState: class {},
    FavoriteActions: class {},
    Activity: class { constructor() { created++; } },
  };
  const useRepoScope = Function(...Object.keys(globals), `${js}; return useRepoScope;`)(...Object.values(globals));
  assert.equal(useRepoScope().lens, globals.lens);
  assert.equal(created, 0);
  assert.equal(useRepoScope().activity, useRepoScope().activity);
  assert.equal(created, 1);
});

type FetchReply = { retryAfterMs: number | null } | { updated: number; gaveWay: boolean; remote: string | null };
type SyncRequest = { kind: "pull" | "push"; remote: string; mode?: string };

function setup(fetch: (auto: boolean) => Promise<FetchReply>, timeOrigin = performance.timeOrigin, loader?: {
  history?: History | null;
  refreshForSync(keepWorktreeStatus?: boolean): Promise<void>;
  refreshQuietly(): Promise<void>;
}) {
  const activitySource = fs.readFileSync(new URL("../src/lib/activity.svelte.ts", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/export /g, "");
  const syncSource = app.slice(app.indexOf("  async function sync("), app.indexOf("  /** What Fetch fetches"));
  const fetchSource = app.slice(app.indexOf("  async function backgroundFetch("), app.indexOf("  /** Fix… of a failed fetch"));
  const js = ts.transpile(activitySource + "\nconst activity = new Activity();\n" + syncSource + fetchSource,
    { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  const calls: string[] = [];
  const requests: { id: number; remote: string | null }[] = [];
  const refresh = Promise.withResolvers<void>();
  const confirmed = Promise.withResolvers<SyncRequest>();
  const confirmation = { result: undefined as Promise<boolean> | undefined, start: undefined as (() => void) | undefined };
  const completed: ("tags" | NonNullable<History["operation"]>["kind"] | null)[] = [];
  const preparing = Promise.withResolvers<void>();
  const availability = { active: true, modal: false };
  let syncSetup: Promise<void> | undefined;
  let wake = () => {};
  const syncRefresh = () => {
    calls.push("sync-refresh");
    return refresh.promise;
  };
  let onEvent: (event: unknown) => void = () => {};
  const globals = {
    $state: Object.assign((value: unknown) => value, { raw: (value: unknown) => value }),
    $effect: (effect: () => void) => { wake = effect; },
    untrack: (fn: () => void) => fn(),
    scope: { isActive: () => availability.active },
    repoWorkOnFocus,
    overviewShown: false,
    canSwitch: () => !availability.modal,
    fixing: null,
    splitting: null,
    performance: { timeOrigin },
    getCurrentWindow: () => ({ listen: async (_name: string, callback: typeof onEvent) => { onEvent = callback; } }),
    waitingWords: () => "Waiting…",
    repo: { path: "repo" },
    history: { head: { branch: "feature" }, submodules: [] as string[] },
    remoteCtx: { remote: "origin" },
    fetchTarget: () => ({ remote: "origin", label: "origin" }),
    api: {
      fetchInBackground: (remote: string | null, id: number, auto: boolean) => {
        calls.push(auto ? "auto" : "manual");
        requests.push({ id, remote });
        return fetch(auto);
      },
      stopFetch: async (id: number) => calls.push(`stop:${id}`),
      refreshRemoteTags: async () => calls.push("ls-remote"),
      pullSetup: async () => {
        preparing.resolve();
        if (syncSetup) await syncSetup;
        return { mode: "rebase", autostash: true };
      },
      unpushedSubmodules: async () => {
        preparing.resolve();
        await syncSetup;
        return [];
      },
    },
    refreshQuietly: async () => {
      calls.push("refresh");
      await loader?.refreshQuietly();
    },
    refresh: syncRefresh,
    loader: loader ?? { refreshForSync: syncRefresh },
    syncBlock: () => null,
    prefs: { get: () => false },
    pullRequest: ({ remote }: { remote: string }, { mode }: { mode: string }) => ({ kind: "pull", remote, mode }),
    pushRequest: ({ remote }: { remote: string }) => ({ kind: "push", remote }),
    fetchRequest: ({ remote }: { remote: string }) => ({ kind: "fetch", remote }),
    confirm: {
      say: () => calls.push("notice"),
      run: async (request: SyncRequest, onActionStart?: () => void) => {
        calls.push(`confirm:${request.kind}`);
        confirmation.start = onActionStart;
        confirmed.resolve(request);
        if (confirmation.result) return confirmation.result;
        onActionStart?.();
        return true;
      },
    },
    checkRemoteTags: () => completed.push("tags"),
    openConflicts: () => completed.push(loader?.history?.operation?.kind ?? null),
  };
  const { activity, backgroundFetch, sync, setRemote, switchRepo, setOverview } = Function(
    ...Object.keys(globals), "windowApi", `${js}; return {
      activity, backgroundFetch, sync,
      setRemote: (remote) => { remoteCtx = { remote }; },
      setOverview: (shown) => { overviewShown = shown; },
      switchRepo: () => { repo = { path: "other" }; return activity.reset(); },
    };`,
  )(...Object.values(globals), globals.api);
  const event = (fetch: number, remote: string | null, event: unknown) => onEvent({ payload: { fetch, remote, event } });
  return {
    activity, backgroundFetch, sync, calls, requests, event, refresh, confirmed, setRemote, switchRepo,
    preparing, availability, setOverview, confirmation, completed, wake: () => wake(),
    holdSetup: (until: Promise<void>) => {
      syncSetup = until;
      globals.history.submodules.push("sub");
    },
  };
}

test("manual Fetch refreshes remote context without forcing a working copy reload", async () => {
  const { calls, sync } = setup(async () => ({ updated: 0, gaveWay: false, remote: "origin" }));
  const running = sync("fetch");
  await Promise.resolve();
  assert.equal(calls[0], "refresh");
  await running;
  assert.deepEqual(calls, ["refresh", "confirm:fetch"]);
});

test("a skipped timer tick leaves Activity and remote tags alone", async () => {
  let reply: FetchReply = { retryAfterMs: null };
  const { activity, backgroundFetch, calls } = setup(async () => reply);
  assert.equal(await backgroundFetch(true), null);
  reply = { retryAfterMs: 5000 };
  assert.equal(await backgroundFetch(true), 5000);
  reply = { updated: 0, gaveWay: true, remote: null };
  await backgroundFetch(true);
  assert.deepEqual(calls, ["auto", "auto", "auto"]);
  assert.deepEqual(activity.recent, []);
  assert.equal(activity.running, null);

  reply = { updated: 1, gaveWay: false, remote: "origin" };
  await backgroundFetch(false);
  assert.equal(activity.recent[0]?.state, "done");
  assert.deepEqual(calls.slice(3), ["manual", "ls-remote", "refresh", "notice"]);
});

test("a successful fetch only clears the target confirmed by Git", async () => {
  let failure: object | null = {
    kind: "auth", remote: null, pausedRemote: "origin", pausedTarget: "first", output: "",
  };
  const { activity, backgroundFetch, calls, event } = setup(async () => {
    if (failure) throw failure;
    return { updated: 0, gaveWay: false, remote: "mirror" };
  });
  await backgroundFetch(true);
  assert.equal(activity.problem?.title, "Auto Fetch paused for origin");
  assert.deepEqual(calls, ["auto"]);

  failure = null;
  await backgroundFetch(true);
  event(0, null, { kind: "autoFetchResumed", targets: ["another-origin"] });
  assert.equal(activity.problem?.pausedRemote, "origin");
  event(0, null, { kind: "autoFetchResumed", targets: ["first"] });
  assert.equal(activity.problem, null);
  assert.ok(activity.recent.some((item: { title: string }) => item.title === "Auto Fetch resumed for origin"));
});

test("a new URL or refspec retires only that worktree's previous pause", async () => {
  const failure = { kind: "auth", remote: null, pausedRemote: "origin", pausedTarget: "old", output: "" };
  const first = setup(async () => { throw failure; });
  const linked = setup(async () => { throw failure; });
  await first.backgroundFetch(true);
  await linked.backgroundFetch(true);
  first.activity.reconcileFetchPauses(["changed"]);
  linked.activity.reconcileFetchPauses(["old"]);
  assert.equal(first.activity.problem, null);
  assert.equal(first.activity.recent[0].pauseInactive, true);
  assert.equal(linked.activity.problem?.pausedTarget, "old");
  assert.equal(linked.activity.recent[0].pauseInactive, undefined);
  first.activity.reconcileFetchPauses(["old"]);
  assert.equal(first.activity.problem?.pausedTarget, "old");
});

test("an obsolete fetch pause is evicted beyond the recent activity limit", async () => {
  const failure = { kind: "auth", remote: null, pausedRemote: "origin", pausedTarget: "old", output: "" };
  const { activity, backgroundFetch } = setup(async () => { throw failure; });
  await backgroundFetch(true);
  for (let index = 0; index < 31; index++) activity.outside(`Change ${index}`, [], null);
  assert.ok(activity.recent.some((item: { pausedTarget?: string }) => item.pausedTarget === "old"));
  activity.reconcileFetchPauses(["replacement"]);
  assert.equal(activity.recent.length, 30);
  assert.equal(activity.problem, null);
});

test("manual Fetch can start during an invisible timer tick and survives its late reply", async () => {
  const auto = Promise.withResolvers<FetchReply>();
  const manual = Promise.withResolvers<FetchReply>();
  const { activity, backgroundFetch, sync, calls, requests, event } = setup((timer) => timer ? auto.promise : manual.promise);
  const tick = backgroundFetch(true);
  assert.equal(requests[0].remote, null, "the timer does not use the window's remote");
  assert.equal(activity.running, null);
  await sync("push");
  const [waiting] = activity.queued;
  const user = backgroundFetch(false);
  assert.equal(requests[1].remote, "origin");
  assert.equal(activity.running?.title, "Fetching origin");

  event(requests[0].id, null, { kind: "command", display: "git fetch --all" });
  auto.resolve({ retryAfterMs: 5000 });
  await tick;
  assert.equal(activity.running?.id, requests[1].id);
  assert.deepEqual(activity.lines, []);
  assert.deepEqual(activity.recent, []);
  assert.deepEqual(activity.queued, [waiting]);

  activity.unqueue(waiting.id);
  manual.resolve({ updated: 1, gaveWay: false, remote: "origin" });
  await user;
  assert.equal(activity.recent[0]?.title, "Fetched origin");
  assert.deepEqual(calls, ["auto", "manual", "ls-remote", "refresh", "notice"]);
});

test("a new sync choice replaces the waiting request while fetch is active", async () => {
  const auto = Promise.withResolvers<FetchReply>();
  const { activity, backgroundFetch, confirmed, refresh, sync } = setup(() => auto.promise);
  const tick = backgroundFetch(true);
  await sync("push");
  const [push] = activity.queued;
  await sync("pull", "merge");
  assert.equal(activity.queued.length, 1);
  assert.notEqual(activity.queued[0].id, push.id);

  auto.resolve({ retryAfterMs: null });
  await tick;
  await sync("push"); // The fetch ended and the chosen Pull is preparing.
  refresh.resolve();
  assert.deepEqual(await confirmed.promise, { kind: "pull", remote: "origin", mode: "merge" });
});

for (const [kind, title] of [["pull", "Pull into feature"], ["push", "Push feature"]] as const) {
  test(`${kind} queues behind auto-fetch before its first event and confirms once after refreshing`, async () => {
    const auto = Promise.withResolvers<FetchReply>();
    const { activity, backgroundFetch, sync, calls, event, requests, refresh, confirmed, setRemote } = setup(() => auto.promise);
    const tick = backgroundFetch(true);
    const mode = kind === "pull" ? "merge" : undefined;
    await sync(kind, mode);
    assert.equal(activity.running, null);
    assert.equal(activity.open, true);
    assert.equal(activity.queued.length, 1);
    assert.equal(activity.queued[0].title, title);
    await backgroundFetch(true);
    assert.deepEqual(calls, ["auto"]);

    event(requests[0].id, "upstream", { kind: "waiting" });
    assert.equal(activity.running?.title, "Fetching upstream");
    assert.deepEqual(calls, ["auto"]);
    auto.resolve({ updated: 1, gaveWay: false, remote: "upstream" });
    await tick;
    assert.equal(activity.queued.length, 1, "preparation keeps the Activity row cancellable");
    assert.deepEqual(calls, ["auto", "sync-refresh", "ls-remote", "refresh"]);

    setRemote("upstream");
    refresh.resolve();
    assert.deepEqual(await confirmed.promise, { kind, remote: "upstream", ...(mode && { mode }) });
    assert.deepEqual(activity.queued, []);
    assert.equal(calls.filter((call) => call.startsWith("confirm:")).length, 1);
  });
}

for (const retryAfterMs of [null, 5000]) {
  test(`auto-fetch releases a queued Push on a retry of ${retryAfterMs} without events`, async () => {
    const auto = Promise.withResolvers<FetchReply>();
    const { activity, backgroundFetch, sync, calls, refresh, confirmed } = setup(() => auto.promise);
    const tick = backgroundFetch(true);
    await sync("push");
    assert.equal(activity.running, null);
    assert.equal(activity.queued.length, 1);
    assert.deepEqual(calls, ["auto"]);

    auto.resolve({ retryAfterMs });
    assert.equal(await tick, retryAfterMs);
    assert.equal(activity.running, null);
    assert.equal(activity.queued.length, 1);
    assert.deepEqual(activity.recent, []);
    assert.deepEqual(calls, ["auto", "sync-refresh"]);
    refresh.resolve();
    assert.deepEqual(await confirmed.promise, { kind: "push", remote: "origin" });
  });
}

for (const kind of ["pull", "push"] as const) {
  test(`${kind} stays queued if the tab is hidden when fetch finishes`, async () => {
    const auto = Promise.withResolvers<FetchReply>();
    const { activity, availability, backgroundFetch, calls, confirmed, refresh, sync, wake } = setup(() => auto.promise);
    const tick = backgroundFetch(true);
    const mode = kind === "pull" ? "merge" : undefined;
    await sync(kind, mode);
    const [waiting] = activity.queued;
    availability.active = false; // Another repo tab or Oxbow Home is selected.
    auto.resolve({ retryAfterMs: 5000 });
    assert.equal(await tick, 5000);
    wake();
    assert.deepEqual(calls, ["auto"]);
    assert.deepEqual(activity.queued, [waiting]);
    assert.equal(activity.hasQueuedChange, true);

    availability.active = true;
    availability.modal = true;
    wake();
    assert.deepEqual(calls, ["auto"]);
    availability.modal = false;
    wake();
    wake();
    assert.deepEqual(calls, ["auto", "sync-refresh"]);
    refresh.resolve();
    assert.deepEqual(await confirmed.promise, { kind, remote: "origin", ...(mode && { mode }) });
    wake();
    assert.equal(calls.filter((call) => call === `confirm:${kind}`).length, 1);
  });

  for (const stage of ["refresh", "IPC"] as const) {
    test(`${kind} keeps its request if the user leaves during ${stage}`, async () => {
      const auto = Promise.withResolvers<FetchReply>();
      const ipc = Promise.withResolvers<void>();
      const { activity, availability, backgroundFetch, calls, confirmed, preparing, refresh, holdSetup, sync, wake } = setup(() => auto.promise);
      const tick = backgroundFetch(true);
      await sync(kind);
      const [waiting] = activity.queued;
      if (stage === "IPC") holdSetup(ipc.promise);
      auto.resolve({ updated: 0, gaveWay: true, remote: null });
      await tick;
      if (stage === "IPC") {
        refresh.resolve();
        await preparing.promise;
      }
      availability.active = false;
      refresh.resolve();
      ipc.resolve();
      await new Promise(setImmediate);
      assert.deepEqual(calls, ["auto", "sync-refresh"]);
      assert.deepEqual(activity.queued, [waiting]);

      availability.active = true;
      wake();
      wake();
      await confirmed.promise;
      assert.deepEqual(activity.queued, []);
      assert.equal(calls.filter((call) => call === "sync-refresh").length, 2);
      assert.equal(calls.filter((call) => call === `confirm:${kind}`).length, 1);
    });
  }
}

test("cancelling from Activity during preparation prevents a queued Push", async () => {
  const auto = Promise.withResolvers<FetchReply>();
  const { activity, backgroundFetch, calls, refresh, sync, wake } = setup(() => auto.promise);
  const tick = backgroundFetch(true);
  await sync("push");
  const [waiting] = activity.queued;
  auto.resolve({ retryAfterMs: null });
  await tick;
  activity.unqueue(waiting.id);
  refresh.resolve();
  await new Promise(setImmediate);
  wake();
  assert.deepEqual(calls, ["auto", "sync-refresh"]);
  assert.equal(activity.hasQueuedChange, false);
});

test("the single-repository overview also pauses queued work", async () => {
  const auto = Promise.withResolvers<FetchReply>();
  const { activity, backgroundFetch, calls, setOverview, sync } = setup(() => auto.promise);
  const tick = backgroundFetch(true);
  await sync("pull");
  setOverview(true);
  auto.resolve({ retryAfterMs: null });
  await tick;
  assert.deepEqual(calls, ["auto"]);
  assert.equal(activity.queued.length, 1);
});

test("switching repositories drops a queued Pull and ignores the old auto-fetch's result", async () => {
  const auto = Promise.withResolvers<FetchReply>();
  const { activity, backgroundFetch, sync, calls, requests, switchRepo } = setup(() => auto.promise);
  const tick = backgroundFetch(true);
  await sync("pull");
  assert.equal(activity.queued.length, 1);
  await switchRepo();
  assert.deepEqual(activity.queued, []);
  auto.resolve({ updated: 1, gaveWay: false, remote: "origin" });
  await tick;
  assert.deepEqual(calls, ["auto", `stop:${requests[0].id}`]);
  assert.deepEqual(activity.recent, []);
});

test("switching repositories during the resumed Push's refresh prevents confirmation", async () => {
  const auto = Promise.withResolvers<FetchReply>();
  const { backgroundFetch, sync, calls, refresh, setRemote, switchRepo } = setup(() => auto.promise);
  const tick = backgroundFetch(true);
  await sync("push");
  auto.resolve({ retryAfterMs: null });
  await tick;
  assert.deepEqual(calls, ["auto", "sync-refresh"]);

  await switchRepo();
  setRemote("other");
  refresh.resolve();
  await refresh.promise;
  assert.deepEqual(calls, ["auto", "sync-refresh"]);
});

const firstPage = {
  remote: "origin", loaded: 2000, truncated: true, rows: [], pieces: [], worktrees: [], submodules: [], refs: [], stashes: [],
  changes: { staged: [], unstaged: [], conflicted: [], counted: true },
  operation: null, bisect: null, problems: [],
} as History & { remote: string };

function historyLoader(
  history: (limit: number, until: string | null, key: string | null, focus: boolean, quiet: boolean, snapshot?: number, reuse?: string) => Promise<typeof firstPage>,
  reloaded = (_next: typeof firstPage) => {},
  workingSnapshot?: () => Promise<Pick<History, "snapshot" | "changes" | "changesStamp">>,
  favorites?: Store,
) {
  let oplogLoads = 0;
  const source = fs.readFileSync(new URL("../src/lib/historyLoad.svelte.ts", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/export /g, "");
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  const globals = {
    workingChange,
    Reloads,
    $state: Object.assign((value: unknown) => value, { raw: (value: unknown) => value }),
    $derived: (value: unknown) => value,
    api: { history, workingSnapshot, stopReads: async () => {} },
    confirm: { running: false, indexUpdate: null as "running" | number | null, request: null as { action: { kind: string } } | null },
    document: { visibilityState: "visible" },
    favorites,
    activity: { open: true, reloaded() {}, outside: () => {} },
    withRows,
    carryStates: (history: unknown) => history,
    reloadNews,
    settle,
    oplog: { load: () => ++oplogLoads },
    lfs: { load: () => {} },
  };
  const HistoryLoader = Function(...Object.keys(globals), `${js}; return HistoryLoader;`)(...Object.values(globals));
  const session = {
    repo: { path: "/repo" },
    tickets: new Tickets(),
    error: "",
    failed: (_path: string, error: unknown) => { session.error = String(error); },
  };
  const loader = new HistoryLoader(globals, session, reloaded) as import("../src/lib/historyLoad.svelte.ts").HistoryLoader;
  loader.opened(firstPage);
  return { loader, session, confirm: globals.confirm, document: globals.document, get oplogLoads() { return oplogLoads; } };
}

test("only paging and watcher reads request repository reuse, including in Current Branch Only", async () => {
  const page = Promise.withResolvers<typeof firstPage>();
  const calls: unknown[] = [];
  const { loader, document } = historyLoader(async (_limit, _until, _key, focus, quiet, _snapshot, reuse) => {
    calls.push([focus, quiet, reuse]);
    return reuse === "page" ? page.promise : firstPage;
  });
  loader.focusOnly = true;
  const paging = loader.loadOlder();
  loader.cameBack();
  page.resolve(firstPage);
  await paging;
  await loader.refresh();
  await loader.outsideChanged({ at: Date.now() + 1, git: false, files: true, window: null });
  document.visibilityState = "hidden";
  await loader.outsideChanged({ at: 1, git: false, files: true, window: null });
  document.visibilityState = "visible";
  loader.cameBack();
  assert.deepEqual(calls, [
    [true, false, "page"], [true, true, undefined], [true, false, undefined],
    [true, true, "watch"], [true, true, undefined],
  ]);
});

test("a remote refs notification keeps the status ready while refreshing History", async () => {
  const next = Promise.withResolvers<typeof firstPage>();
  const { loader } = historyLoader((_limit, _until, _key, _focus, quiet) => {
    assert.equal(quiet, true);
    return next.promise;
  });
  const update = loader.outsideChanged({ git: true, files: false, refsOnly: true, at: Date.now(), window: null });
  assert.equal(loader.changesPhase, "ready");
  assert.equal(loader.refreshing, true);
  next.resolve({ ...firstPage, key: "after-fetch" });
  await update;
  assert.equal(loader.history?.key, "after-fetch");
});

for (const refsOnly of [true, false]) {
  test(`hidden refs notifications keep a ${refsOnly ? "refs-only" : "working copy"} refresh on return`, async () => {
    const next = Promise.withResolvers<typeof firstPage>();
    const { loader, document } = historyLoader(() => next.promise);
    document.visibilityState = "hidden";
    await loader.outsideChanged({ git: true, files: false, refsOnly: true, at: 1, window: null });
    await loader.outsideChanged({ git: true, files: !refsOnly, refsOnly, at: 2, window: null });
    assert.equal(loader.unseen, true);
    document.visibilityState = "visible";
    loader.showsAgain();
    assert.equal(loader.unseen, false);
    assert.equal(loader.keepingWorktreeStatus, !refsOnly);
    assert.equal(loader.changesPhase, refsOnly ? "ready" : "loading");
    next.resolve(firstPage);
    await loader.refreshQuietly();
    assert.equal(loader.changesPhase, "ready");
  });
}

test("a late checkout notification keeps the last clean status until the new read", async ({ mock }) => {
  let now = 100;
  mock.method(Date, "now", () => now);
  const checkout = Promise.withResolvers<typeof firstPage>();
  const outsideRead = Promise.withResolvers<typeof firstPage>();
  const reads = [checkout.promise, outsideRead.promise];
  const { loader } = historyLoader(() => reads.shift()!);
  const refreshed = loader.refreshForSync();
  now++;
  checkout.resolve(firstPage);
  await refreshed;
  assert.equal(loader.changesPhase, "ready");

  const outside = loader.outsideChanged({ git: true, files: true, at: now, window: null });
  assert.equal(loader.changesPhase, "loading");
  assert.equal(loader.keepingWorktreeStatus, true);
  assert.equal(confirmedClean(loader.history!, loader.reads), true);

  const file: FileChange = { path: "new.txt", status: "untracked", oldPath: null, additions: 0, deletions: 0, binary: false };
  outsideRead.resolve({ ...firstPage, changes: { ...firstPage.changes!, unstaged: [file] } });
  await outside;
  assert.equal(loader.changesPhase, "ready");
  assert.equal(loader.keepingWorktreeStatus, false);
  assert.equal(confirmedClean(loader.history!, loader.reads), false);
});

test("Pull keeps the clean status through confirmation, execution and overlapping refreshes", async ({ mock }) => {
  let now = 100;
  mock.method(Date, "now", () => now);
  const beforePull = Promise.withResolvers<typeof firstPage>();
  const afterPull = Promise.withResolvers<typeof firstPage>();
  const outsideRead = Promise.withResolvers<typeof firstPage>();
  const afterStarted = Promise.withResolvers<void>();
  const outsideStarted = Promise.withResolvers<void>();
  const reads = [beforePull, afterPull, outsideRead];
  const quietReads: boolean[] = [];
  const { loader, confirm } = historyLoader((_limit, _until, _key, _focus, quiet) => {
    quietReads.push(quiet);
    const read = reads.shift()!;
    if (read === afterPull) afterStarted.resolve();
    if (read === outsideRead) outsideStarted.resolve();
    return read.promise;
  });
  const { sync, confirmed, confirmation } = setup(async () => ({ retryAfterMs: null }), performance.timeOrigin, loader);
  const action = Promise.withResolvers<boolean>();
  confirmation.result = action.promise;
  const pulling = sync("pull", "rebase");
  assert.equal(loader.changesPhase, "loading");
  assert.equal(loader.keepingWorktreeStatus, true);
  beforePull.resolve(firstPage);
  await confirmed.promise;

  confirmation.start!();
  confirm.request = { action: { kind: "pull" } };
  confirm.running = true;
  assert.equal(loader.changesPhase, "loading");
  assert.equal(loader.keepingWorktreeStatus, true);
  confirm.running = false;
  confirm.request = null;
  action.resolve(true);

  await afterStarted.promise;
  assert.equal(loader.changesPhase, "loading");
  assert.equal(loader.keepingWorktreeStatus, true);
  const notification = loader.outsideChanged({ git: true, files: true, at: ++now, window: null });
  afterPull.resolve(firstPage);
  await outsideStarted.promise;
  assert.equal(loader.keepingWorktreeStatus, true);
  assert.equal(confirmedClean(loader.history!, loader.reads), true);

  const file: FileChange = { path: "new.txt", status: "untracked", oldPath: null, additions: 0, deletions: 0, binary: false };
  outsideRead.resolve({ ...firstPage, changes: { ...firstPage.changes!, unstaged: [file] } });
  await Promise.all([pulling, notification]);
  assert.deepEqual(quietReads, [false, false, true]);
  assert.equal(loader.changesPhase, "ready");
  assert.equal(loader.keepingWorktreeStatus, false);
  assert.equal(confirmedClean(loader.history!, loader.reads), false);
});

test("cancelling Pull before Git starts leaves the preflight status and skips post-Pull reads", async () => {
  const reads: number[] = [];
  const { loader } = historyLoader(async (limit) => { reads.push(limit); return firstPage; });
  const { sync, confirmed, confirmation, completed } = setup(async () => ({ retryAfterMs: null }), performance.timeOrigin, loader);
  const action = Promise.withResolvers<boolean>();
  confirmation.result = action.promise;
  const pulling = sync("pull");
  await confirmed.promise;
  action.resolve(false);
  await pulling;

  assert.deepEqual(reads, [2000]);
  assert.deepEqual(completed, []);
  assert.equal(loader.changesPhase, "ready");
  assert.equal(confirmedClean(loader.history!, loader.reads), true);
});

for (const kind of ["pull", "push"] as const) {
  test(`${kind} waits for the replacement when a queued preflight History read is discarded`, async () => {
    const reads: { quiet: boolean; reply: ReturnType<typeof Promise.withResolvers<typeof firstPage>> }[] = [];
    const row = { id: "worktree", worktree: { files: 1 } } as History["rows"][number];
    const file: FileChange = { path: "tracked.txt", status: "modified", oldPath: null, additions: 1, deletions: 0, binary: false };
    const dirty = { ...firstPage, snapshot: 1, rows: [row], changes: { ...firstPage.changes!, unstaged: [file] } };
    const freshIndex = { snapshot: 3, changesStamp: "index", changes: { ...firstPage.changes!, staged: [file] } };
    let indexReads = 0;
    const { loader } = historyLoader((_limit, _until, _key, _focus, quiet) => {
      const reply = Promise.withResolvers<typeof firstPage>();
      reads.push({ quiet, reply });
      return reply.promise;
    }, (next) => setRemote(next.remote), async () => { indexReads++; return freshIndex; });
    loader.opened(dirty);
    const { sync, calls, confirmed, confirmation, refresh, setRemote } = setup(async () => ({ retryAfterMs: null }), performance.timeOrigin, loader);
    const action = Promise.withResolvers<boolean>();
    confirmation.result = action.promise;
    setRemote("old-upstream");

    const background = loader.refreshQuietly();
    const syncing = sync(kind);
    reads[0].reply.resolve(dirty);
    await background;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await loader.refreshIndex(), 3);
    reads[1].reply.resolve({ ...firstPage, snapshot: 2, remote: "old-upstream" });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads.map(({ quiet }) => quiet), [true, false, false]);
    assert.deepEqual(calls, []);
    assert.equal(loader.history?.snapshot, 3);

    assert.equal(await loader.refreshIndex(), null, "the replacement gets a turn without another fast index read");
    assert.equal(indexReads, 1);

    reads[2].reply.resolve({ ...dirty, ...freshIndex, snapshot: 4, remote: "new-upstream" });
    assert.equal((await confirmed.promise).remote, "new-upstream");
    action.resolve(false);
    refresh.resolve();
    await syncing;
    assert.equal(reads.length, 3);
    await loader.refreshIndex();
    assert.equal(indexReads, 2, "fast index reads resume once the replacement is published");
  });
}

for (const [outcome, title] of [
  ["accepted", "post-Pull uses the accepted replacement History read"],
  ["failed", "post-Pull waits until a replacement History read error is handled"],
  ["switched", "a replacement History read has no post-Pull effects in a different repository"],
] as const) {
  test(title, async () => {
    const reads: ReturnType<typeof Promise.withResolvers<typeof firstPage>>[] = [];
    const clean = { ...firstPage, snapshot: 1 };
    const { loader, session } = historyLoader(() => {
      const reply = Promise.withResolvers<typeof firstPage>();
      reads.push(reply);
      return reply.promise;
    }, undefined, async () => ({ snapshot: 3, changesStamp: "index", changes: clean.changes }));
    loader.opened(clean);
    const { sync, confirmed, confirmation, completed, switchRepo } = setup(async () => ({ retryAfterMs: null }), performance.timeOrigin, loader);
    const action = Promise.withResolvers<boolean>();
    confirmation.result = action.promise;
    const pulling = sync("pull");
    reads[0].resolve(clean);
    await confirmed.promise;
    confirmation.start!();
    action.resolve(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(loader.keepingWorktreeStatus, true);
    assert.equal(await loader.refreshIndex(), 3);

    const row = { id: "worktree", worktree: { files: 1 } } as History["rows"][number];
    reads[1].resolve({ ...clean, snapshot: 2, rows: [row] });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.length, 3);
    assert.deepEqual(completed, []);
    assert.equal(loader.changesPhase, "ready");
    assert.equal(confirmedClean(loader.history!, loader.reads), true);

    if (outcome === "failed") reads[2].reject(new Error("Replacement read failed"));
    else {
      if (outcome === "switched") {
        await switchRepo();
        session.tickets.switch();
        session.repo = { path: "/other" };
        loader.stopPaging();
        loader.opened({ ...firstPage, snapshot: 5 });
      }
      const operation = { kind: "rebase" } as NonNullable<History["operation"]>;
      reads[2].resolve({ ...clean, snapshot: 4, operation });
    }

    await pulling;
    assert.equal(reads.length, 3);
    if (outcome === "failed") {
      assert.equal(session.error, "Error: Replacement read failed");
      assert.equal(loader.changesPhase, "failed");
      assert.equal(loader.keepingWorktreeStatus, false);
    } else if (outcome === "switched") {
      assert.equal(loader.history?.snapshot, 5);
      assert.deepEqual(completed, []);
    } else {
      assert.equal(loader.history?.snapshot, 4);
      assert.deepEqual(completed, ["tags", "rebase"]);
    }
  });
}

for (const switchDuringPage of [false, true]) {
  test(switchDuringPage ? "switching repositories drops a deferred post-Pull reload" :
    "a started Pull waits for one fresh reload and opens conflicts while the next page is still pending", async () => {
    const reads: { limit: number; full: boolean; reply: ReturnType<typeof Promise.withResolvers<typeof firstPage>> }[] = [];
    const { loader, session } = historyLoader((limit, _until, _key, _focus, quiet, _snapshot, reuse) => {
      const reply = Promise.withResolvers<typeof firstPage>();
      reads.push({ limit, full: quiet === false && reuse !== "page", reply });
      return reply.promise;
    });
    const { sync, confirmed, confirmation, completed, switchRepo } = setup(async () => ({ retryAfterMs: null }), performance.timeOrigin, loader);
    const action = Promise.withResolvers<boolean>();
    confirmation.result = action.promise;
    const pulling = sync("pull");
    reads[0].reply.resolve(firstPage);
    await confirmed.promise;
    confirmation.start!();
    const page = loader.loadOlder();
    action.resolve(false); // Git started and then failed or was stopped.
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(reads.map(({ limit }) => limit), [2000, 4000]);
    assert.deepEqual(completed, []);

    if (switchDuringPage) {
      session.tickets.switch();
      session.repo = { path: "/other" };
      loader.stopPaging();
      await switchRepo();
      await pulling;
      reads[1].reply.resolve({ ...firstPage, loaded: 4000 });
      await page;
      assert.equal(reads.length, 2);
      assert.deepEqual(completed, []);
      return;
    }

    reads[1].reply.resolve({ ...firstPage, loaded: 4000 });
    await page;
    const nextPage = loader.loadOlder();
    assert.equal(reads.length, 3);
    const operation = { kind: "rebase" } as NonNullable<History["operation"]>;
    reads[2].reply.resolve({ ...firstPage, loaded: 4000, same: true, operation });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(completed, ["tags", "rebase"]);
    assert.deepEqual(reads.map(({ limit, full }) => [limit, full]), [[2000, true], [4000, false], [4000, true], [8000, false]]);
    reads[3].reply.resolve({ ...firstPage, loaded: 8000, operation });
    await Promise.all([nextPage, pulling]);
    assert.equal(reads.length, 4);
  });
}

test("an outside notification during an explicit refresh keeps the old status hidden", async ({ mock }) => {
  let now = 100;
  mock.method(Date, "now", () => now);
  const first = Promise.withResolvers<typeof firstPage>();
  const next = Promise.withResolvers<typeof firstPage>();
  const reads = [first.promise, next.promise];
  const { loader } = historyLoader(() => reads.shift()!);
  const refreshed = loader.refresh();
  const outside = loader.outsideChanged({ git: false, files: true, at: ++now, window: null });
  try {
    assert.equal(loader.changesPhase, "loading");
    assert.equal(loader.keepingWorktreeStatus, false);
    first.resolve(firstPage);
    await refreshed;
    assert.equal(loader.changesPhase, "loading");
    assert.equal(loader.keepingWorktreeStatus, false);
  } finally {
    first.resolve(firstPage);
    next.resolve(firstPage);
    await outside;
  }
  assert.equal(loader.changesPhase, "ready");
});

test("an outside notification after a failed refresh keeps the old status hidden", async () => {
  const retry = Promise.withResolvers<typeof firstPage>();
  let calls = 0;
  const { loader } = historyLoader(async () => {
    if (++calls === 1) throw new Error("History failed");
    return retry.promise;
  });
  await loader.refresh();
  assert.equal(loader.changesPhase, "failed");
  const outside = loader.outsideChanged({ git: false, files: true, at: Date.now(), window: null });
  assert.equal(loader.changesPhase, "loading");
  assert.equal(loader.keepingWorktreeStatus, false);
  retry.resolve(firstPage);
  await outside;
  assert.equal(loader.changesPhase, "ready");
});

test("a repository action or index write hides the old status during an outside read", async () => {
  const read = Promise.withResolvers<typeof firstPage>();
  const { loader, confirm } = historyLoader(() => read.promise);
  const outside = loader.outsideChanged({ git: false, files: true, at: Date.now(), window: null });
  assert.equal(loader.keepingWorktreeStatus, true);
  confirm.running = true;
  assert.equal(loader.keepingWorktreeStatus, false);
  confirm.running = false;
  confirm.indexUpdate = "running";
  assert.equal(loader.keepingWorktreeStatus, false);
  read.resolve(firstPage);
  await outside;
});

for (const source of ["outside notification", "Pull"] as const) {
  test(`a failed refresh for ${source} clears the last confirmed status`, async () => {
    const read = Promise.withResolvers<typeof firstPage>();
    const { loader } = historyLoader(() => read.promise);
    const refresh = source === "Pull"
      ? loader.refreshForSync(true)
      : loader.outsideChanged({ git: false, files: true, at: Date.now(), window: null });
    assert.equal(loader.keepingWorktreeStatus, true);
    read.reject(new Error("History failed"));
    await refresh;
    assert.equal(loader.changesPhase, "failed");
    assert.equal(loader.keepingWorktreeStatus, false);
  });
}

test("an index refresh reaches Changes before an older History page and survives its late reply", async () => {
  const page = Promise.withResolvers<typeof firstPage>();
  const reads: number[] = [];
  const file = (path: string, status: FileStatus = "modified"): FileChange => ({
    path, status, oldPath: null, additions: 0, deletions: 0, binary: false,
  });
  const originalWorktree = { files: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0, unknown: false };
  const row = { id: "worktree", worktree: originalWorktree } as History["rows"][number];
  const fresh = { snapshot: 2, changesStamp: "new-index", changes: {
    staged: [file("both.txt")], unstaged: [file("both.txt"), file("new.txt", "untracked")],
    conflicted: [file("conflict.txt")], counted: false,
  } };
  const stagedWorktree = { files: 3, staged: 1, unstaged: 2, untracked: 1, conflicted: 1, unknown: false };
  const { loader } = historyLoader(limit => { reads.push(limit); return page.promise; }, undefined, async () => fresh);
  loader.opened({ ...firstPage, snapshot: 1, rows: [row], problems: [{ part: "changes", error: "first status read failed" }] });
  assert.equal(loader.reads?.changes.phase, "failed");
  const paging = loader.loadOlder();
  assert.deepEqual(reads, [4000]);
  assert.equal(await loader.refreshIndex(), 2);
  assert.deepEqual(loader.history?.changes, fresh.changes);
  assert.deepEqual(loader.history?.rows[0].worktree, stagedWorktree);
  assert.equal(loader.reads?.changes.phase, "ready");
  assert.equal(loader.paging, "more");
  assert.deepEqual(reads, [4000]);
  page.resolve({
    ...firstPage, snapshot: 1, loaded: 4000, changesStamp: "old-index", rows: [row],
    problems: [{ part: "changes", error: "old status read failed" }, { part: "bisect", error: "bisect read failed" }],
  });
  await paging;
  assert.equal(loader.history?.loaded, 4000);
  assert.equal(loader.history?.snapshot, 2);
  assert.equal(loader.history?.changesStamp, "new-index");
  assert.deepEqual(loader.history?.rows[0].worktree, stagedWorktree);
  assert.equal(loader.reads?.changes.phase, "ready");
  assert.equal(loader.reads?.bisect.phase, "stale");
});

test("an unchanged quiet History reload updates Undo once after a fast index read", async () => {
  const fresh = { snapshot: 2, changesStamp: "new-index", changes: firstPage.changes };
  const state = historyLoader(async () => ({ ...firstPage, ...fresh, unchanged: true }), undefined, async () => fresh);
  const { loader } = state;
  loader.opened({ ...firstPage, snapshot: 1 });
  await loader.refresh();
  const before = state.oplogLoads;
  await loader.refreshIndex();
  assert.equal(state.oplogLoads, before, "the fast index read doesn't wait for Undo");
  await loader.refreshQuietly();
  assert.equal(state.oplogLoads, before + 1);
  await loader.refreshQuietly();
  assert.equal(state.oplogLoads, before + 1);
});

test("an older clean History page keeps the worktree row and waits for its target", async () => {
  const page = Promise.withResolvers<typeof firstPage>();
  const reloaded = Promise.withResolvers<typeof firstPage>();
  const accepted = Promise.withResolvers<void>();
  const snapshots: number[] = [];
  const row = { id: "worktree", worktree: {
    files: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0, unknown: false,
  } } as History["rows"][number];
  const file: FileChange = { path: "file.txt", status: "modified", oldPath: null, additions: 0, deletions: 0, binary: false };
  const dirty = { ...firstPage, rows: [row], changes: { ...firstPage.changes!, unstaged: [file] } };
  const fresh = { snapshot: 2, changesStamp: "index", changes: { ...firstPage.changes!, staged: [file] } };
  let requests = 0;
  const { loader } = historyLoader(
    () => (++requests === 1 ? page.promise : reloaded.promise),
    (next) => { snapshots.push(next.snapshot); accepted.resolve(); }, async () => fresh,
  );
  loader.opened({ ...dirty, snapshot: 1 });
  const older = { id: "older", worktree: null } as History["rows"][number];
  const paging = loader.ensureLoaded("older");
  assert.equal(await loader.refreshIndex(), 2);
  page.resolve({ ...firstPage, snapshot: 1, loaded: 4000, rows: [older] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(loader.history?.rows[0].worktree?.staged, 1);
  assert.equal(requests, 2);
  assert.deepEqual(snapshots, []);
  const staged = { ...row, worktree: { ...row.worktree!, staged: 1, unstaged: 0 } };
  reloaded.resolve({ ...dirty, ...fresh, snapshot: 3, rows: [staged, older], loaded: 4000 });
  await accepted.promise;
  assert.equal(await paging, true);
  assert.equal(loader.history?.rows[0].worktree?.staged, 1);
  assert.equal(loader.history?.snapshot, 3);
});

test("a full History refresh can reread changelists with the same snapshot", async () => {
  const same = { ...firstPage, snapshot: 1, unchanged: true };
  const { loader } = historyLoader(async () => same);
  loader.opened(same);
  const before = loader.changesRevision;
  await loader.refresh();
  assert.equal(loader.changesRevision, before + 1);
  assert.equal(loader.history?.snapshot, 1);
  await loader.refreshQuietly();
  assert.equal(loader.changesRevision, before + 1);
});

test("History reuses the clean graph index and replaces it when its rows change", async () => {
  const commit = { id: "commit", worktree: null } as History["rows"][number];
  const initial = { ...firstPage, rows: [commit] };
  let reply = initial;
  const { loader } = historyLoader(async () => reply);
  loader.opened(initial);
  const index = loader.rowsById;

  const operation = { kind: "rebase" } as NonNullable<History["operation"]>;
  const refs = [{ name: "main", target: commit.id }] as History["refs"];
  reply = { ...firstPage, same: true, rows: [], refs, operation };
  await loader.refreshForSync(true);
  assert.equal(loader.history?.rows, initial.rows);
  assert.equal(loader.rowsById, index);
  assert.equal(loader.history?.refs, refs);
  assert.equal(loader.history?.operation, operation);
  assert.equal(confirmedClean(loader.history!, loader.reads), false);

  const worktree = { id: "worktree", worktree: { files: 1 } } as History["rows"][number];
  const changed = { ...worktree, worktree: { ...worktree.worktree!, files: 2 } };
  for (const row of [worktree, changed]) {
    const before = loader.rowsById;
    reply = { ...firstPage, same: true, rows: [row] };
    await loader.refreshQuietly();
    assert.notEqual(loader.rowsById, before);
    assert.equal(loader.rowsById.get(row.id), row);
    assert.equal(loader.rowsById.get(commit.id), commit);
  }
  reply = { ...firstPage, same: true };
  await loader.refreshQuietly();
  assert.equal(loader.rowsById.has(worktree.id), false);
  assert.equal(loader.rowsById.get(commit.id), commit);
  assert.equal(confirmedClean(loader.history!, loader.reads), true);

  const newer = { ...commit, id: "newer" };
  reply = { ...firstPage, rows: [newer] };
  await loader.refreshQuietly();
  assert.equal(loader.rowsById.has(commit.id), false);
  assert.equal(loader.rowsById.get(newer.id), newer);

  reply = { ...firstPage, loaded: 4000, rows: [newer, commit] };
  await loader.loadOlder();
  assert.equal(loader.rowsById.get(newer.id), newer);
  assert.equal(loader.rowsById.get(commit.id), commit);
});

test("a failed older page preserves the worktree phase and a failed reload marks it failed", async () => {
  const { loader, session } = historyLoader(async () => { throw new Error("History unavailable"); });
  assert.equal(loader.changesPhase, "ready");
  assert.ok(confirmedClean(loader.history!, loader.reads));
  await loader.loadOlder();
  assert.equal(session.error, "Error: History unavailable");
  assert.equal(loader.changesPhase, "ready");
  assert.ok(confirmedClean(loader.history!, loader.reads));
  assert.equal(loader.history?.loaded, 2000);

  await loader.refresh();
  assert.equal(loader.changesPhase, "failed");
  await loader.loadOlder();
  assert.equal(loader.changesPhase, "failed");
});

test("queued Pull waits for the older history page and the reload that reads fresh refs", async () => {
  const page = Promise.withResolvers<typeof firstPage>();
  const reloaded = Promise.withResolvers<typeof firstPage>();
  const reads: number[] = [];
  const { loader } = historyLoader((limit) => {
    reads.push(limit);
    return reads.length === 1 ? page.promise : reloaded.promise;
  }, (next) => setRemote(next.remote));
  const paging = loader.loadOlder();
  assert.deepEqual(reads, [4000]);
  assert.equal(await loader.loadOlder(), false);

  const auto = Promise.withResolvers<FetchReply>();
  const { backgroundFetch, sync, calls, confirmed, setRemote } = setup(() => auto.promise, performance.timeOrigin, loader);
  const tick = backgroundFetch(true);
  await sync("pull", "merge");
  auto.resolve({ updated: 1, gaveWay: false, remote: "upstream" });
  await tick;
  assert.deepEqual(calls, ["auto", "ls-remote", "refresh"]);
  assert.deepEqual(reads, [4000]);

  page.resolve({ ...firstPage, loaded: 4000 });
  await paging;
  assert.equal(loader.history?.loaded, 4000);
  assert.deepEqual(reads, [4000, 4000]);
  assert.deepEqual(calls, ["auto", "ls-remote", "refresh"]);

  reloaded.resolve({ ...firstPage, loaded: 4000, remote: "upstream" });
  assert.deepEqual(await confirmed.promise, { kind: "pull", remote: "upstream", mode: "merge" });
  assert.equal(loader.changesPhase, "ready");
  assert.deepEqual(reads, [4000, 4000]);
  assert.deepEqual(calls, ["auto", "ls-remote", "refresh", "confirm:pull"]);
});

test("Activity shows an accepted tick and scopes Stop, reset and late events to its request", async () => {
  const auto = Promise.withResolvers<FetchReply>();
  const manual = Promise.withResolvers<FetchReply>();
  const { activity, backgroundFetch, calls, requests, event } = setup((timer) => timer ? auto.promise : manual.promise);
  const tick = backgroundFetch(true);
  const [{ id }] = requests;
  event(id, "upstream", { kind: "waiting" });
  assert.equal(activity.running?.title, "Fetching upstream");
  assert.equal(activity.running?.sub, "Waiting…");
  activity.stop();
  await activity.reset();
  assert.deepEqual(calls, ["auto", `stop:${id}`, `stop:${id}`]);
  const user = backgroundFetch(false);
  event(id, "upstream", { kind: "command", display: "git fetch upstream" });
  auto.reject({ kind: "cancelled" });
  await tick;
  assert.equal(activity.running?.id, requests[1].id);
  assert.deepEqual(activity.lines, []);
  assert.deepEqual(activity.recent, []);
  manual.resolve({ updated: 0, gaveWay: false, remote: "origin" });
  await user;
  assert.equal(activity.recent[0]?.state, "done");
});

test("a reloaded WebView starts above its previous fetch numbers", async () => {
  const fetch = async (): Promise<FetchReply> => ({ updated: 0, gaveWay: false, remote: "origin" });
  const previous = setup(fetch, 1_800_000_000_000);
  await previous.backgroundFetch(true);
  await previous.backgroundFetch(false);
  const reloaded = setup(fetch, 1_800_000_000_001);
  await reloaded.backgroundFetch(false);
  assert.ok(reloaded.requests[0].id > previous.requests[1].id);
  assert.ok(Number.isSafeInteger(reloaded.requests[0].id));
});

test("auto-fetch replaces the next interval for a timed retry and keeps it for a null retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const source = app.slice(app.indexOf("  const hasRemotes ="), app.indexOf("  async function chooseRepo("));
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  const calls: boolean[] = [];
  const first = Promise.withResolvers<number>();
  const globals = {
    history: { remotes: ["origin"] },
    $derived: (value: boolean) => value,
    $effect: (start: () => () => void) => t.after(start()),
    overviewShown: false,
    repo: {},
    scope: { isActive: () => true },
    autoFetchScheduled,
    repoWorkOnFocus,
    prefs: { get: (key: string) => ({ "oxbow.fetch.auto": true, "oxbow.fetch.interval": 1 })[key] },
    confirm: { request: null },
    document: { hidden: false },
    loading: false,
    activity: { hasFetch: false },
    backgroundFetch: (auto: boolean) => {
      calls.push(auto);
      return calls.length === 1 ? first.promise : Promise.resolve(null);
    },
  };
  Function(...Object.keys(globals), js)(...Object.values(globals));
  t.mock.timers.tick(5000);
  assert.deepEqual(calls, [true]);
  first.resolve(10_000);
  await first.promise;

  t.mock.timers.tick(9999);
  assert.equal(calls.length, 1);
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [true, true]);
  await Promise.resolve();

  t.mock.timers.tick(59_999);
  assert.equal(calls.length, 2, "the original timer was cleared");
  t.mock.timers.tick(1);
  assert.deepEqual(calls, [true, true, true], "a null retry keeps the regular interval");
  await Promise.resolve();

  globals.activity.hasFetch = true;
  t.mock.timers.tick(60_000);
  assert.equal(calls.length, 3, "a pending fetch skips the next tick");
  globals.activity.hasFetch = false;
  t.mock.timers.tick(60_000);
  assert.equal(calls.length, 4);
});

test("Working comparisons refresh for repeated saves even with unchanged status, staged only for index updates", async () => {
  const { loader } = historyLoader(async () => ({ ...firstPage, unchanged: true }));
  const stamps = () => [loader.comparisonRevision("allChanges"), loader.comparisonRevision("stagedOnly")];
  const at = Date.now() + 100;
  for (let i = 1; i <= 2; i++) {
    await loader.outsideChanged({ at: at + i, git: false, files: true, window: null });
    assert.deepEqual(stamps(), [i, 0]);
  }
  await loader.outsideChanged({ at: at + 3, git: true, files: false, window: null });
  assert.deepEqual(stamps(), [3, 1]);
  await loader.outsideChanged({ at: at + 4, git: true, files: false, refsOnly: true, window: null });
  assert.deepEqual(stamps(), [3, 1]);
});

test("A quiet history read does not swallow an earlier disk event for a working comparison", async () => {
  const { loader } = historyLoader(async () => ({ ...firstPage, unchanged: true }));
  await loader.refreshQuietly();
  const previous = loader.comparisonRevision("allChanges");
  await loader.outsideChanged({ at: 1, git: false, files: true, window: null });
  assert.equal(loader.comparisonRevision("allChanges"), previous + 1);
});

test("failed reopen suspends shared stars until a fresh History read", async () => {
  const first = Promise.withResolvers<typeof firstPage>();
  const { loader } = historyLoader(() => first.promise);
  assert.equal(loader.refsCurrent, true);
  const read = loader.refreshQuietly();
  assert.equal(loader.refsCurrent, false);
  first.reject("Cannot reopen");
  await read;
  assert.equal(loader.refsCurrent, false);
});

test("Reload in History and Favorites rechecks unreachable objects without changing HEAD or scanning cached files", async () => {
  const oid = "b".repeat(40);
  const head = { branch: "main", commit: "a".repeat(40) };
  const page = { ...firstPage, head };
  let missing = true;
  const calls: string[][] = [];
  const favorites = new Store({
    favorites: async () => snapshot(1, [entry, { ...entry, id: "saved", key: { kind: "commit", oid } }]),
    changeFavorite: async () => assert.fail(),
    favoriteFacts: async ({ keys }) => {
      calls.push(keys.map(k => k.kind));
      return keys.map(key => ({ key, status: key.kind === "file" ? "available" : missing ? "missing" : "outsideHistory" }));
    },
  });
  const { loader } = historyLoader(async () => page, () => {}, undefined, favorites);
  await favorites.open();
  favorites.history(page, true);
  favorites.git.show("saved");
  await tick();
  assert.equal(favorites.git.facts.get("saved")?.status, "missing");
  favorites.git.hide();
  missing = false;
  await loader.reload();
  favorites.history(loader.history, loader.refsCurrent);
  assert.equal(calls.length, 1);
  favorites.git.show("saved");
  await tick();
  assert.equal(favorites.git.facts.get("saved")?.status, "outsideHistory");
  missing = true;
  await loader.reload();
  favorites.history(loader.history, loader.refsCurrent);
  await tick();
  assert.equal(favorites.git.facts.get("saved")?.status, "missing");
  assert.deepEqual(calls.slice(1), [["commit"], ["commit"]]);
  favorites.git.hide();
  missing = false;
  favorites.git.show("saved");
  await tick();
  assert.equal(favorites.git.facts.get("saved")?.status, "outsideHistory");
});
