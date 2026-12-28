import assert from "node:assert/strict";
import fs from "node:fs";
import * as ts from "./transpile.ts";
import type { RefInfo } from "../src/lib/types.ts";
import type { MenuEntry } from "../src/lib/Menu.svelte";
import { test } from "node:test";
import {
  SIDEBAR_INITIAL_LIMIT, localBranchIndex, nextSidebarLimit, sidebarRemoteBranches, shownSidebarRefs, type RemoteBranchRow,
} from "../src/lib/sidebarLists.ts";

const refs = Array.from({ length: 42 }, (_, index) => ({ ref: { name: `branch-${index}`, kind: "local" as const } }));

test("a sidebar list starts at 10 and adds up to 25 at a time", () => {
  const first = SIDEBAR_INITIAL_LIMIT;
  const second = nextSidebarLimit(first, refs.length);
  const last = nextSidebarLimit(second, refs.length);
  assert.equal(first, 10);
  assert.equal(second, 35);
  assert.equal(last, 42);
  assert.deepEqual(shownSidebarRefs(refs, first, null), refs.slice(0, 10));
  assert.deepEqual(shownSidebarRefs(refs, second, null), refs.slice(0, 35));
  assert.deepEqual(shownSidebarRefs(refs, last, null), refs);
  assert.deepEqual(shownSidebarRefs(refs.slice(0, 3), first, null), refs.slice(0, 3));
});

test("a selected ref past the limit stays visible once, including when its page opens", () => {
  const selected = refs[31];
  assert.deepEqual(shownSidebarRefs(refs, 10, selected.ref), [...refs.slice(0, 10), selected]);
  assert.deepEqual(shownSidebarRefs(refs, 35, selected.ref), refs.slice(0, 35));
});

test("the list keeps an extra row only for a selected ref of its own kind", () => {
  const tags = refs.map(({ ref }) => ({ ref: { ...ref, kind: "tag" as const } }));
  assert.deepEqual(shownSidebarRefs(tags, 10, refs[31].ref), tags.slice(0, 10));
  assert.deepEqual(shownSidebarRefs(tags, 10, tags[31].ref), [...tags.slice(0, 10), tags[31]]);
});

const remote = (name: string, server = "origin"): RefInfo => ({
  kind: "remote", name: `${server}/${name}`, remote: server, target: name, tracking: null,
});
const local = (name: string, branch?: string, server = "origin"): RefInfo => ({
  kind: "local", name, remote: null, target: name,
  tracking: branch ? { branch, remote: server, gone: false, ahead: 0, behind: 0, rewritten: null, replay: null } : null,
});

test("configured upstreams never include the same-name checkout fallback", () => {
  const main = local("main");
  const first = local("feature/a", "team/a");
  const second = local("feature/b", "team/a");
  const fork = local("forked", "team/a", "fork");
  const refs = [main, first, fork, second, remote("main"), remote("team/a")];
  const { trackedBy } = localBranchIndex(refs);
  assert.equal(trackedBy("origin", "main"), undefined);
  assert.deepEqual(trackedBy("origin", "team/a"), [first, second]);
  assert.deepEqual(trackedBy("fork", "team/a"), [fork]);
  assert.deepEqual(sidebarRemoteBranches("origin", refs, new Map()).own[0].locals, [main]);
});

test("remote rows prefer actual tracking branches and keep name collisions outside Tracked locally", () => {
  const { own, tracked } = sidebarRemoteBranches("origin", [
    remote("docs"), remote("docs", "fork"), remote("free"), remote("release"), remote("new/topic"),
    local("docs", "docs", "fork"), local("manual", "docs"), local("second", "docs"), local("free"),
    local("release", "release", "fork"), local("other", "new/topic", "fork"),
  ], new Map());
  assert.deepEqual(tracked.map(b => [b.short, b.locals.map(l => l.name)]), [["docs", ["manual", "second"]]]);
  assert.deepEqual(own.map(b => [b.short, b.locals.map(l => l.name)]), [
    ["free", ["free"]], ["new/topic", []], ["release", ["release"]],
  ]);
});

