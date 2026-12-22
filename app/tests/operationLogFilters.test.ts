import { ReadLane } from "../src/lib/reads.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { compile, compileModule } from "svelte/compiler";
import * as server from "svelte/internal/server";
import { render } from "svelte/server";
import * as ts from "./transpile.ts";
import { actionIconNames, lucideArrowUp } from "../src/lib/icons.ts";
import * as settings from "../src/lib/fileListSettings.ts";
import { showFileFilter } from "../src/lib/fileFilter.ts";
import * as history from "../src/lib/historyFiles.ts";
import * as filters from "../src/lib/operationLogFilters.ts";
import * as layout from "../src/lib/operationLogView.ts";
import type { OpEntry } from "../src/lib/types.ts";

const { dateBounds, filterSteps, reflogKey, stepBranches, stepDates } = filters;
const { stepTarget } = layout;

const sha = "a".repeat(40);

test("reflog actions belong to one move even after a selector is reused", () => {
  const move = { id: sha, source: "origin/topic", remote: true, selector: "origin/topic@{1}", time: 123 };
  const keys = [move, { ...move, remote: false }, { ...move, selector: "origin/topic@{2}" },
    { ...move, id: "a".repeat(39) + "b" }, { ...move, time: 124 }].map(reflogKey);
  assert.equal(new Set(keys).size, 5);
});

test("the filtered operation count separates both numbers and the unit", () => {
  const screen = fs.readFileSync(new URL("../src/lib/OperationLogScreen.svelte", import.meta.url), "utf8");
  const status = screen.match(/<footer>\s*(<span role="status">[\s\S]*?<\/span>)/)?.[1];
  assert.ok(status);
  const source = `<script>let { rows, filtered, oplog } = $props();</script>${status}`;
  const module = compile(source, { generate: "server" }).js.code
    .replace(/^import .*;\n/gm, "").replace("export default function", "return function");
  const Component = Function("$", module)(server);
  const props = { rows: { length: 1111 }, filtered: true, oplog: { entries: { length: 10000 } } };
  assert.match(render(Component, { props }).body.replace(/<!--.*?-->/g, ""), /1,111 of 10,000\s+operations/);
});

const midnight = new Date(2026, 11, 14).getTime() / 1000;
const query: filters.StepFilters = { text: "", kind: "", branch: "", risky: false, failed: false };
const all: OpEntry[] = ["reset", "commit", "drop", "rebase"].map((kind, i) => ({
  id: sha + ":" + i, time: midnight + 3 - i, expires: midnight + 2592000,
  title: ["Reset", "Discard changes later", "Drop", "Rebase onto main"][i],
  kind, failed: i === 1 || i === 2, detail: i === 3 ? "Review patch" : "",
  headBefore: { branch: "main", commit: sha },
  headAfter: { branch: i === 3 ? "topic" : null, commit: "b".repeat(40) },
  refs: i === 3 ? [
    { name: "refs/heads/old", before: sha, after: null },
    { name: "refs/tags/v1", before: null, after: "c".repeat(40) },
  ] : [],
  stash: null, rewrites: null, before: { worktree: sha, index: sha }, after: { worktree: sha, index: sha },
}));

test("View Options stays out of the tab order until settings can be edited", () => {
  const screen = fs.readFileSync(new URL("../src/lib/OperationLogScreen.svelte", import.meta.url), "utf8");
  const button = screen.match(/<button [^>]*aria-label="View Options"[\s\S]*?<\/button>/)?.[0];
  assert.ok(button);
  const source = `<script lang="ts">
    let { writable } = $props();
    let options = $state(false), optionsButton = $state(), dialog = $state();
  </script>${button}`;
  const module = compile(source, { generate: "server" }).js.code
    .replace(/^import .*;\n/gm, "").replace("export default function", "return function");
  const Component = Function("$", "LucideIcon", module)(server, LucideIcon);
  const disabled = /<button[^>]*\bdisabled(?:[=\s>])/;
  assert.match(render(Component, { props: { writable: false } }).body, disabled);
  assert.doesNotMatch(render(Component, { props: { writable: true } }).body, disabled);
});

