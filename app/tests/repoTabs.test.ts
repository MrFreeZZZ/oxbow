import assert from "node:assert/strict";
import fs from "node:fs";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import type * as Drafts from "../src/lib/commitDrafts.svelte.ts";
import { test } from "node:test";
import { api, apiForSession, type RepoNotice, type RepoTabOpen } from "../src/lib/api.ts";
import { splitMessage } from "../src/lib/messageHistory.ts";
import { DIALOG_IN_THE_WAY, isPending, readTabLayout, removeSavedWorktree, repoTabActions, RepoTabs, saveTabLayout, type OpenFrom, type OpenTab, type ShownTab } from "../src/lib/repoTabs.ts";
import type { History, RepoSummary } from "../src/lib/types.ts";

const summary = (id: number): RepoSummary => ({ path: `/repo/${id}`, canonicalPath: `/repo/${id}`, name: String(id), restricted: [], untrusted: null });
const history = {} as History;
const opened = (session: number): RepoTabOpen => ({ kind: "opened", session, repo: summary(session) });

type TabBackend = ConstructorParameters<typeof RepoTabs>[0];

function windowTabs(
  backend: Omit<TabBackend, "closeBatch" | "publish" | "updateProjects"> & Partial<Pick<TabBackend, "closeBatch" | "publish" | "updateProjects">>,
  beforeClose = async (_id: number) => true,
  hooks: Partial<Pick<ConstructorParameters<typeof RepoTabs>[1], "canSwitch" | "switchProblem" | "repoSelected" | "showHome" | "releaseProject" | "beforeCloseBatch">> = {},
) {
  const state = { tabs: [] as readonly ShownTab[], active: null as number | null, highlighted: null as number | null, free: true };
  const errors: unknown[] = [];
  const notices: RepoNotice[] = [];
  let tabs!: RepoTabs;
  const from: OpenFrom = {
    live: () => true,
    trust: async () => null,
    reopened: () => {},
    fail: async (_path, error) => { errors.push(error); },
  };
  tabs = new RepoTabs({
    publish: async () => {},
    updateProjects: async () => {},
    closeBatch: async (ids, next, previous) => {
      if (next !== null && next !== previous) await backend.activate(next);
      for (const id of ids) await backend.close(id);
    },
    ...backend,
  }, {
    show: (tabs, active, highlighted) => Object.assign(state, { tabs, active, highlighted }),
    canSwitch: hooks.canSwitch ?? (() => state.free),
    switchProblem: hooks.switchProblem,
    repoSelected: hooks.repoSelected,
    showHome: hooks.showHome,
    releaseProject: hooks.releaseProject,
    beforeClose,
    beforeCloseBatch: hooks.beforeCloseBatch ?? (async () => true),
    whileClosing: (run) => run(),
    notice: (notice) => notices.push(notice),
    restored: from,
  });
  return { tabs, state, from, errors, notices };
}

test("opening a restored tab's folder uses its session if the saved path is no longer known", async () => {
  const { tabs, state, from } = windowTabs({
    open: async path => opened(Number(path.split("/").at(-1))),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2"], active: "/repo/1" }, path => tabs.open(path, from));
  const pending = state.tabs[1];
  assert.ok(isPending(pending));
  const calls: unknown[] = [];
  await tabs.openFolder(pending, async (id, path) => { calls.push([id, path]); });
  assert.equal(state.active, 1);
  assert.ok(isPending(state.tabs[1]));
  await assert.rejects(tabs.openFolder(pending, async () => { throw "The repository folder is missing or inaccessible."; }),
    (error) => error === "The repository folder is missing or inaccessible.");
  assert.equal(state.active, 1);
  await tabs.openFolder(pending, async (id, path) => {
    calls.push([id, path]);
    if (path) throw { kind: "repositoryNotRemembered", message: "The repository folder is missing or inaccessible." };
  });
  assert.deepEqual(calls, [[null, "/repo/2"], [null, "/repo/2"], [2, undefined]]);
  assert.equal(state.active, 2);
});

test("choosing Home keeps the last repository and an in-flight open does not steal focus", async () => {
  let selections = 0;
  let finishHistory!: (value: History) => void;
  let started!: () => void;
  const loading = new Promise<void>(resolve => { started = resolve; });
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async (id) => id === 1 ? history : new Promise<History>(resolve => {
      finishHistory = resolve;
      started();
    }),
    activate: async () => {},
    close: async () => {},
  }, undefined, { repoSelected: () => { selections++; } });
  await tabs.open("1", from);
  const opening = tabs.open("2", from);
  await loading;
  tabs.selectHome();
  finishHistory(history);
  await opening;
  assert.deepEqual(state.tabs.map(tab => tab.id), [1, 2]);
  assert.equal(state.active, 1);
  assert.equal(selections, 1);
  await tabs.activate(1);
  assert.equal(selections, 2, "choosing the last repository explicitly leaves Home");
});

test("repository shortcuts wrap in tab order and close picks the right neighbor, then the left", async () => {
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  for (const id of ["1", "2", "3", "4"]) await tabs.open(id, from);
  await tabs.step(1);
  assert.equal(state.active, 1);
  await tabs.step(-1);
  assert.equal(state.active, 4);
  await tabs.activate(2);
  await tabs.close(2);
  assert.equal(state.active, 3);
  await tabs.close(4);
  assert.equal(state.active, 3);
  await tabs.close(3);
  assert.equal(state.active, 1);
  await tabs.close(1);
  assert.equal(state.active, null);
});

test("dragging a tab reorders the list and leaves the active repository in place", async () => {
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  for (const id of ["1", "2", "3"]) await tabs.open(id, from);
  await tabs.move(1, 2);
  assert.deepEqual(state.tabs.map(tab => tab.id), [2, 3, 1]);
  assert.equal(state.active, 3);
  await tabs.move(3, 0);
  assert.deepEqual(state.tabs.map(tab => tab.id), [3, 2, 1]);
  assert.equal(state.active, 3);
  await tabs.move(3, 0);
  await tabs.move(9, 1);
  assert.deepEqual(state.tabs.map(tab => tab.id), [3, 2, 1]);
});

test("collapsing the active project chooses a visible neighbor and keyboard stepping skips hidden tabs", async () => {
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  for (const id of ["1", "2", "3", "4"]) await tabs.open(id, from);
  await tabs.putProject({ id: "project", name: "", color: "blue", paths: ["/repo/2", "/repo/3"], collapsed: false });
  await tabs.activate(3);
  await tabs.toggleProject("project");
  assert.equal(state.active, 4);
  await tabs.step(-1);
  assert.equal(state.active, 1);
  await tabs.activate(3);
  assert.equal(tabs.projects[0].collapsed, false);
  await tabs.activate(2);
  await tabs.toggleProject("project");
  assert.equal(state.active, 1, "the preceding tab is closer than the next visible tab after the group");
});

