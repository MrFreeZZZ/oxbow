import { menuBar, menuKey, toolbarMenus, type MenuCommand } from "../src/lib/appMenu.ts";
import { bindingsOf, commandOf, defaultsOf, type ShortcutId } from "../src/lib/shortcuts.ts";
import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";

const title = (id: ShortcutId) => commandOf(id).title;

// A menu takes keys held with ⌘ or ⌃, and function keys; a chord or a letter with ⌥ never.
assert.equal(menuKey(["Mod+Shift+P", "F1"]), "CmdOrCtrl+Shift+P");
assert.equal(menuKey(["Ctrl+-", "Mod+["]), "Ctrl+-");
assert.equal(menuKey(["Alt+F5"]), "Alt+F5");
assert.equal(menuKey(["Alt+Z"]), null);
assert.equal(menuKey(["Mod+K F"]), null);
assert.equal(menuKey(["Mod+K Mod+M", "Ctrl+Mod+E"]), "Ctrl+CmdOrCtrl+E");
assert.equal(menuKey([]), null);

function entries(items: MenuCommand[]): MenuCommand[] {
  return items.flatMap((item) => [item, ...entries(item.items ?? [])]);
}

// What the window can't run is greyed out; a title the window gives wins, but Back's long one.
{
  const bar = menuBar(new Map([["sidebar", "Hide Sidebar"], ["back", "Go Back to Changes"], ["fetch", "Fetch"]]), title, (id) => bindingsOf(id, {}, true));
  const item = (id: string) => bar.flatMap((m) => entries(m.items)).find((i) => i.id === id)!;
  assert.deepEqual(item("sidebar"), { id: "sidebar", title: "Hide Sidebar", enabled: true, accelerator: "CmdOrCtrl+B" });
  assert.equal(item("back").title, "Back");
  assert.equal(item("fetch").enabled, true);
  assert.equal(item("push").enabled, false);
  assert.equal(item("newRepo").title, "New Repository…");
  assert.equal(item("wrap").accelerator, null);
}
// Your own keys show in the menu.
{
  const bar = menuBar(new Map(), title, (id) => bindingsOf(id, { fetch: ["Mod+Shift+L"] }, true));
  assert.equal(bar.flatMap((m) => m.items).find((i) => i.id === "fetch")!.accelerator, "CmdOrCtrl+Shift+L");
}
{
  const available = new Map([["nextRepoTab", undefined]]);
  const bar = menuBar(available, title, (id) => bindingsOf(id, { nextRepoTab: ["Mod+F6"] }, true));
  const window = bar.find((m) => m.title === "Window")!;
  const go = bar.find((m) => m.title === "Go")!;
  assert.deepEqual(window.items.find((i) => i.id === "nextRepoTab"), {
    id: "nextRepoTab", title: "Next Repository Tab", enabled: true, accelerator: "CmdOrCtrl+F6",
  });
  assert.equal(window.items.find((i) => i.id === "previousRepoTab")?.enabled, false);
  assert.equal(go.items.some((i) => i.id === "nextRepoTab"), false);
  assert.equal(go.items.find((i) => i.id === "nextTab")?.accelerator, "Alt+CmdOrCtrl+Right");
}
// Publishing takes the Push slot, and keeps its own action and accelerator.
{
  const repository = (available: Map<string, string | undefined>) =>
    menuBar(available, title, (id) => bindingsOf(id, { publish: ["Mod+F8"] }, true)).find((menu) => menu.title === "Repository")!;
  const noUpstream = repository(new Map([["publish", undefined], ["resolve", undefined], ["pullRebase", undefined]]));
  const item = (id: string) => noUpstream.items.find((entry) => entry.id === id);
  assert.equal(item("push")?.hidden, true);
  assert.deepEqual(item("publish"), { id: "publish", title: "Publish Branch…", enabled: true, accelerator: "CmdOrCtrl+F8" });
  assert.equal(item("resolve")?.hidden, undefined);
  assert.equal(item("submenu:Pull Options")?.items?.find((entry) => entry.id === "pullRebase")?.enabled, true);
  assert.equal(item("submenu:Pull Options")?.items?.find((entry) => entry.id === "pullMerge")?.enabled, false);
  const upstream = repository(new Map([["push", undefined]]));
  assert.equal(upstream.items.find((entry) => entry.id === "publish")?.hidden, true);
  assert.equal(upstream.items.find((entry) => entry.id === "push")?.hidden, undefined);
  assert.equal(upstream.items.find((entry) => entry.id === "resolve")?.hidden, true);
}
{
  const bar = menuBar(new Map([["closeRepo", "Close Repository Tab"], ["find", "Find in Stashes"], ["nextTab", "Next File"]]), title, (id) => defaultsOf(id, true));
  const item = (id: string) => bar.flatMap((m) => entries(m.items)).find((i) => i.id === id)!;
  assert.equal(item("closeRepo").title, "Close Repository Tab");
  assert.equal(item("find").title, "Find in Stashes");
  assert.equal(item("nextTab").title, "Next File");
}
// The menu bar has these until the first window loads (app/src-tauri/src/menu.json): every
// command greyed out, with the Mac's own keys. `OXBOW_WRITE_MENU=1 npm test` writes it again.
{
  const file = new URL("../src-tauri/src/menu.json", import.meta.url);
  const atStart = menuBar(new Map(), title, (id) => defaultsOf(id, true));
  const text = JSON.stringify(atStart, null, 1) + "\n";
  if (process.env.OXBOW_WRITE_MENU) writeFileSync(file, text);
  assert.equal(readFileSync(file, "utf8"), text, "menu.json differs from appMenu.ts: run OXBOW_WRITE_MENU=1 npm test");
}