test("filters never promote the first match to Undo", () => {
  const visible = filterSteps(all, { ...query, kind: "rebase", branch: "main", text: "  PATCH " });
  assert.deepEqual(visible, [all[3]]);
  assert.equal(stepTarget(all, visible[0].id)?.later, 3);
  assert.equal(stepTarget(all, visible[0].id)?.after, true);
  assert.deepEqual(filterSteps(all, { ...query, kind: "reset", text: "patch" }), []);
});

test("search includes both heads and moved refs but only local branches appear in the branch picker", () => {
  assert.deepEqual(stepBranches(all[3]), ["main", "topic", "old"]);
  for (const branch of ["main", "topic", "old"])
    assert.deepEqual(filterSteps([all[3]], { ...query, branch }), [all[3]]);
  for (const branch of ["Old", "v1", "top"])
    assert.deepEqual(filterSteps(all, { ...query, branch }), []);
  for (const text of ["rebase", "PATCH", "topic", "main", "AAAAAAA", "bbbbbbb", "tags/v1", "ccccccc"])
    assert.deepEqual(filterSteps([all[3]], { ...query, text }), [all[3]]);
});

test("the short HEAD name can itself begin with refs/heads/", () => {
  const stages = ["topic", "refs/heads/topic"].map((branch, i) => {
    const head = { branch, commit: sha };
    return { ...all[i], kind: "stage", title: "Stage file", headBefore: head, headAfter: head };
  });
  assert.deepEqual(filterSteps(stages, { ...query, branch: "topic" }), [stages[0]]);
  assert.deepEqual(filterSteps(stages, { ...query, branch: "refs/heads/topic" }), [stages[1]]);
  assert.deepEqual(filterSteps(stages, { ...query, text: "topic" }), stages);
  assert.deepEqual(filterSteps(stages, { ...query, text: "refs/heads/topic" }), [stages[1]]);
  const created = { ...all[0], refs: [{ name: "refs/heads/refs/heads/topic", before: null, after: sha }] };
  assert.deepEqual(stepBranches(created), ["main", "refs/heads/topic"]);
});

test("risk and failure are independent", () => {
  assert.deepEqual(filterSteps(all, { ...query, risky: true }), [all[0], all[2]]);
  assert.deepEqual(filterSteps(all, { ...query, failed: true }), [all[1], all[2]]);
  assert.deepEqual(filterSteps(all, { ...query, risky: true, failed: true }), [all[2]]);
  const discard = { ...all[0], kind: "discard" };
  assert.deepEqual(filterSteps([discard], { ...query, risky: true }), [discard]);
});

test("date boundaries use local midnight", () => {
  const today = new Date(2026, 11, 14, 17, 34);
  const tomorrow = new Date(2026, 11, 15).getTime() / 1000;
  const bounds = dateBounds(today, today);
  assert.deepEqual(bounds, { from: midnight, until: tomorrow });
  const samples = [midnight - 1, midnight, tomorrow - 1, tomorrow].map(time => ({ ...all[0], time }));
  assert.deepEqual(filterSteps(samples, { ...query, ...bounds }), samples.slice(1, 3));
  assert.deepEqual(stepDates("Today", today), bounds);
  assert.deepEqual(stepDates("Yesterday", today), { from: +new Date(2026, 11, 13) / 1000, until: midnight });
  assert.deepEqual(stepDates("Last 7 days", today), { from: +new Date(2026, 11, 8) / 1000, until: tomorrow });
  assert.deepEqual(stepDates("Any date", today), {});
  assert.deepEqual(stepDates({ first: "2026-12-14", last: "2026-12-14" }, today), bounds);
  assert.equal(stepDates({ first: "2026-12-15", last: "2026-12-14" }, today), null);
  assert.equal(stepDates({ first: "", last: "2026-12-14" }, today), null);
});

