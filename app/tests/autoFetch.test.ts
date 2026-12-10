import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";
import { Reloads, Tickets } from "../src/lib/loads.ts";
import { confirmedClean, reloadNews, settle } from "../src/lib/reads.ts";
import { autoFetchScheduled, repoWorkOnFocus } from "../src/lib/tabWork.ts";
import type { FileChange, FileStatus, History } from "../src/lib/types.ts";

const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");

test("auxiliary popovers can use the fallback scope without subscribing to fetch events", () => {
  const source = fs.readFileSync(new URL("../src/lib/repoScope.ts", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  let created = 0;
  const globals = {
    ...Object.fromEntries("api confirm draftSaves github lens lfs nav oplog search start tips".split(" ").map(key => [key, {}])),
    getContext: () => undefined,
    KeptScreens: class {},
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
  refreshForSync(): Promise<void>;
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
      run: async (request: SyncRequest) => {
        calls.push(`confirm:${request.kind}`);
        confirmed.resolve(request);
      },
    },
    checkRemoteTags: () => {},
    openConflicts: () => {},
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
    preparing, availability, setOverview, wake: () => wake(),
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
  remote: "origin", loaded: 2000, truncated: true, rows: [], worktrees: [], submodules: [], refs: [], stashes: [],
  changes: { staged: [], unstaged: [], conflicted: [], counted: true },
  operation: null, bisect: null, problems: [],
} as History & { remote: string };

function historyLoader(
  history: (limit: number, until: string | null, key: string | null, focus: boolean, quiet: boolean) => Promise<typeof firstPage>,
  reloaded = (_next: typeof firstPage) => {},
  workingSnapshot?: () => Promise<Pick<History, "snapshot" | "changes" | "changesStamp">>,
) {
  let oplogLoads = 0;
  const source = fs.readFileSync(new URL("../src/lib/historyLoad.svelte.ts", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/export /g, "");
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  const globals = {
    Reloads,
    $state: (value: unknown) => value,
    $derived: (value: unknown) => value,
    api: { history, workingSnapshot },
    confirm: { running: false, indexUpdate: null as "running" | number | null },
    document: { visibilityState: "visible" },
    activity: { outside: () => {} },
    withRows: (history: unknown) => history,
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
    assert.equal(loader.checkingOutsideChanges, !refsOnly);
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
  assert.equal(loader.checkingOutsideChanges, true);
  assert.equal(confirmedClean(loader.history!, loader.reads), true);

  const file: FileChange = { path: "new.txt", status: "untracked", oldPath: null, additions: 0, deletions: 0, binary: false };
  outsideRead.resolve({ ...firstPage, changes: { ...firstPage.changes!, unstaged: [file] } });
  await outside;
  assert.equal(loader.changesPhase, "ready");
  assert.equal(loader.checkingOutsideChanges, false);
  assert.equal(confirmedClean(loader.history!, loader.reads), false);
});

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
    assert.equal(loader.checkingOutsideChanges, false);
    first.resolve(firstPage);
    await refreshed;
    assert.equal(loader.changesPhase, "loading");
    assert.equal(loader.checkingOutsideChanges, false);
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
  assert.equal(loader.checkingOutsideChanges, false);
  retry.resolve(firstPage);
  await outside;
  assert.equal(loader.changesPhase, "ready");
});

test("a repository action or index write hides the old status during an outside read", async () => {
  const read = Promise.withResolvers<typeof firstPage>();
  const { loader, confirm } = historyLoader(() => read.promise);
  const outside = loader.outsideChanged({ git: false, files: true, at: Date.now(), window: null });
  assert.equal(loader.checkingOutsideChanges, true);
  confirm.running = true;
  assert.equal(loader.checkingOutsideChanges, false);
  confirm.running = false;
  confirm.indexUpdate = "running";
  assert.equal(loader.checkingOutsideChanges, false);
  read.resolve(firstPage);
  await outside;
});

test("a failed outside read clears the last confirmed status", async () => {
  const read = Promise.withResolvers<typeof firstPage>();
  const { loader } = historyLoader(() => read.promise);
  const outside = loader.outsideChanged({ git: false, files: true, at: Date.now(), window: null });
  assert.equal(loader.checkingOutsideChanges, true);
  read.reject(new Error("History failed"));
  await outside;
  assert.equal(loader.changesPhase, "failed");
  assert.equal(loader.checkingOutsideChanges, false);
});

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