// The toolbar keeps the Mac tree, even when a leaf has a chord rather than an accelerator.
{
  const picked: ShortcutId[] = [];
  const bar = menuBar(new Map([["publish", undefined], ["splitCommit", undefined], ["closeRepo", "Close Repository Tab"]]),
    title, id => defaultsOf(id, false));
  const menus = toolbarMenus(bar, {
    fileManager: "Open in Explorer", recent: () => [{ kind: "note", label: "atlas" }],
    edit: [{ kind: "note", label: "Undo" }], window: [{ kind: "note", label: "Minimize" }],
    shortcut: id => defaultsOf(id, false)[0]?.replace("Mod", "Ctrl") ?? "",
    run: id => picked.push(id),
  });
  const children = (list: typeof menus, label: string) => {
    const group = list.find(entry => entry.kind === "sub" && entry.label === label);
    assert.ok(group?.kind === "sub" && group.menu);
    return group.menu();
  };
  const leaf = (list: typeof menus, label: string) => {
    const item = list.find(entry => entry.kind === "item" && entry.label === label);
    assert.ok(item?.kind === "item", label);
    return item;
  };
  assert.deepEqual(menus.map(e => e.kind === "sub" && e.label), bar.map(m => m.title));
  const file = children(menus, "File");
  assert.equal(leaf(file, "Close Repository Tab").keys, "Ctrl+K F");
  assert.deepEqual(children(file, "Open Recent"), [{ kind: "note", label: "atlas" }]);
  assert.deepEqual(children(menus, "Edit")[0], { kind: "note", label: "Undo" });
  assert.deepEqual(children(menus, "Window")[0], { kind: "note", label: "Minimize" });
  const repository = children(menus, "Repository");
  assert.equal(leaf(repository, "Open in Explorer").off, true);
  assert.equal(repository.some(e => e.kind === "item" && e.label === "Push"), false);
  leaf(repository, "Publish Branch…").run();
  const split = leaf(children(repository, "History Editing"), "Split Commit…");
  assert.equal(split.off, false);
  split.run();
  assert.deepEqual(picked, ["publish", "splitCommit"]);
}