test("a local day can have 23 or 25 hours", () => {
  const tz = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    for (const [day, hours] of [[new Date(2026, 2, 8), 23], [new Date(2026, 10, 1), 25]] as const) {
      const { from, until } = dateBounds(day, day);
      assert.equal(until - from, hours * 3600);
    }
  } finally {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  }
});

const lib = (file: string) => fs.readFileSync(new URL("../src/lib/" + file, import.meta.url), "utf8");
const logSource = lib("oplog.svelte.ts").replace(/^import .*;$/gm, "").replace(/^export /gm, "");
const compiledLog = compileModule(ts.transpile(logSource, { target: ts.ScriptTarget.ES2022 }),
  { filename: "oplog.svelte.js", generate: "server" }).js.code.replace(/^import .*;$/gm, "");
const createLogModule = Function("$", "windowApi", "actionIconNames", "ReadLane", "fileListDefaults",
  compiledLog + "; return { OplogState, entryIcon, moveIcon };");
const { OplogState, entryIcon, moveIcon } = createLogModule(server, {}, actionIconNames, ReadLane, settings.fileListDefaults);

test("Deep Recovery starts and resets the filtered list with the same page size", () => {
  const defaults = { ...settings.fileListDefaults, deepPageSize: 17 };
  const { OplogState } = createLogModule(server, {}, actionIconNames, ReadLane, defaults);
  const { screen } = new OplogState();
  assert.equal(screen.deep.limit, 17);
  screen.deep.limit = 51;
  screen.filterDeep({ text: "abc" }, "files");
  assert.equal(screen.deep.limit, 17);
});

test("log icons distinguish staging, commits and reflog moves", () => {
  assert.equal(entryIcon({ kind: "stage" }), "square-check");
  assert.equal(entryIcon({ kind: "unstage" }), "square-minus");
  assert.equal(moveIcon({ kind: "amend" }), "git-commit-horizontal");
  assert.equal(moveIcon({ kind: "forcePush" }), "arrow-up-from-line");
  assert.equal(moveIcon({ kind: "other" }), "move-right");
  assert.equal(entryIcon({ kind: "undo" }), "undo-2");
});

const iconCode = compile(lib("LucideIcon.svelte"), { generate: "server" }).js.code
  .replace(/^import [^;]*;$/gm, "").replace("export default function", "return function");
const LucideIcon = Function("$", "lucideArrowUp", iconCode)(server, lucideArrowUp);

// Render the real source switch and controls, including accessible names and titles.
function renderLog(oplog: InstanceType<typeof OplogState>, popover = false) {
  const bindings: Record<string, unknown> = {
    ...settings, ...history, showFileFilter, listView: { tree: false }, SvelteSet: Set,
    fileListViewport: () => ({ view: { top: 0, height: 480 } }),
    ...filters, ...layout, useRepoScope: () => ({ oplog, confirm: {} }), defaults: {}, prefs: { get: () => ({}) },
    SnapshotComparisonState: class {}, onDestroy() {}, untrack: (read: () => unknown) => read(),
    LucideIcon, menuIcons: {}, bytes: String,
  };
  for (const name of ["FileFilter", "FileListMode", "FileList", "FileListRow", "HistoryFileRows", "OperationLogFilters", "OperationTable", "DeepRecoveryView", popover ? "OperationLog" : "OperationLogScreen"]) {
    const source = lib(name + ".svelte");
    const code = compile(source, { generate: "server" }).js.code
      .replace(/^import [^;]*;$/gm, "").replace("export default function", "return function");
    bindings[name] = Function("$", ...Object.keys(bindings), code)(server, ...Object.values(bindings));
  }
  return () => render(bindings[popover ? "OperationLog" : "OperationLogScreen"] as Parameters<typeof render>[0]).body;
}