test("external closure of the last visible repository shows Home while projects stay collapsed", async () => {
  let home = false;
  const { tabs, state, from } = windowTabs({
    open: async path => opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  }, undefined, { showHome: () => { home = true; } });
  await tabs.open("1", from);
  await tabs.open("2", from);
  await tabs.putProject({ id: "project", name: "", color: "blue", paths: ["/repo/1"], collapsed: true });
  await tabs.receive({ event: "repo-closed", session: 2, payload: null });
  assert.equal(state.active, null);
  assert.equal(home, true);
  assert.equal(tabs.projects[0].collapsed, true);
});

test("reopening a project keeps existing membership and newly opened standalone tabs when a member belongs to another window", async () => {
  const { tabs, state, from } = windowTabs({
    open: async (path) => path === "/repo/3" ? { kind: "otherWindow", window: "second" } : opened(Number(path.split("/").at(-1))),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await tabs.open("/repo/1", from);
  await tabs.putProject({ id: "original", name: "Original", color: "gray", collapsed: false, paths: ["/repo/1"] });
  assert.equal(await tabs.reopenProject({ id: "saved", name: "Saved", color: "orange", paths: ["/repo/2", "/repo/3"] }, from), false);
  assert.deepEqual(state.tabs.map(tab => tab.id), [1, 2]);
  assert.deepEqual(tabs.projects.map(project => project.id), ["original"]);
  assert.equal(state.active, 1);
});

test("a failed project reopen preserves another project's pending member", async () => {
  const { tabs, state, from } = windowTabs({
    open: async path => path === "/repo/2" ? { kind: "otherWindow", window: "second" } : opened(1),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  const original = { id: "original", name: "", color: "blue", collapsed: false, paths: ["/repo/2"] } as const;
  await tabs.restore({ paths: ["/repo/1", "/repo/2"], active: "/repo/1",
    projects: [{ ...original, paths: [...original.paths] }] }, path => tabs.open(path, from));
  assert.equal(await tabs.reopenProject({ id: "saved", name: "", color: "orange", paths: ["/repo/2"] }, from), false);
  assert.equal(tabs.projects[0].id, original.id);
  assert.equal(state.tabs.length, 2);
  assert.ok(isPending(state.tabs[1]));
});

test("a failed project reopen leaves an in-flight tab selection intact", async () => {
  const { tabs, state, from } = windowTabs({
    open: async path => path === "/repo/3" ? { kind: "otherWindow", window: "second" } : opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await tabs.open("1", from);
  await tabs.open("2", from);
  const selecting = tabs.activate(1);
  const reopening = tabs.reopenProject({ id: "saved", name: "", color: "blue", paths: ["/repo/3"] }, from);
  assert.equal(await reopening, false);
  await selecting;
  assert.equal(state.active, 1);
});

test("project edits and ordinary closes publish the current catalog membership", async () => {
  const changes: unknown[] = [];
  const { tabs, from } = windowTabs({
    open: async path => opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
    updateProjects: async change => { changes.push(change); },
    closeBatch: async (_ids, _active, _previous, change) => { changes.push(change); },
  });
  await tabs.open("1", from);
  await tabs.open("2", from);
  const original = { id: "project", name: "Payments", color: "blue", paths: ["/repo/1"] } as const;
  await tabs.putProject({ ...original, paths: [...original.paths], collapsed: false });
  await tabs.editProject("project", { name: "Billing", color: "orange" });
  await tabs.moveIntoProject("/repo/2", "project", null);
  await tabs.close(2);
  await tabs.close(1);
  const edited = { ...original, name: "Billing", color: "orange" };
  assert.deepEqual(changes, [
    { kind: "update", projects: [original], removed: [] },
    { kind: "update", projects: [edited], removed: [] },
    { kind: "update", projects: [{ ...edited, paths: ["/repo/1", "/repo/2"] }], removed: [] },
    { kind: "update", projects: [edited], removed: [] },
    { kind: "update", projects: [], removed: ["project"] },
  ]);
});

test("a restored group releases its claim when its only tab is in another window", async () => {
  const released: string[] = [];
  const { tabs, state, from } = windowTabs({
    open: async () => ({ kind: "otherWindow", window: "second" }),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
    updateProjects: async () => { assert.fail("The saved project must remain intact"); },
  }, undefined, { releaseProject: id => released.push(id) });
  await tabs.restore({ paths: ["/repo/1"], active: "/repo/1",
    projects: [{ id: "project", name: "Billing", color: "blue", paths: ["/repo/1"], collapsed: false }],
  }, path => tabs.open(path, from));
  assert.deepEqual(state.tabs, []);
  assert.deepEqual(tabs.projects, []);
  assert.deepEqual(released, ["project"]);
});

test("collapse tries another visible repository when the nearest restored repository fails to open", async () => {
  const { tabs, state, from } = windowTabs({
    open: async path => {
      if (path === "/repo/2") throw new Error("Missing repository");
      return opened(Number(path.split("/").at(-1)));
    },
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2", "/repo/3"], active: "/repo/1",
    projects: [{ id: "group", name: "Group", color: "blue", collapsed: false, paths: ["/repo/1"] }] },
  path => tabs.open(path, from));
  await tabs.toggleProject("group");
  assert.equal(state.active, 3);
});

test("closing a project with a blocked draft keeps the tabs and skips the catalog update", async () => {
  let blocked = true;
  const asked: number[][] = [];
  const changes: unknown[] = [];
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
    closeBatch: async (_ids, _next, _previous, change) => { changes.push(change); },
  }, async id => !blocked || id !== 2, { beforeCloseBatch: async ids => { asked.push([...ids]); return false; } });
  await tabs.open("1", from);
  await tabs.open("2", from);
  await tabs.putProject({ id: "project", name: "", color: "blue", paths: ["/repo/1", "/repo/2"], collapsed: false });
  await tabs.closeProject("project", false);
  assert.deepEqual(asked, []);
  blocked = false;
  await tabs.closeProject("project", false);
  assert.deepEqual(asked, [[1, 2]]);
  assert.equal(state.active, 2);
  assert.deepEqual(changes, []);
  assert.equal(state.tabs.length, 2);
  assert.equal(tabs.projects.length, 1);
});

test("the next run opens only the active repository and keeps the others until they are shown", async () => {
  let saved: string | null = null;
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => { saved = value; },
  };
  const original = [1, 2, 3, 4].map(id => ({ id, repo: summary(id), history }));
  original[0].repo.canonicalPath = "/canonical/worktree";
  assert.equal(readTabLayout(storage), null);
  saveTabLayout(original, 2, storage);
  const layout = readTabLayout(storage);
  assert.ok(layout);
  const opened: string[] = [];
  const { tabs, state, from, errors } = windowTabs({
    async open(path) {
      opened.push(path);
      const original = Number(path.at(-1));
      if (original === 3) throw new Error("Folder is unavailable");
      return { kind: "opened", session: original + 10, repo: { ...summary(original), canonicalPath: original === 1 ? "/canonical/worktree" : path } };
    },
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await tabs.restore(layout, path => tabs.open(path, from));
  assert.deepEqual(opened, ["/repo/2"]);
  assert.deepEqual(state.tabs.map(tab => tab.repo.path), ["/repo/1", "/repo/2", "/repo/3", "/repo/4"]);
  assert.equal(isPending(state.tabs[0]), true);
  assert.equal(state.tabs[0].repo.canonicalPath, "/canonical/worktree");
  assert.equal(isPending(state.tabs[1]), false);
  assert.equal(state.active, 12);
  assert.equal(errors.length, 0);

  await tabs.activate(state.tabs[0].id);
  assert.equal(state.active, 11);
  assert.deepEqual(state.tabs.map(tab => tab.id), [11, 12, state.tabs[2].id, state.tabs[3].id]);
  assert.equal(isPending(state.tabs[0]), false);

  const unavailable = state.tabs[2].id;
  await tabs.activate(unavailable);
  assert.equal(state.active, 11);
  assert.equal(state.highlighted, 11);
  assert.equal(isPending(state.tabs[2]), true);
  assert.match(String(errors[0]), /Folder is unavailable/);

  await tabs.close(state.tabs[3].id);
  assert.deepEqual(state.tabs.map(tab => tab.repo.path), ["/repo/1", "/repo/2", "/repo/3"]);
  assert.equal(state.active, 11);

  saveTabLayout([], null, storage);
  assert.deepEqual(readTabLayout(storage), { paths: [], active: null });
  saved = '{"paths":[42],"active":null}';
  assert.equal(readTabLayout(storage), null);
});

test("a restored tab owned by another window is removed once and stays gone on restart", async () => {
  const owner = windowTabs({
    open: async (path) => opened(Number(path.at(-1))),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await owner.tabs.open("/repo/2", owner.from);
  await owner.tabs.open("/repo/4", owner.from);

  const requested = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const opens: string[] = [];
  const reads: number[] = [];
  const backend = {
    async open(path: string): Promise<RepoTabOpen> {
      opens.push(path);
      if (path !== "/repo/2") return opened(Number(path.at(-1)));
      requested.resolve();
      await reply.promise;
      await owner.tabs.receive({ session: 2, event: "repo-activate-request", payload: null });
      return { kind: "otherWindow", window: "repo-2" };
    },
    async history(id: number) { reads.push(id); return history; },
    activate: async () => {},
    close: async () => assert.fail("a placeholder has no local session to close"),
  };
  let selections = 0;
  const { tabs, state, from, errors } = windowTabs(backend, undefined, { repoSelected: () => { selections++; } });
  await tabs.restore({ paths: ["/repo/1", "/repo/2", "/repo/3"], active: "/repo/3" }, path => tabs.open(path, from));
  tabs.selectHome();
  const placeholder = state.tabs[1].id;
  const first = tabs.activate(placeholder);
  await requested.promise;
  const repeat = tabs.activate(placeholder);
  reply.resolve();
  await Promise.all([first, repeat]);
  await tabs.activate(placeholder);
  assert.deepEqual(opens, ["/repo/3", "/repo/2"]);
  assert.equal(owner.state.active, 2);
  assert.equal(state.active, 3);
  assert.equal(state.highlighted, 3);
  assert.equal(selections, 1, "the redirect does not select a local repository over Home");
  assert.deepEqual(errors, []);

  let saved = "";
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => { saved = value; },
  };
  saveTabLayout(state.tabs, tabs.layoutActive, storage);
  const layout = readTabLayout(storage);
  assert.deepEqual(layout, { paths: ["/repo/1", "/repo/3"], active: "/repo/3" });
  const restarted = windowTabs(backend);
  await restarted.tabs.restore(layout, path => restarted.tabs.open(path, restarted.from));
  assert.deepEqual(restarted.state.tabs.map(tab => tab.repo.path), ["/repo/1", "/repo/3"]);
  assert.equal(restarted.state.active, 3);
  assert.deepEqual(opens, ["/repo/3", "/repo/2", "/repo/3"]);
  assert.deepEqual(reads, [3, 3]);
});

test("a startup redirect keeps the saved selection only if its placeholder survives", async () => {
  for (const { paths, explicit, remaining, savedActive } of [
    { paths: ["/repo/1", "/repo/2"], explicit: null, remaining: ["/repo/1"], savedActive: null },
    { paths: ["/repo/1", "/repo/2"], explicit: "/repo/1", remaining: ["/repo/2"], savedActive: "/repo/2" },
    { paths: ["/repo/2"], explicit: null, remaining: [], savedActive: null },
  ]) {
    const { tabs, state, from } = windowTabs({
      open: async () => ({ kind: "otherWindow", window: "repo-2" }),
      history: async () => assert.fail("the repository belongs to another window"),
      activate: async () => assert.fail("the repository belongs to another window"),
      close: async () => assert.fail("a placeholder has no local session to close"),
    });
    await tabs.restore({ paths, active: "/repo/2" }, path => tabs.open(path, from), explicit);
    assert.deepEqual(state.tabs.map(tab => tab.repo.path), remaining);
    assert.equal(state.active, null);
    assert.equal(state.highlighted, null);
    assert.equal(state.tabs.find(tab => tab.id === tabs.layoutActive)?.repo.path ?? null, savedActive);
  }
});

test("a failed startup keeps the saved selection on remount until a tab is selected or closed", async () => {
  const layout = { paths: ["/repo/1", "/repo/2", "/repo/3", "/repo/4"], active: "/repo/2" };
  for (const explicit of [null, "/missing"]) {
    let saved = JSON.stringify(layout);
    const storage = {
      getItem: () => saved,
      setItem: (_key: string, value: string) => { saved = value; },
    };
    const opens: string[] = [];
    for (const argument of [explicit, null]) {
      const { tabs, state, from, errors } = windowTabs({
        async open(path) {
          opens.push(path);
          if (path === "/repo/2" || path === "/missing") throw new Error("Folder is unavailable");
          return opened(Number(path.at(-1)));
        },
        history: async () => history,
        activate: async () => {},
        close: async () => {},
      });
      await tabs.restore(readTabLayout(storage)!, path => tabs.open(path, from), argument);
      assert.match(String(errors[0]), /Folder is unavailable/);
      assert.equal(state.active, null);
      assert.equal(state.tabs.every(isPending), true);
      saveTabLayout(state.tabs, tabs.layoutActive, storage);
      assert.deepEqual(readTabLayout(storage), layout);
      if (opens.length === 2) {
        if (explicit) {
          await tabs.close(state.tabs[0].id);
          saveTabLayout(state.tabs, tabs.layoutActive, storage);
          assert.deepEqual(readTabLayout(storage), { paths: ["/repo/2", "/repo/3", "/repo/4"], active: "/repo/2" });
          await tabs.removeRestored("/repo/3");
          saveTabLayout(state.tabs, tabs.layoutActive, storage);
          assert.deepEqual(readTabLayout(storage), { paths: ["/repo/2", "/repo/4"], active: "/repo/2" });
          await tabs.removeRestored("/repo/2");
          saveTabLayout(state.tabs, tabs.layoutActive, storage);
          assert.deepEqual(readTabLayout(storage), { paths: ["/repo/4"], active: null });
        } else {
          await tabs.activate(state.tabs[0].id);
          saveTabLayout(state.tabs, tabs.layoutActive, storage);
          assert.deepEqual(readTabLayout(storage), { paths: layout.paths, active: "/repo/1" });
        }
      }
    }
    assert.deepEqual(opens, explicit ? [explicit, "/repo/2"] : ["/repo/2", "/repo/2", "/repo/1"]);
  }
});

test("a startup argument opens first and reuses a saved tab by canonical folder or appends a new one", async () => {
  const layout = { paths: ["/saved-alias", "/repo/2"], active: "/repo/2", canonicalPaths: { "/saved-alias": "/repo/1" } };
  for (const [argument, id, order] of [
    ["/repo/2", 2, ["/saved-alias", "/repo/2"]],
    ["/another-alias", 1, ["/repo/1", "/repo/2"]],
    ["/repo/3", 3, ["/saved-alias", "/repo/2", "/repo/3"]],
  ] as const) {
    const opens: string[] = [];
    const { tabs, state, from } = windowTabs({
      async open(path) { opens.push(path); return opened(id); },
      history: async () => history,
      activate: async () => {},
      close: async () => {},
    });
    await tabs.restore(layout, path => tabs.open(path, from), argument);
    assert.deepEqual(opens, [argument]);
    assert.deepEqual(state.tabs.map(tab => tab.repo.path), order);
    assert.deepEqual(state.tabs.filter(tab => !isPending(tab)).map(tab => tab.id), [id]);
    assert.equal(state.active, id);
    assert.equal(tabs.layoutActive, id);
  }
});

test("a layout from an older run with no active path still opens the last tab", async () => {
  const opens: string[] = [];
  const { tabs, state, from } = windowTabs({
    async open(path) { opens.push(path); return opened(Number(path.at(-1))); },
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2"], active: null }, path => tabs.open(path, from));
  assert.deepEqual(opens, ["/repo/2"]);
  assert.equal(state.active, 2);
  assert.equal(isPending(state.tabs[0]), true);
});

test("closing the active tab commits before opening the next restored repository", async () => {
  const events: string[] = [];
  const { tabs, state, from } = windowTabs({
    open: async (path) => { events.push(`open:${path}`); return opened(Number(path.at(-1))); },
    history: async () => history,
    activate: async () => {},
    close: async (id) => { events.push(`close:${id}`); },
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2", "/repo/4"], active: "/repo/1" }, path => tabs.open(path, from));
  await tabs.close(1);
  assert.equal(state.active, 2);
  assert.deepEqual(state.tabs.map(tab => tab.repo.path), ["/repo/2", "/repo/4"]);
  assert.deepEqual(events, ["open:/repo/1", "close:1", "open:/repo/2"]);
});

test("worktree removal drops a restored alias and selects a surviving tab without leaving Home", async () => {
  let selections = 0;
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path.at(-1))),
    history: async () => history,
    activate: async () => {},
    close: async () => { assert.fail("removal already detached its session"); },
  }, undefined, { repoSelected: () => { selections++; } });
  await tabs.restore({
    paths: ["/repo/1", "/alias/3", "/repo/2"],
    active: "/repo/1",
    canonicalPaths: { "/alias/3": "/repo/3" },
  }, path => tabs.open(path, from));
  await tabs.activate(state.tabs[2].id);
  await tabs.activate(1);
  tabs.selectHome();
  const before = selections;

  await tabs.removeRestored("/repo/3");
  await tabs.receive({ session: 1, event: "repo-closed", payload: null });
  assert.deepEqual(state.tabs.map(tab => tab.id), [2]);
  assert.equal(state.active, 2);
  assert.equal(selections, before);
});

test("an open tab stays selected when a restored tab finishes opening afterwards", async () => {
  const reading = Promise.withResolvers<void>();
  let release: (value: History) => void = () => {};
  const activated: number[] = [];
  const published: number[] = [];
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path.at(-1))),
    history: async (id) => {
      if (id === 1) {
        reading.resolve();
        return new Promise<History>((resolve) => { release = resolve; });
      }
      return history;
    },
    activate: async (id) => { activated.push(id); },
    publish: async (id) => { published.push(id); },
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2"], active: "/repo/2" }, path => tabs.open(path, from));
  const opening = tabs.activate(state.tabs[0].id);
  await reading.promise;
  await tabs.activate(2);
  release(history);
  await opening;
  assert.equal(state.active, 2);
  assert.equal(state.highlighted, 2);
  assert.equal(isPending(state.tabs[0]), false);
  assert.equal(activated.at(-1), 2);
  assert.deepEqual(published, [1]);
});

test("turning tabs back on restores the reordered layout and keeps the active session", async () => {
  const opens: string[] = [];
  const { tabs, state, from } = windowTabs({
    open: async (path) => {
      opens.push(path);
      return { kind: "opened", session: opens.length, repo: summary(Number(path.at(-1))) };
    },
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2", "/repo/3"], active: "/repo/2" }, path => tabs.open(path, from));
  await tabs.open("/repo/1", from);
  const current = state.tabs[0];
  await tabs.move(current.id, 2);
  tabs.setMode(false, [1]);
  assert.deepEqual(state.tabs, [current]);
  tabs.setMode(false); // Another failed settings change leaves the saved layout intact.
  tabs.setMode(true);
  assert.deepEqual(state.tabs.map(tab => tab.repo.path), ["/repo/2", "/repo/3", "/repo/1"]);
  assert.deepEqual(state.tabs.map(isPending), [true, true, false]);
  assert.equal(state.tabs[2], current);
  assert.equal(state.active, current.id);
  assert.deepEqual(opens, ["/repo/2", "/repo/1"]);
  await tabs.activate(state.tabs[0].id);
  assert.equal(state.active, 3);
  assert.equal(state.tabs[0].id, 3);
});

test("a window started without tabs restores the saved order around its current repository", async () => {
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path.at(-1))),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  tabs.setMode(false, [], {
    paths: ["/old-alias", "/repo/2"], active: "/repo/2", canonicalPaths: { "/old-alias": "/repo/1" },
  });
  await tabs.open("/repo/1", from);
  tabs.setMode(true);
  assert.deepEqual(state.tabs.map(tab => tab.repo.path), ["/repo/1", "/repo/2"]);
  assert.equal(state.active, 1);

  tabs.setMode(false);
  await tabs.open("/repo/3", from);
  tabs.setMode(true);
  assert.deepEqual(state.tabs.map(tab => tab.repo.path), ["/repo/1", "/repo/2", "/repo/3"]);
  assert.equal(state.active, 3);
});

test("enabling tabs in an empty window reopens only the saved selection", async () => {
  const opens: string[] = [];
  const { tabs, state, from } = windowTabs({
    open: async (path) => {
      opens.push(path);
      return { kind: "opened", session: opens.length, repo: summary(Number(path.at(-1))) };
    },
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2"], active: "/repo/1" }, path => tabs.open(path, from));
  await tabs.setMode(false);
  await tabs.close(1);
  assert.equal(state.active, null);
  await tabs.setMode(true);
  assert.deepEqual(opens, ["/repo/1", "/repo/1"]);
  assert.deepEqual(state.tabs.map(isPending), [false, true]);
  assert.equal(state.active, 2);
  assert.equal(state.highlighted, 2);
});

test("removing worktrees with tabs disabled prunes both layouts and opens a surviving tab", async () => {
  const layout = {
    paths: ["/repo/1", "/alias/2", "/alias/3", "/repo/4"], active: "/alias/2",
    canonicalPaths: { "/alias/2": "/repo/2", "/alias/3": "/repo/3" },
  };
  let saved = JSON.stringify(layout);
  const storage = {
    getItem: () => saved,
    setItem: (_key: string, value: string) => { saved = value; },
  };
  const opens: string[] = [];
  const { tabs, state } = windowTabs({
    open: async (path) => { opens.push(path); return opened(Number(path.at(-1))); },
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  await tabs.setMode(false, [], layout);
  for (const path of ["/repo/2", "/alias/3"]) {
    removeSavedWorktree(path, storage);
    await tabs.removeRestored(path);
  }
  assert.deepEqual(readTabLayout(storage), { paths: ["/repo/1", "/repo/4"], active: null });
  await tabs.setMode(true);
  assert.deepEqual(state.tabs.map(tab => tab.repo.path), ["/repo/1", "/repo/4"]);
  assert.deepEqual(opens, ["/repo/4"]);
  assert.equal(state.active, 4);
});

test("closing the other tabs checks all guards before selecting the target and closing anything", async () => {
  const events: string[] = [];
  let blocked = 3;
  let agreed = false;
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => assert.fail("closed outside the batch"),
    closeBatch: async (ids, active) => { events.push(`close:${ids.join(",")};keep:${active}`); },
  }, async (id) => {
    events.push(`guard:${id}`);
    return id !== blocked;
  }, { beforeCloseBatch: async ids => { events.push("ask:" + ids); return agreed; } });
  for (const id of ["1", "2", "3"]) await tabs.open(id, from);
  events.length = 0;
  await tabs.closeOthers(2);
  assert.deepEqual(events, ["guard:1", "guard:3"]);
  assert.deepEqual(state.tabs.map(tab => tab.id), [1, 2, 3]);
  assert.equal(state.active, 3);

  blocked = 0;
  events.length = 0;
  await tabs.closeOthers(2);
  assert.deepEqual(events, ["guard:1", "guard:3", "ask:1,3"]);
  assert.deepEqual(state.tabs.map(tab => tab.id), [1, 2, 3]);
  assert.equal(state.active, 3);
  agreed = true;
  events.length = 0;
  await tabs.closeOthers(2);
  assert.deepEqual(events, ["guard:1", "guard:3", "ask:1,3", "close:1,3;keep:2"]);
  assert.deepEqual(state.tabs.map(tab => tab.id), [2]);
  assert.equal(state.active, 2);
});

test("the tab context menu targets the tab that opened it", () => {
  const calls: unknown[] = [];
  const target = { id: -1, repo: { ...summary(2), canonicalPath: "/canonical/worktree" }, pending: true } as const;
  const actions = {
    copyPath: (path: string) => calls.push(["copy", path]),
    openInFileManager: (tab: ShownTab) => calls.push(["openInFileManager", tab.repo.path]),
    openInEditor: (id: number) => calls.push(["editor", id]),
    openInTerminal: (id: number) => calls.push(["terminal", id]),
    close: (id: number) => calls.push(["close", id]),
    closeOthers: (id: number) => calls.push(["keep", id]),
    saveTag: (path: string, id: string | null) => calls.push(["tag", path, id]),
  };
  const menu = repoTabActions(target, 3, actions, "MacIntel");
  menu.copy.run();
  menu.openInFileManager.run();
  menu.tag("gray");
  menu.tag("gray");
  menu.tag(null);
  menu.close.run();
  menu.others.run();
  assert.deepEqual(calls, [
    ["copy", "/repo/2"], ["openInFileManager", "/repo/2"], ["tag", "/canonical/worktree", "gray"],
    ["tag", "/canonical/worktree", "gray"], ["tag", "/canonical/worktree", null], ["close", -1], ["keep", -1],
  ]);
  assert.equal(menu.editor, null);
  assert.equal(menu.terminal, null);
  const loaded = repoTabActions({ id: 2, repo: target.repo, history }, 3, actions, "MacIntel");
  loaded.editor?.run();
  loaded.terminal?.run();
  assert.deepEqual(calls.slice(-2), [["editor", 2], ["terminal", 2]]);
  assert.equal(menu.openInFileManager.label, "Open in Finder");
  assert.equal(repoTabActions(target, 3, actions, "Win32").openInFileManager.label, "Open in Explorer");
  assert.equal(repoTabActions(target, 3, actions, "Linux x86_64").openInFileManager.label, "Open in File Manager");
  assert.equal(menu.others.off, false);
  assert.equal(repoTabActions(target, 1, actions).others.off, true);
});

test("opening deduplicates canonical paths, preserves the original on failure and cancellation, and raises other windows", async () => {
  const actions: string[] = [];
  const { tabs, state, from, errors } = windowTabs({
    async open(path) {
      if (path === "alias") return { kind: "existing", session: 1, repo: summary(1) };
      if (path === "elsewhere") return { kind: "otherWindow", window: "repo-2" };
      if (path === "untrusted") return { kind: "untrusted", repo: summary(3) };
      return opened(Number(path));
    },
    async history(id) { if (id === 3) throw new Error("folder disappeared"); return history; },
    async activate(id) { actions.push(`activate:${id}`); },
    async close(id) { actions.push(`close:${id}`); },
  });
  await tabs.open("1", from);
  await tabs.open("2", from);
  await tabs.open("untrusted", from);
  await tabs.open("elsewhere", from);
  await tabs.open("3", from);
  assert.equal(state.active, 2);
  assert.match(String(errors[0]), /folder disappeared/);
  await tabs.open("alias", from);
  assert.equal(state.active, 1);
  assert.deepEqual(state.tabs.map(tab => tab.id), [1, 2]);
  assert.deepEqual(actions, ["activate:1", "activate:2", "close:3", "activate:1"]);
});

test("replacing a repository while a dialog is open reports it and releases the new session", async () => {
  const closed: number[] = [];
  let dialog = false;
  const { tabs, state, from, errors } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async (id) => {
      if (id === 2) dialog = true;
      return history;
    },
    activate: async (id) => { if (id === 2) assert.fail("dialog open activated"); },
    close: async (id) => { closed.push(id); },
    closeBatch: async () => { throw new Error("replaced despite the dialog"); },
  }, async () => true, {
    canSwitch: () => !dialog,
    switchProblem: () => dialog ? DIALOG_IN_THE_WAY : null,
  });
  tabs.setMode(false);
  await tabs.open("1", from);
  await tabs.open("2", from);
  assert.equal(state.active, 1);
  assert.deepEqual(state.tabs.map(tab => tab.id), [1]);
  assert.deepEqual(closed, [2]);
  assert.match(String(errors[0]), new RegExp(DIALOG_IN_THE_WAY));
});

test("an open that becomes blocked during its first History read releases its provisional session", async () => {
  const closed: number[] = [];
  const { tabs, state, from } = windowTabs({
    open: async () => opened(1),
    history: async () => { state.free = false; return history; },
    activate: async () => assert.fail("blocked open activated"),
    close: async (id) => { closed.push(id); },
  });
  await tabs.open("1", from);
  assert.equal(state.active, null);
  assert.deepEqual(state.tabs, []);
  assert.deepEqual(closed, [1]);
});

test("a late session is closed when its source closes during the first History read", async () => {
  const reading = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<History>();
  const activations: number[] = [];
  const closed: number[] = [];
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async (id) => {
      if (id === 2) { reading.resolve(); return ready.promise; }
      return history;
    },
    activate: async (id) => { activations.push(id); },
    close: async (id) => { closed.push(id); },
  });
  await tabs.open("1", from);
  const pending = tabs.open("2", { ...from, live: () => state.tabs.some(tab => tab.id === 1) });
  await reading.promise;
  await tabs.close(1);
  ready.resolve(history);
  await pending;
  assert.deepEqual(activations, [1]);
  assert.deepEqual(closed, [1, 2]);
  assert.deepEqual(state.tabs, []);
});

test("A → B → A leaves History, diff, fetch, Stop, and notices with their original session", async (t) => {
  const a = apiForSession(1);
  const b = apiForSession(2);
  const delayed = Promise.withResolvers<History>();
  const calls: [string, unknown][] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: { __TAURI_INTERNALS__: {
    transformCallback: () => 0,
    invoke(command: string, args: Record<string, unknown>) {
      calls.push([command, args.repoSession]);
      return command === "history" ? delayed.promise : Promise.resolve();
    },
  } } });
  t.after(() => { Reflect.deleteProperty(globalThis, "window"); });

  const { tabs, state, from, notices } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async () => history,
    activate: (id) => apiForSession(id).activateRepoTab(),
    close: (id) => apiForSession(id).closeRepo(),
  });
  await tabs.open("1", from);
  const pending = a.history(2000).then(() => a.commitDiff("sha", null, false));
  await tabs.open("2", from);
  await b.fetchInBackground(null, 1, false);
  const notice = { session: 1, event: "repo-touched", payload: null } as const;
  tabs.receive(notice);
  const relink = { session: 1, event: "favorites-relink-required", payload: null } as const;
  tabs.receive(relink);
  assert.equal(state.active, 2);
  assert.deepEqual(notices, [notice, relink]);
  await tabs.receive({ session: 1, event: "repo-activate-request", payload: null });
  await b.stopFetch(1);
  delayed.resolve({ ...history, rows: [], focus: null });
  await pending;
  await api.openRepo("/legacy");
  assert.equal(state.active, 1);
  assert.deepEqual(notices, [notice, relink]);
  assert.deepEqual(calls, [
    ["activate_repo_tab", 1], ["history", 1], ["activate_repo_tab", 2],
    ["fetch_in_background", 2], ["activate_repo_tab", 1], ["stop_fetch", 2],
    ["commit_diff", 1], ["open_repo", undefined],
  ]);
});

