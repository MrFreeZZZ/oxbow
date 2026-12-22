import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import {
  keepWorkingFileStatuses, loadWorkingFileStatuses, openInFileManagerLabel, workingFileAction, type WorkingFileStatus,
} from "../src/lib/openFile.ts";

test("refs-only notifications keep working file statuses in the main and auxiliary windows", async () => {
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const source = fs.readFileSync(new URL("../src/lib/openFile.svelte.ts", import.meta.url), "utf8");
  const code = ts.transpile(app.slice(app.indexOf("export function notice("), app.indexOf("  export function changedOutside("))
    .replace("export ", "") + source.slice(source.indexOf("function createWorkingFileStatuses("), source.indexOf("/** Probe afresh")),
    { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None });
  for (const id of [1, null]) {
    const effects: (() => void)[] = [];
    let listener: (event: unknown) => void = () => {};
    let calls = 0;
    let historyUpdates = 0;
    const scope = {
      id, filesChanged: new Set(), isActive: () => true, nav: { repo: "repo" },
      api: { workingFileStatuses: async () => { calls++; return [{ kind: "text" }]; } },
    };
    const state = Object.assign((value: unknown) => value, { raw: (value: unknown) => value });
    const globals = {
      scope, loader: { outsideChanged: () => historyUpdates++ }, SvelteSet: Set, $state: state,
      $effect: (effect: () => void) => effects.push(effect), onMount: (mount: () => void) => mount(),
      window: { addEventListener: () => {} }, repoWorkOnFocus: (active: boolean) => active,
      untrack: (read: () => unknown) => read(),
      getCurrentWindow: () => ({ listen: async (_name: string, handler: typeof listener) => { listener = handler; } }),
      keepWorkingFileStatuses, loadWorkingFileStatuses,
    };
    const { notice, createWorkingFileStatuses } = Function(...Object.keys(globals),
      `${code}; return { notice, createWorkingFileStatuses };`)(...Object.values(globals));
    const files = createWorkingFileStatuses(scope);
    files.consumers.add(() => ["a.txt"]);
    const flush = async () => {
      for (const effect of effects) effect();
      await new Promise<void>((done) => setImmediate(done));
    };
    const dispatch = (refsOnly: boolean) => (id === null ? listener : notice)({
      event: "outside-change", payload: { git: true, files: !refsOnly, refsOnly },
    });
    await flush();
    dispatch(true);
    await flush();
    assert.equal(calls, 1);
    assert.equal(historyUpdates, id === null ? 0 : 1);
    dispatch(false);
    await flush();
    assert.equal(calls, 2);
  }
});

test("an unresolved working copy offers no app, and an absent copy gives its reason", () => {
  assert.deepEqual(workingFileAction(undefined, false), {
    label: "Open Working Copy", reason: "Checking the file on disk…",
  });
  const reason = "The working copy of photo.png is missing from disk.";
  assert.deepEqual(workingFileAction({ kind: "unavailable", reason }, true), {
    label: "Open Working Copy", reason,
  });
});

test("historical actions name the app for the working copy and identify the version opened", () => {
  assert.deepEqual(workingFileAction({ kind: "text" }, true), {
    label: "Open in Editor (Working Copy)", reason: undefined,
  });
  assert.deepEqual(workingFileAction({ kind: "binary" }, true), {
    label: "Open in Default App (Working Copy)", reason: undefined,
  });
});

test("the next page retries a failed batch without rechecking known paths", async () => {
  const unavailable = { kind: "unavailable", reason: "File missing" } as const;
  const known = new Map<string, WorkingFileStatus>([["ready", { kind: "text" }], ["absent", unavailable]]);
  const calls: string[][] = [];
  const read = async (paths: string[]): Promise<WorkingFileStatus[]> => {
    calls.push(paths);
    if (calls.length === 1) throw new Error("Temporary request failure");
    return paths.map(() => ({ kind: "binary" }));
  };
  await assert.rejects(loadWorkingFileStatuses(["ready", "absent", "retry"], known, read), /Temporary request failure/);
  assert.deepEqual(calls, [["retry"]]);
  assert.equal(known.has("retry"), false);
  const next = await loadWorkingFileStatuses(["ready", "absent", "retry", "new"], known, read);
  assert.deepEqual(calls, [["retry"], ["retry", "new"]]);
  assert.equal(next.get("absent"), unavailable);
  assert.deepEqual(next.get("retry"), { kind: "binary" });
  assert.deepEqual(next.get("new"), { kind: "binary" });
});

test("a change on disk rechecks every file but keeps the last statuses until the answer", async () => {
  const last = new Map<string, WorkingFileStatus>([["a.png", { kind: "binary" }], ["b.txt", { kind: "text" }]]);
  const files = new Set(["a.png", "b.txt"]);
  const kept = keepWorkingFileStatuses({ shown: last, checked: last }, files, "disk");
  assert.deepEqual(kept.shown, last);
  assert.equal(kept.checked.size, 0);
  const calls: string[][] = [];
  const next = await loadWorkingFileStatuses(files, kept.checked, async (paths) => {
    calls.push(paths);
    return paths.map(() => ({ kind: "text" }));
  });
  assert.deepEqual(calls, [["a.png", "b.txt"]]);
  assert.deepEqual(next.get("a.png"), { kind: "text" });
});

test("a smaller list keeps what it still shows, and another repository shows nothing", () => {
  const last = new Map<string, WorkingFileStatus>([["a.png", { kind: "binary" }], ["b.txt", { kind: "text" }]]);
  const files = new Set(["b.txt"]);
  const kept = keepWorkingFileStatuses({ shown: last, checked: last }, files, "none");
  assert.deepEqual([...kept.shown.keys()], ["b.txt"]);
  assert.deepEqual([...kept.checked.keys()], ["b.txt"]);
  const other = keepWorkingFileStatuses({ shown: last, checked: last }, files, "repo");
  assert.equal(other.shown.size, 0);
  assert.equal(other.checked.size, 0);
});

test("a page loaded during a recheck asks again for the files only shown from before", () => {
  const stale = new Map<string, WorkingFileStatus>([["a.png", { kind: "binary" }]]);
  const fresh = new Map<string, WorkingFileStatus>();
  const kept = keepWorkingFileStatuses({ shown: stale, checked: fresh }, new Set(["a.png", "c.txt"]), "none");
  assert.deepEqual(kept.shown, stale);
  assert.equal(kept.checked.size, 0);
});

test("the file manager menu item uses the operating system label", () => {
  assert.equal(openInFileManagerLabel("MacIntel"), "Open in Finder");
  assert.equal(openInFileManagerLabel("Win32"), "Open in Explorer");
  assert.equal(openInFileManagerLabel("Linux x86_64"), "Open in File Manager");
  assert.equal(openInFileManagerLabel(""), "Open in File Manager");
});