test("only remote rows outside Tracked locally offer remote deletion", () => {
  const sidebar = fs.readFileSync(new URL("../src/lib/Sidebar.svelte", import.meta.url), "utf8");
  const source = sidebar.slice(sidebar.indexOf("  function checkoutItems("), sidebar.indexOf("  function detachedMenu("));
  const deps = {
    history: { head: { branch: "main" } }, menuIcons: {}, github: { gitlab: [] },
    compareItem: () => ({ kind: "item", label: "Compare" }), browseItem: () => ({ kind: "item", label: "Browse" }),
    mergeItems: () => [], branchFavorites: () => {},
  };
  const menu = Function(...Object.keys(deps), `
    let entries;
    function open(event, title, name, items) { entries = items; }
    ${ts.transpile(source, { target: ts.ScriptTarget.ES2022 })}
    return row => { remoteMenu({}, row); return entries; };
  `)(...Object.values(deps)) as (row: RemoteBranchRow) => MenuEntry[];
  const { own, tracked } = sidebarRemoteBranches("origin", [
    remote("main"), remote("docs"), remote("new"), remote("release"),
    local("main", "main"), local("manual", "docs"), local("release", "release", "fork"),
  ], new Map());
  assert.equal(tracked.length, 2);
  assert.equal(own.length, 2);
  for (const row of tracked) {
    const entries = menu(row);
    assert.ok(entries.some(e => e.kind === "item" && e.label === `Check Out ${row.locals[0].name}`));
    assert.ok(!entries.some(e => e.kind === "item" && e.label.startsWith("Delete")));
    assert.notEqual(entries.at(-1)?.kind, "sep");
  }
  for (const row of own) assert.ok(menu(row).some(e => e.kind === "item" && e.label === "Delete on origin…"));
});

test("remote checkout asks before creation or a different upstream and preserves worktree handling", () => {
  const source = fs.readFileSync(new URL("../src/lib/branches.ts", import.meta.url), "utf8");
  const fragment = source.slice(source.indexOf("export function remoteCheckoutRequest"), source.indexOf("/** Check out a commit without"));
  const request = Function("switchRequest", "chip", "comeAlong", ts.transpile(
    fragment.replaceAll("export function", "function") + "return remoteCheckoutRequest;", { target: ts.ScriptTarget.ES2022 },
  ))(
    (_scope: unknown, _ctx: unknown, branch: string) => branch === "busy" ? { button: "Open worktree", body: [] }
      : { action: { kind: "switch", branch }, body: [] },
    (_ctx: unknown, branch: string) => branch, () => "",
  );
  const checkout = (branch?: RefInfo) => request({}, { colorOf: () => 0 }, remote("feature/x"), "", branch);
  const create = checkout();
  assert.equal(create.always, true);
  assert.deepEqual(create.action, { kind: "track", branch: "feature/x", remote: "origin", stash: false });
  assert.equal(create.button, "Create and Switch");
  assert.deepEqual(checkout(local("manual", "feature/x")).action, { kind: "switch", branch: "manual" });
  assert.equal(checkout(local("feature/x")).always, undefined);
  const mismatch = checkout(local("feature/x", "feature/x", "fork"));
  assert.equal(mismatch.always, true);
  assert.equal(mismatch.focusCancel, true);
  assert.equal(mismatch.action.kind, "switch");
  assert.match(JSON.stringify(mismatch.body), /fork\/feature\/x/);
  assert.equal(checkout(local("busy", "feature/x")).button, "Open worktree");
});

// Exercise the sidebar's actual grouping and visibility rules without mounting the app.
test("branch menus keep checkout, sync and deletion scoped to the clicked branch", () => {
  const sidebar = fs.readFileSync(new URL("../src/lib/Sidebar.svelte", import.meta.url), "utf8");
  const source = sidebar.slice(sidebar.indexOf("  function branchMenu("), sidebar.indexOf("  function serverMenu("));
  const history = { head: { branch: "preview" }, trunk: "main", defaultRemote: "origin", rows: [] };
  const calls: string[] = [];
  let elsewhere = false;
  const deps = {
    history, branchFavorites: () => {}, menuIcons: {}, github: {}, pullBlock: null, pushBlock: null,
    isProtected: () => false, dropsPushed: () => false, gitlabOf: () => null,
    compareItem: () => ({ kind: "item", label: "Compare" }), browseItem: () => ({ kind: "item", label: "Browse" }),
    upstreamOf: (ref: { tracking: { gone: boolean } | null }) => !ref.tracking?.gone && ref.tracking,
    worktreeOf: () => elsewhere ? { name: "worktree" } : null,
    onSync: (name: string, kind: string) => calls.push(kind + " " + name),
  };
  const menu = Function(...Object.keys(deps), `
    let entries;
    function open(event, title, name, items) { entries = items; }
    ${ts.transpile(source)}
    return (name, tracking) => {
      branchMenu({}, { name, tracking });
      return entries.filter(e => e.kind === "item");
    };
  `)(...Object.values(deps)) as (name: string, tracking: { gone: boolean } | null) => Extract<MenuEntry, {kind: "item"}>[];
  const labels = (name: string, tracking: { gone: boolean } | null) => menu(name, tracking).map(e => e.label);
  for (const upstream of [null, { gone: false }, { gone: true }]) {
    assert.ok(!labels("main", upstream).some(label => /^(Delete|Rename)/.test(label)));
    assert.ok(!labels("preview", upstream).some(label => label.startsWith("Delete")));
  }
  const gone = labels("topic", { gone: true });
  assert.equal(gone.filter(label => label.startsWith("Delete")).length, 1);
  assert.equal(gone.at(-1), "Delete…");
  assert.ok(!gone.includes("Pull"));
  assert.ok(!labels("preview", { gone: true }).includes("Push"));
  const head = menu("preview", { gone: false });
  assert.deepEqual(head.slice(0, 4).map(e => e.label), ["Copy Name", "Browse", "Pull", "Push"]);
  for (const item of head.slice(2, 4)) item.run();
  assert.deepEqual(calls, ["pull preview", "push preview"]);
  elsewhere = true;
  assert.equal(labels("topic", { gone: true })[0], "Open worktree");
  assert.ok(!labels("topic", { gone: true }).includes("Delete…"));
});