function draftStore(storage = new Map<string, string>()) {
  const source = fs.readFileSync(new URL("../src/lib/commitDrafts.svelte.ts", import.meta.url), "utf8")
    .replace(/^export /gm, "").replace(/^import .* from ["']\.\/messageHistory["'];?$/m, "");
  const js = ts.transpile(source, { target: ts.ScriptTarget.ES2022 });
  const compiled = compileModule(js, { filename: "commitDrafts.svelte.js", generate: "client" }).js.code
    .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
  let full = false;
  const api = Function("$", "localStorage", "splitMessage", `${compiled}; return { draftFor, saveDraft, keepCommitMessage, initializeTemplate, unchangedTemplate, rememberCommitForm, commitFormOpen, releaseDraft, moveMessage };`)(runtime, {
    getItem: (key: string) => storage.get(key),
    removeItem: (key: string) => storage.delete(key),
    setItem: (key: string, value: string) => {
      if (full) throw new Error("Full");
      storage.set(key, value);
    },
  }, splitMessage) as typeof Drafts;
  return { ...api, storage, fill: (value: boolean) => { full = value; } };
}

test("the commit form remembers expansion separately from drafts and worktrees", () => {
  const store = draftStore();
  assert.equal(store.commitFormOpen("/repo"), false);
  store.rememberCommitForm("/repo", true);
  store.saveDraft("/repo", store.draftFor("/repo"));
  const restored = draftStore(store.storage);
  assert.equal(restored.commitFormOpen("/repo"), true);
  assert.equal(restored.commitFormOpen("/other"), false);
  restored.rememberCommitForm("/repo", false);
  assert.equal(store.commitFormOpen("/repo"), false);
  store.fill(true);
  assert.doesNotThrow(() => store.rememberCommitForm("/other", true));
});

test("moving an open form needs no message and closing drops only a persisted draft", () => {
  const store = draftStore();
  store.rememberCommitForm("/old", true);
  assert.equal(store.moveMessage("/old", "/new"), false);
  assert.equal(store.commitFormOpen("/old"), false);
  assert.equal(store.commitFormOpen("/new"), true);
  const draft = store.draftFor("/new");
  draft.summary = "Keep this";
  store.fill(true);
  store.releaseDraft("/new");
  assert.equal(store.draftFor("/new"), draft);
  store.fill(false);
  store.releaseDraft("/new");
  assert.notEqual(store.draftFor("/new"), draft);
  assert.equal(store.draftFor("/new").summary, "Keep this");
});

test("a move into an existing draft releases the old draft only after saving it", () => {
  const store = draftStore();
  const old = store.draftFor("/old");
  old.summary = "Original";
  store.draftFor("/new").summary = "Destination";
  store.fill(true);
  assert.equal(store.moveMessage("/old", "/new"), false);
  assert.equal(store.draftFor("/old"), old);
  store.fill(false);
  assert.equal(store.moveMessage("/old", "/new"), false);
  assert.notEqual(store.draftFor("/old"), old);
  assert.equal(store.draftFor("/old").summary, "Original");
  assert.equal(store.draftFor("/new").summary, "Destination");
});

test("different worktrees keep separate commit drafts even after their panels return", () => {
  const { draftFor, saveDraft, keepCommitMessage, storage, fill } = draftStore();
  const a = draftFor("/common/main");
  a.summary = "Changes on main";
  const b = draftFor("/common/worktree");
  b.summary = "Changes on topic";
  saveDraft("/common/main", a);
  saveDraft("/common/worktree", b);
  assert.equal(draftFor("/common/main").summary, "Changes on main");
  assert.equal(draftFor("/common/worktree").summary, "Changes on topic");
  assert.deepEqual([...storage.values()].map(value => JSON.parse(value).summary), ["Changes on main", "Changes on topic"]);
  fill(true);
  assert.match(keepCommitMessage("/common/main")!, /could not save a commit message draft/);
  assert.equal(keepCommitMessage("/common/unvisited"), null);
  fill(false);
  assert.equal(keepCommitMessage("/common/main"), null);
});

test("a template is offered once, and its unchanged text stays guarded after restoration", async () => {
  const { draftFor, initializeTemplate, saveDraft, storage } = draftStore();
  const draft = draftFor("/repo");
  await initializeTemplate(draft, async () => "Describe the change\n\nExplain why.\n", () => true);
  assert.equal(draft.summary, "Describe the change");
  assert.equal(draft.description, "Explain why.");
  saveDraft("/repo", draft);

  const restoredStore = draftStore(storage);
  const restored = restoredStore.draftFor("/repo");
  assert.equal(restoredStore.unchangedTemplate(restored, "Describe the change\n\n\nExplain why.   "), true);
  assert.equal(restoredStore.unchangedTemplate(restored, "Implemented the change\n\nExplain why."), false);

  restored.summary = "";
  restored.description = "";
  restoredStore.saveDraft("/repo", restored);
  const reopened = draftStore(storage);
  const cleared = reopened.draftFor("/repo");
  let rereads = 0;
  await reopened.initializeTemplate(cleared, async () => { rereads++; return "Another template\n"; }, () => true);
  assert.equal(rereads, 0);
  assert.equal(cleared.summary, "");
  assert.equal(cleared.description, "");
});

test("a missing template leaves no stored draft and can be added before the next start", async () => {
  const repo = "/repo";
  const key = "oxbow.commitDraft:" + repo;
  const store = draftStore();
  const draft = store.draftFor(repo);
  await store.initializeTemplate(draft, async () => null, () => true);
  store.saveDraft(repo, draft);
  assert.equal(store.storage.has(key), false);
  store.fill(true);
  assert.equal(store.keepCommitMessage(repo), null, "closing a tab need not write an empty draft");
  store.fill(false);
  assert.equal(store.keepCommitMessage(repo), null);
  assert.equal(store.storage.has(key), false);

  for (const storage of [store.storage, new Map([[key, JSON.stringify(draft)]])]) {
    const reopened = draftStore(storage);
    const restored = reopened.draftFor(repo);
    await reopened.initializeTemplate(restored, async () => "New template\n", () => true);
    assert.equal(restored.summary, "New template");
  }
});

test("a template with no summary still fills the description", async () => {
  const { draftFor, initializeTemplate, unchangedTemplate, saveDraft, storage } = draftStore();
  const draft = draftFor("/repo");
  const body = "Explain why.\n\nList the checks.";
  await initializeTemplate(draft, async () => `\n\n${body}\n`, () => true);
  assert.equal(draft.summary, "");
  assert.equal(draft.description, body);
  assert(unchangedTemplate(draft, body));
  saveDraft("/repo", draft);
  assert(unchangedTemplate(draftStore(storage).draftFor("/repo"), body));
});

test("a late template leaves manual input, Amend, Changelist and other worktrees alone", async () => {
  const { draftFor, initializeTemplate } = draftStore();
  const active = draftFor("/common/active");
  const read = Promise.withResolvers<string>();
  const manual = draftFor("/manual");
  const cleared = draftFor("/cleared");
  const amend = draftFor("/amend");
  const list = draftFor("/list");
  const old = draftFor("/common/old");
  let open = true;
  const pending = [manual, cleared, amend, list, old].map((draft) => initializeTemplate(draft, () => read.promise, () => open || draft !== old));
  manual.summary = "My text";
  cleared.templateChecked = true;
  amend.amend = true;
  list.changelist = "fixes";
  open = false;
  read.resolve("Stale template\n");
  await Promise.all(pending);
  assert.equal(manual.summary, "My text");
  assert.equal(cleared.summary, "");
  assert.equal(amend.summary, "");
  assert.equal(list.summary, "");
  assert.equal(old.summary, "");
  await initializeTemplate(active, async () => "Current template\n", () => true);
  assert.equal(active.summary, "Current template");
});

test("a saved draft predating templates keeps its own text", async () => {
  const storage = new Map([["oxbow.commitDraft:/repo", JSON.stringify({ summary: "Saved before restart", description: "The original draft." })]]);
  const { draftFor, initializeTemplate } = draftStore(storage);
  const draft = draftFor("/repo");
  await initializeTemplate(draft, async () => "New template\n", () => true);
  assert.equal(draft.summary, "Saved before restart");
  assert.equal(draft.description, "The original draft.");
});

test("legacy replacement preserves the previous screen on refusal and enabling tabs keeps its session", async () => {
  let refused = false;
  const { tabs, state, from, errors } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => {},
    closeBatch: async (ids, active, previous) => {
      assert.deepEqual(ids, [previous]);
      if (refused) throw new Error("Git command in progress");
      assert.equal(active, 2);
    },
  });
  tabs.setMode(false);
  await tabs.open("1", from);
  const first = state.tabs[0];
  refused = true;
  await tabs.open("2", from);
  assert.deepEqual(state.tabs, [first]);
  assert.match(String(errors[0]), /Git command in progress/);

  refused = false;
  await tabs.open("2", from);
  const second = state.tabs[0];
  assert.equal(state.active, 2);
  tabs.setMode(true);
  await tabs.open("3", from);
  assert.equal(state.tabs[0], second);
  assert.deepEqual(state.tabs.map(tab => tab.id), [2, 3]);
  tabs.setMode(false, [2]);
  assert.equal(state.active, 3);
  assert.deepEqual(state.tabs.map(tab => tab.id), [3]);
});