test("deep recovery never offers reflog filters", () => {
  const log = new OplogState();
  log.recovery = { commits: [], stashes: [], files: [] };
  const screen = renderLog(log);
  for (const category of ["commits", "stashes", "files"]) {
    log.screen.tab = "deep";
    log.screen.deep.category = category;
    const html = screen();
    assert.match(html, /Scan Again/);
    assert.doesNotMatch(html, /All sources|All actions/i);
    assert.equal(html.includes("All sizes"), category === "files");
    assert.equal(html.includes('data-file-list="deep"'), category === "files");
    assert.equal((html.match(/aria-label="Filter files"/g) ?? []).length, Number(category === "files"));
  }
});

test("Undo renders the shared recovery list with its own search, size and view controls", () => {
  const log = new OplogState();
  log.open = true;
  log.menu.tab = "deep";
  log.menu.filterDeep({ size: "medium" }, "files");
  log.screen.filterDeep({ text: "unrelated" }, "files");
  log.recovery = { commits: [], stashes: [], files: [{ id: sha, size: 1048576 }] };
  const undo = renderLog(log, true);
  const html = undo();
  assert.match(html, /data-file-list="deep"/);
  assert.match(html, /aria-label="Size: 1–8 MiB"/);
  assert.match(html, /aria-label="File list view"/);
  assert.equal(html.match(/aria-label="Filter files"/g)?.length, 1);
  assert.ok(html.includes('data-tooltip="' + sha + '"'));
  log.menu.filterDeep({ text: "no match" });
  assert.match(undo(), /No matching files/);
  log.menu.filterDeep({}, "commits");
  assert.doesNotMatch(undo(), /data-file-list="deep"|Filter files|Size: 1–8 MiB/);
});