test("branch sync stops if the checkout or active tab changes during a read", async () => {
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const source = app.slice(app.indexOf("  async function sync("), app.indexOf("  activity.queueBlocked ="));
  for (const change of ["checkout", "tab", "upstream", "none"]) {
    const remoteCtx = { branch: "topic", tracking: { gone: false } };
    const requests: string[] = [];
    let active = true;
    const deps = {
      remoteCtx, repo: {}, history: { submodules: [] }, activity: { queued: [] },
      scope: { isActive: () => active }, prefs: { get: () => false }, syncBlock: () => null,
      loader: { refreshForSync: async () => { if (change === "checkout") remoteCtx.branch = "main"; } },
      api: { pullSetup: async () => {
        if (change === "tab") active = false;
        if (change === "upstream") remoteCtx.tracking.gone = true;
        return {};
      } },
      pullRequest: (ctx: typeof remoteCtx) => ctx.branch,
      confirm: { run: (branch: string) => requests.push(branch) },
    };
    const sync = Function(...Object.keys(deps), ts.transpile(source + "return sync;", { target: ts.ScriptTarget.ES2022 }))(...Object.values(deps));
    await sync("pull", undefined, undefined, "topic");
    assert.deepEqual(requests, change === "none" ? ["topic"] : []);
  }
});

test("a stale upstream kept for display cannot authorize Push, even during Retry", () => {
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const remote = fs.readFileSync(new URL("../src/lib/remote.ts", import.meta.url), "utf8");
  const context = app.slice(app.indexOf("  const unpushed ="), app.indexOf("  const pullBlock ="));
  const block = remote.slice(remote.indexOf("function target("), remote.indexOf("export function canPull(")).replace("export function", "function");
  const check = Function("history", "reads", "headColor", "$derived", "errorLine", ts.transpile(
    context + block + 'return syncBlock(remoteCtx, "push");', { target: ts.ScriptTarget.ES2022 },
  ));
  const history = { head: { branch: "topic" }, rows: [], tracking: { remote: "old", branch: "old" } };
  for (const phase of ["stale", "loading", "failed", "ready"]) {
    const tracking = { phase, error: phase === "ready" ? null : "read failed", at: 1 };
    const reason = check(history, { tracking }, 0, (v: unknown) => v, String);
    if (phase === "ready") assert.equal(reason, null);
    else assert.equal(reason.fixes[0].fix, "retry", phase);
  }
});

test("Commit & Push always reviews a fresh child commit on the same active branch", async () => {
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const source = app.slice(app.indexOf("  async function pushAfterCommit("), app.indexOf("  activity.queueBlocked ="));
  for (const change of ["blocked", "checkout", "tab", "stale", "otherParent", "busy", "otherRepo", "publish", "push"]) {
    const remoteCtx = { branch: "topic", tracking: change === "publish" ? null : { gone: false } };
    const requests: unknown[] = [];
    const notices: string[] = [];
    let active = true;
    const deps = {
      remoteCtx, repo: { path: "/demo" }, history: { submodules: ["module"] }, activity: { hasFetch: change === "busy", queued: [] },
      headRow: { id: change === "stale" ? "before" : "after", parents: [change === "otherParent" ? "other" : "before"] },
      scope: { isActive: () => active }, syncBlock: () => change === "blocked" ? {} : null,
      loader: { refreshForSync: async () => { if (change === "checkout") remoteCtx.branch = "main"; } },
      api: { unpushedSubmodules: async () => { if (change === "tab") active = false; return ["module"]; } },
      pushRequest: (ctx: typeof remoteCtx & { expectedHead: string }, subs: string[]) => ({ branch: ctx.branch, expectedHead: ctx.expectedHead, subs }),
      confirm: { run: (request: unknown) => requests.push(request), say: (text: string) => notices.push(text) },
      refresh: async () => {}, checkRemoteTags: () => {}, openConflicts: () => {},
    };
    const push = Function(...Object.keys(deps), ts.transpile(source + "return pushAfterCommit;", { target: ts.ScriptTarget.ES2022 }))(...Object.values(deps));
    await push(change === "otherRepo" ? "/elsewhere" : "/demo", "topic", "before");
    assert.deepEqual(notices, ["otherRepo", "push", "publish"].includes(change) ? [] : ["Committed locally. Review the current branch before pushing."], change);
    assert.deepEqual(requests, ["push", "publish"].includes(change) ? [{ branch: "topic", expectedHead: "after", subs: ["module"], always: true }] : [], change);
  }
});