test("a close batch rejected by the backend leaves every tab and the active selection in place", async () => {
  const agreed: number[][] = [];
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path)),
    history: async () => history,
    activate: async () => {},
    close: async () => assert.fail("closed outside the batch"),
    closeBatch: async () => { throw new Error("Waiting for a Git operation"); },
  }, undefined, { beforeCloseBatch: async ids => { agreed.push([...ids]); return true; } });
  for (const id of ["1", "2", "3"]) await tabs.open(id, from);
  await assert.rejects(tabs.closeOthers(2), /Waiting for a Git operation/);
  assert.deepEqual(agreed, [[1, 3]]);
  assert.deepEqual(state.tabs.map(tab => tab.id), [1, 2, 3]);
  assert.equal(state.active, 3);
});

test("shortcuts step from Home and then from the armed tab while History is delayed", async () => {
  const reading = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<History>();
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path.at(-1))),
    async history(id) {
      if (id !== 1) return history;
      reading.resolve();
      return ready.promise;
    },
    activate: async () => {},
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2", "/repo/3"], active: "/repo/3" }, path => tabs.open(path, from));
  const first = state.tabs[0].id;
  const second = state.tabs[1].id;
  tabs.selectHome();
  const opening = tabs.step(1, true);
  await reading.promise;
  assert.equal(state.highlighted, first);
  const forward = tabs.step(1, true);
  assert.equal(state.highlighted, second);
  const backward = tabs.step(-1, true);
  assert.equal(state.highlighted, first);
  ready.resolve(history);
  await Promise.all([opening, forward, backward]);
  assert.equal(state.active, 1);
});