test("object ID and size filter precede the visible page", () => {
  const log = new OplogState();
  const files = Array.from({ length: 60 }, (_, i) => ({ id: i.toString(16).padStart(40, "0"), size: 8388609 }));
  files.push({ id: sha, size: 1048576 });
  const result = filters.filterRecoveredFiles(files, { text: "" }, "medium");
  assert.deepEqual(result.map(file => file.id), [sha]);
  log.recovery = { commits: [], stashes: [], files };
  log.screen.tab = "deep";
  log.screen.deep.category = "files";
  log.screen.deep.filters.size = "medium";
  log.recovery.files.unshift(...Array.from({ length: 60 }, (_, i) => ({ id: "b" + String(i).padStart(39, "0"), size: 1048576 })),
    { id: "aa" + "0".repeat(38), size: 0 });
  log.screen.deep.filters.text = " AA ";
  const html = renderLog(log)();
  assert.match(html, /Unknown/);
  assert.match(html, new RegExp('data-tooltip="' + sha + '"'));
  assert.doesNotMatch(html, /Show More/);
  assert.deepEqual([...html.matchAll(/data-key="([^"]+)"/g)].map(match => match[1]), [sha]);
  const sizes = [0, 1048575, 1048576, 8388608, 8388609].map(size => ({ size, id: "abc" + size }));
  assert.deepEqual(filters.filterRecoveredFiles(sizes, { text: "" }, "small"), sizes.slice(0, 2));
  assert.deepEqual(filters.filterRecoveredFiles(sizes, { text: "" }, "medium"), sizes.slice(2, 4));
  assert.deepEqual(filters.filterRecoveredFiles(sizes, { text: " BC838 " }, "large"), sizes.slice(4));
  assert.deepEqual(filters.filterRecoveredFiles(sizes, { text: "ABC0" }, "all"), [sizes[0]]);
});

test("late preview cannot replace the next scan", async () => {
  const old = Promise.withResolvers<string>();
  const result = { commits: [], stashes: [], files: [{ id: sha, size: 0 }] };
  const log = new OplogState({ stopReads: async () => {}, lostFileText: () => old.promise, recoveryScan: async () => ({ ...result }) });
  log.screen.tab = "deep";
  log.screen.deep.category = "files";
  await log.scan(log.screen);
  const reading = log.previewFile(sha, log.screen);
  assert.equal(log.screen.filePreview.loading, true);
  await log.scan(log.screen);
  old.resolve("stale");
  await reading;
  assert.equal(log.screen.filePreview, null);
});

test("Stop cancels only deepRecovery and ignores late progress and completion", async () => {
  const stale = Promise.withResolvers<unknown>();
  const stops: string[][] = [];
  let progress!: (stage: string) => void;
  const log = new OplogState({
    recoveryScan: (report: typeof progress) => { progress = report; return stale.promise; },
    stopReads: async (kinds: string[]) => stops.push(kinds),
  });
  const reading = log.scan(log.screen);
  progress("Checking file contents…");
  assert.equal(log.scanning, "Checking file contents…");
  log.stopScan();
  progress("Checking commits…");
  stale.resolve({ commits: [], stashes: [], files: [] });
  await reading;
  assert.deepEqual(stops, [["deepRecovery"]]);
  assert.equal(log.scanning, "");
  assert.equal(log.recovery, null);
  assert.equal(log.scanCompleted, null);
  assert.equal(log.scanStopped, true);
});

test("every declared Lucide name renders a shape, with the original optional panel fill", () => {
  const component = lib("LucideIcon.svelte");
  const section = lib("settingsRows.ts").split("export type Section = {")[1].split(";")[0];
  const type = component.split("export type LucideName =")[1].split(";")[0];
  const names = [...(section + type).matchAll(/"([\w-]+)"/g)].map(m => m[1]).filter(name => name !== "id");
  const icon = (name: string, paneFilled = false) => render(LucideIcon, { props: { name, paneFilled } }).body;
  assert.ok(names.length >= 144);
  for (const name of names) assert.match(icon(name), /<(path|circle|rect|line|polyline|polygon|ellipse)\b/, name);
  for (const side of ["panel-left", "panel-right"]) {
    assert.match(icon(side, true), /fill="currentColor"/);
    assert.doesNotMatch(icon(side), /fill="currentColor"/);
  }
});

test("layout failures survive the App effect and the inline Retry runs the failed save", () => {
  const app = fs.readFileSync(new URL("../src/App.svelte", import.meta.url), "utf8");
  const screen = lib("OperationLogScreen.svelte");
  const handler = app.slice(app.indexOf("    const failure = prefs.failure;")).split("\n  });")[0];
  const banner = screen.match(/\{#if prefs.failure\?\.key === layoutKey\}[\s\S]*?\{\/if\}/)![0];
  let attempts = 0;
  const prefs = { failure: { key: "oxbow.operationLog.layout", error: "Disk full" }, retry() { attempts++; } };
  const react = Function("prefs", "scope", "view", "let settingsNote; " + handler + "; return settingsNote;");
  assert.equal(react(prefs, { isActive: () => false }, "history"), undefined);
  assert.equal(react(prefs, { isActive: () => true }, "oplog"), undefined);
  const compiled = compile('<script>let { prefs, layoutKey, writable } = $props();</script>' + banner, { generate: "server" })
    .js.code.replace(/^import .*;$/gm, "").replace("export default function", "return function");
  const html = render(Function("$", compiled)(server), { props: { prefs, layoutKey: prefs.failure.key, writable: true } }).body;
  assert.match(html, /Disk full/);
  assert.match(html, /<button[^>]*>Retry<\/button>/);
  assert.doesNotMatch(html, /disabled/);
  const retry = banner.match(/onclick=\{([^}]+)\}>Retry/)![1];
  Function("prefs", "(" + retry + ")();")(prefs);
  assert.equal(attempts, 1);
  assert.match(react(prefs, { isActive: () => true }, "history").text, /Disk full/);
  assert.equal(prefs.failure, null);
});
