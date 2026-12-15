import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import ts from "typescript";
import type { Request } from "../src/lib/confirm.svelte.ts";
import { shortId, splitPath } from "../src/lib/format.ts";
import type { MenuEntry } from "../src/lib/Menu.svelte";
import { selectablePaths, selectedLabel } from "../src/lib/stashView.ts";
import type { FileChange } from "../src/lib/types.ts";

// Exercise the real menu and confirmation builders without loading Svelte or Tauri.
const source = ["stash", "stashActions"].map(name =>
  readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, ""),
).join("\n");
const globals = {
  shortId, splitPath, selectablePaths, selectedLabel, icons: {}, revealLabel: "Reveal",
  workingFileMenuItem: () => ({ kind: "item" }), copyMenu: () => ({ kind: "sub", entries: [] }),
};
const js = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const { stashActions, stashFileActions } = Function(...Object.keys(globals),
  `${js}; return { stashActions, stashFileActions };`)(...Object.values(globals)) as typeof import("../src/lib/stashActions.ts");

const tracked: FileChange = { path: "a.txt", status: "modified", oldPath: null, additions: 1, deletions: 1, binary: false };
const added: FileChange = { ...tracked, path: "new.txt", status: "added", deletions: 0 };
function menus(busy: boolean, paths: string[]) {
  const requests: Request[] = [];
  const actions = {
    scope: { nav: { repo: "/repo" } },
    ctx: { history: { operation: busy ? { kind: "merge" } : null } },
    row: {
      stash: { index: 1, id: "saved", title: "Work", base: "base", branch: null },
      files: { tracked: [tracked], untracked: [added] }, checked: new Set(paths),
    },
    run: (request: Request) => requests.push(request),
  } as unknown as Parameters<typeof stashActions>[0];
  return { card: stashActions(actions), file: stashFileActions(actions, tracked), requests };
}

function item(entries: MenuEntry[], label: string) {
  const entry = entries.find(e => e.kind === "item" && e.label === label);
  assert.ok(entry?.kind === "item", label);
  return entry;
}

test("stash card and file menus block edits during a Git operation but still allow comparison", () => {
  for (const busy of [false, true]) {
    const { card, file } = menus(busy, ["a.txt"]);
    for (const label of ["Apply 1 Selected File…", "Rename Stash…", "Remove 1 Selected File from Stash…"]) {
      assert.equal(item(card, label).off, busy);
    }
    for (const label of ["Apply This File…", "Take Stashed Version…", "Remove from Stash…"]) {
      assert.equal(item(file, label).off, busy);
    }
    for (const entries of [card, file]) assert.ok(!item(entries, "Compare with Working Copy").off);
  }
});

test("removing all tracked and untracked files requires an explicit Drop confirmation", () => {
  const { card, file, requests } = menus(false, ["a.txt", "new.txt"]);
  item(card, "Remove 2 Selected Files from Stash…").run();
  assert.equal(requests[0].always, true);
  assert.equal(requests[0].button, "Drop");
  assert.deepEqual(requests[0].action, { kind: "stashDrop", index: 1, id: "saved" });
  assert.deepEqual(requests[0].list?.map(row => row.name), ["a.txt", "new.txt"]);
  item(file, "Remove from Stash…").run();
  assert.deepEqual(requests[1].action, { kind: "stashRemoveFiles", index: 1, id: "saved", paths: ["a.txt"] });
});