test("reselecting a restored tab during activation IPC renews its claim without reopening it", async () => {
  const activating = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const opens: string[] = [];
  const { tabs, state, from } = windowTabs({
    async open(path) { opens.push(path); return opened(Number(path.at(-1))); },
    history: async () => history,
    async activate(id) {
      if (id !== 2) return;
      activating.resolve();
      await ready.promise;
    },
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2", "/repo/3"], active: "/repo/1" }, path => tabs.open(path, from));
  const target = state.tabs[1].id;
  const opening = tabs.activate(target);
  await activating.promise;
  const other = tabs.activate(state.tabs[2].id);
  const last = tabs.activate(target);
  ready.resolve();
  await Promise.all([opening, other, last]);
  assert.equal(state.active, 2);
  assert.deepEqual(opens, ["/repo/1", "/repo/2", "/repo/3"]);
});

test("a pending tab finishes its History after the repository that was on screen closes", async () => {
  const reading = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<History>();
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path.at(-1))),
    async history(id) {
      if (id !== 2) return history;
      reading.resolve();
      return ready.promise;
    },
    activate: async () => {},
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2"], active: "/repo/1" }, path => tabs.open(path, from));
  const opening = tabs.activate(state.tabs[1].id);
  await reading.promise;
  await tabs.close(1);
  assert.equal(state.active, null);
  ready.resolve(history);
  await opening;
  assert.deepEqual(state.tabs.map(tab => tab.id), [2]);
  assert.equal(state.active, 2);
});

test("closing with an unavailable neighbor preserves focus on refusal and uses an open fallback on success", async () => {
  const opens: string[] = [];
  let refused = true;
  const { tabs, state, from, errors } = windowTabs({
    async open(path) {
      opens.push(path);
      if (path === "/repo/2") throw new Error("Folder is unavailable");
      return opened(Number(path.at(-1)));
    },
    history: async () => history,
    activate: async () => {},
    close: async () => {},
    async closeBatch(ids, active, previous) {
      assert.deepEqual(ids, [1]);
      assert.equal(previous, 1);
      assert.equal(active, 3);
      if (refused) throw new Error("Git command in progress");
    },
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2", "/repo/3"], active: "/repo/1" }, path => tabs.open(path, from));
  await tabs.activate(state.tabs[2].id);
  await tabs.activate(1);
  const before = state.tabs;
  await assert.rejects(tabs.close(1), /Git command in progress/);
  assert.equal(state.tabs, before);
  assert.equal(state.active, 1);
  assert.equal(state.highlighted, 1);
  assert.deepEqual(opens, ["/repo/1", "/repo/3"]);

  refused = false;
  await tabs.close(1);
  assert.equal(state.active, 3);
  assert.equal(state.highlighted, 3);
  assert.equal(isPending(state.tabs[0]), true);
  assert.deepEqual(opens, ["/repo/1", "/repo/3", "/repo/2"]);
  assert.match(String(errors[0]), /Folder is unavailable/);
});

test("a delayed trust reply for a superseded tab does not ask on the newly selected screen", async () => {
  const opening = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<RepoTabOpen>();
  const { tabs, state, from } = windowTabs({
    async open(path) {
      if (path !== "/repo/2") return opened(1);
      opening.resolve();
      return reply.promise;
    },
    history: async () => history,
    activate: async () => {},
    close: async () => {},
  });
  let asks = 0;
  from.trust = async () => { asks++; return null; };
  await tabs.restore({ paths: ["/repo/1", "/repo/2"], active: "/repo/1" }, path => tabs.open(path, from));
  const pending = state.tabs[1].id;
  const first = tabs.activate(pending);
  await opening.promise;
  await tabs.activate(1);
  reply.resolve({ kind: "untrusted", repo: summary(2) });
  await first;
  assert.equal(asks, 0);
  assert.equal(state.active, 1);
  await tabs.activate(pending);
  assert.equal(asks, 1);
  assert.equal(state.active, 1);
});

test("Close Other Tabs for a restored target yields to a newer selection", async () => {
  const reading = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<History>();
  const { tabs, state, from } = windowTabs({
    open: async (path) => opened(Number(path.at(-1))),
    async history(id) {
      if (id !== 2) return history;
      reading.resolve();
      return ready.promise;
    },
    activate: async () => {},
    close: async () => assert.fail("a newer choice superseded Close Other Tabs"),
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2"], active: "/repo/1" }, path => tabs.open(path, from));
  const closing = tabs.closeOthers(state.tabs[1].id);
  await reading.promise;
  await tabs.activate(1);
  ready.resolve(history);
  await closing;
  assert.equal(state.active, 1);
  assert.deepEqual(state.tabs.map(tab => tab.id), [1, 2]);
});

test("selecting a restored tab claims an ordinary open already reading that folder", async () => {
  const reading = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<History>();
  const openedPaths: string[] = [];
  const { tabs, state, from } = windowTabs({
    async open(path) { openedPaths.push(path); return opened(Number(path.at(-1))); },
    async history(id) {
      if (id !== 2) return history;
      reading.resolve();
      return ready.promise;
    },
    activate: async () => {},
    close: async () => {},
  });
  await tabs.restore({ paths: ["/repo/1", "/repo/2"], active: "/repo/1" }, path => tabs.open(path, from));
  const recent = tabs.open("/repo/2", from);
  await reading.promise;
  const pending = tabs.activate(state.tabs[1].id);
  ready.resolve(history);
  await Promise.all([recent, pending]);
  assert.equal(state.active, 2);
  assert.deepEqual(openedPaths, ["/repo/1", "/repo/2"]);
});
