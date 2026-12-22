import {
  anchoredTop, commandStatus, copyStillValid, findEntries, findPattern, highlights, hitAt, logRows, markdown,
  matchParts, rowEntry, scrollAnchor, selectAllEntries, status, visibleRows, type Layout, type Shown,
} from "../src/lib/consoleView.ts";
import { afterClear, consoleClearPlan, consoleClearTargets, consoleDays, consoleEntryFor, dayOf, duration, entryText, exitOf, outputOpen, ownCommands, picked, retainedFolds, revealFolds, shows, stamp, trimmed, upsert, type ConsoleEntry, type ConsoleRan } from "../src/lib/console.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as ts from "./transpile.ts";
import { test } from "node:test";

const ran = (display: string, extra: Partial<ConsoleRan> = {}): ConsoleRan => ({ display, time: 0, millis: 5, code: 0, stopped: false, ...extra });
const entry = (id: number, extra: Partial<ConsoleEntry> = {}): ConsoleEntry => ({
  id,
  time: id,
  kind: "action",
  title: "Commit",
  millis: 10,
  failed: false,
  stopped: false,
  gitoxide: false,
  commands: [],
  ...extra,
});

test("the Console offers selected text only for a selection and keeps single-entry output out of group copies", () => {
  const source = fs.readFileSync(new URL("../src/lib/ConsoleWindow.svelte", import.meta.url), "utf8");
  const code = source.slice(source.indexOf("  function copyOptions("), source.indexOf("  function onKey("));
  const copied: string[] = [];
  const items = [entry(1, { commands: [ran("git status", { output: [{ t: "clean" }] })] })];
  const menu = Function("copyItems", "ownCommands", "copy", "menuIcons", "mac",
    ts.transpile(code, { target: ts.ScriptTarget.ES2022 }) + ";return copyOptions;",
  )(items, ownCommands, (value: string) => copied.push(value), { copy: "copy", terminal: "square-terminal" }, true);
  const row = menu("");
  assert.deepEqual(row.map((item: { icon?: string }) => item.icon ?? "sep"),
    ["copy", "square-terminal", "scroll-text", "sep", "file-text"]);
  row[2].run();
  const details = menu("selected");
  assert.equal(details[3].label, "Copy Selected Text");
  details[3].run();
  assert.deepEqual(copied, ["clean", "selected"]);
  items.push(entry(2));
  const group = menu("");
  assert.equal(group[0].label, "Copy 2 Entries");
  assert.ok(group[1].off && group[2].off);
});

// The filters: My Actions is what the user started; Background the timer's fetches and the reads.
{
  const commit = entry(1, { commands: [ran("git commit -m 'Add the console'", { output: [{ t: "[main 7c1e9a2] Add the console" }] })] });
  const fetch = entry(2, { kind: "background", title: "Auto fetch" });
  const read = entry(3, { kind: "read", title: "Read the repository again", note: "refs 41 · commits 1 240" });
  assert.deepEqual([commit, fetch, read].filter((e) => shows(e, "mine", "")).map((e) => e.id), [1]);
  assert.deepEqual([commit, fetch, read].filter((e) => shows(e, "background", "")).map((e) => e.id), [2, 3]);
  // The search looks at titles, commands, their output and the read's note.
  assert.ok(shows(commit, "all", "7C1E9A2"));
  assert.ok(shows(commit, "all", "the console"));
  assert.ok(shows(read, "all", "refs 41"));
  assert.ok(!shows(fetch, "all", "commit"));
}

// A live update replaces the running entry; a new one goes in time order.
{
  const list = [entry(1), entry(5)];
  assert.deepEqual(upsert(list, entry(3)).map((e) => e.id), [1, 3, 5]);
  const done = upsert(list, { ...entry(5), title: "Push main" });
  assert.equal(done.length, 2);
  assert.equal(done[1].title, "Push main");
}

// Reusing an ID in another log or later in the same log leaves both failures available.
{
  const first = { ...entry(2, { time: 48, failed: true }), log: "a" };
  const anotherLog = { ...first, log: "b" };
  const reusedId = { ...first, time: 50 };
  assert.deepEqual(upsert([first, anotherLog], reusedId), [first, anotherLog, reusedId]);
  const history = [first, reusedId, anotherLog];
  assert.equal(consoleEntryFor(history, { log: "a", id: 2, time: 50 }), reusedId);
  assert.equal(consoleEntryFor(history, { log: "b", id: 2, time: 48 }), anotherLog);
  assert.equal(consoleEntryFor(history, { log: "b", id: 2, time: 50 }), undefined);
  assert.equal(consoleEntryFor([{ ...first, running: true }], { log: "a", id: 2, time: 48 }), undefined);
}

// The exit code shown on a failed entry is of its own command, not of a check before it.
{
  const push = entry(1, {
    failed: true,
    commands: [ran("git rev-parse --verify origin/main", { role: "check", code: 128 }), ran("git push origin main", { code: 1 })],
  });
  assert.equal(exitOf(push), 1);
  assert.equal(exitOf(entry(2, { failed: true })), null);
}

// Output shows at once when it went wrong or is a short one of an action.
{
  const lines = (n: number) => Array.from({ length: n }, (_, i) => ({ t: `line ${i}` }));
  assert.ok(outputOpen(entry(1), ran("git commit", { output: lines(3) })));
  assert.ok(!outputOpen(entry(1), ran("git push", { output: lines(30) })));
  assert.ok(outputOpen(entry(1), ran("git push", { output: lines(30), code: 1 })));
  assert.ok(!outputOpen(entry(1, { kind: "background" }), ran("git fetch", { output: lines(2) })));
  assert.ok(!outputOpen(entry(1), ran("git add")));
}

assert.equal(duration(38), "38 ms");
assert.equal(duration(2140), "2.1 s");
assert.equal(duration(42_000), "42 s");
assert.equal(duration(64_000), "1 min 4 s");

{
  const now = new Date(2026, 9, 19, 17, 0).getTime();
  assert.equal(dayOf(new Date(2026, 9, 19, 0, 5).getTime(), now), "Today");
  assert.equal(dayOf(new Date(2026, 9, 18, 23, 59).getTime(), now), "Yesterday");
  assert.equal(dayOf(new Date(2026, 9, 13, 9, 0).getTime(), now), "Tuesday, 13 October");
  assert.equal(dayOf(new Date(2025, 9, 13, 9, 0).getTime(), now), "Monday, 13 October 2025");
  const history = [entry(1, { time: new Date(2026, 9, 18, 23, 59).getTime() }), entry(2, { time: now }), entry(3, { time: now + 1 })];
  assert.deepEqual(consoleDays(history, now), [
    { day: "Yesterday", entries: [history[0]] },
    { day: "Today", entries: history.slice(1) },
  ]);
}

test("day headings use local midnight on the short day after the spring clock change", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "America/New_York";
    const before = new Date(2026, 2, 8, 0);
    const after = new Date(2026, 2, 8, 23);
    assert.equal(before.getTimezoneOffset() - after.getTimezoneOffset(), 60);
    assert.equal(dayOf(before.getTime(), after.getTime()), "Today");
    assert.equal(dayOf(new Date(2026, 2, 7, 23, 59).getTime(), after.getTime()), "Yesterday");
    assert.equal(dayOf(new Date(2026, 2, 9, 0).getTime(), after.getTime()), "Monday, 9 March");
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("Clear History for a revealed worktree selects only its shared log", () => {
  const primary = { name: "Project", path: "/main", log: "shared", count: 24 };
  const other = { name: "Other", path: "/other", log: "other", count: 12 };
  const repos = { current: other.path, repos: [primary, other] };
  const plan = consoleClearPlan(repos, "/linked", "shared");
  assert.equal(plan.all, false);
  assert.equal(plan.only?.name, "Project");
  assert.equal(plan.only?.count, 24);
  assert.deepEqual(consoleClearTargets(plan), [primary]);
  assert.deepEqual(consoleClearTargets({ ...plan, all: true }), [primary, other]);

  const stale = consoleClearPlan(repos, "/main", "old-key");
  assert.equal(stale.all, false);
  assert.deepEqual(consoleClearTargets(stale), []);
});

// Reveal opens failed output without changing unrelated folds.
{
  const failedPush = ran("git push", { code: 1, output: [{ t: "rejected" }] });
  const scoped = { ...entry(1, { commands: [failedPush] }), log: "a" };
  const initial = new Set(["a:1:1:o0", "b:1:1:h"]);
  assert.deepEqual(revealFolds(scoped, initial), new Set(["b:1:1:h"]));
  const failedCheck = { ...scoped, commands: [ran("git status"), { ...failedPush, role: "check" }] };
  assert.deepEqual(revealFolds(failedCheck, initial), new Set([...initial, "a:1:1:h", "a:1:1:h0"]));
  assert.deepEqual(retainedFolds(initial, [scoped], ["a"]), initial);
  assert.deepEqual(retainedFolds(initial, [], ["a"]), new Set(["b:1:1:h"]));
  assert.deepEqual(retainedFolds(initial, [scoped], ["a"], []), new Set(["a:1:1:o0"]));
  const otherLog = {
    log: "b",
    time: 1,
    get id(): number { throw new Error("Unrelated entries need no fold key"); },
  };
  assert.deepEqual(retainedFolds(initial, [scoped, otherLog], ["a"]), initial);
}

// An update of a running entry that comes after the log has it done changes nothing.
{
  const done = entry(1, { commands: [ran("git push")] });
  const list = upsert([done], entry(1, { running: true }));
  assert.equal(list[0].running, undefined);
  assert.equal(upsert(list, entry(1, { title: "Push", millis: 20 }))[0].millis, 20);
}

// The live list keeps what the log keeps: per log, reads first to go, what runs always stays.
{
  type Of = ConsoleEntry & { log: string };
  const of = (id: number, log: string, extra: Partial<ConsoleEntry> = {}): Of => ({ ...entry(id, extra), log });
  let list: Of[] = [of(0, "a", { running: true })];
  for (let i = 1; i <= 1100; i++) list = upsert(list, of(i, "a", { kind: "read" }));
  list = upsert(list, of(2000, "b", { kind: "read" }));
  const kept = trimmed(list, (e) => e.log);
  assert.equal(kept.filter((e) => e.log === "a" && e.kind === "read").length, 300);
  assert.equal(kept[0].id, 0, "what runs stays");
  assert.equal(kept[1].id, 801);
  assert.ok(kept.some((e) => e.log === "b"));
  let actions: Of[] = [];
  for (let i = 1; i <= 1200; i++) actions.push(of(i, "a"));
  assert.equal(trimmed(actions, (e) => e.log).length, 1000);
  assert.equal(trimmed(actions, (e) => e.log)[0].id, 201);
}

// Clear History drops what came for the cleared logs while a load was on its way, except what runs.
{
  const pending = [
    { log: "a", entry: entry(1) },
    { log: "a", entry: entry(2, { running: true }) },
    { log: "b", entry: entry(3) },
  ];
  assert.deepEqual(afterClear(pending, ["a"]).map((p) => p.entry.id), [2, 3]);
  assert.deepEqual(afterClear(pending, ["a", "b"]).map((p) => p.entry.id), [2]);
}

// An entry that started and finished before the clear leaves nothing behind, not its running update.
{
  const pending = [
    { log: "a", entry: entry(44, { running: true }) },
    { log: "a", entry: entry(44) },
    { log: "a", entry: entry(45, { running: true }) },
    { log: "b", entry: entry(46) },
  ];
  assert.deepEqual(afterClear(pending, ["a"]).map((p) => p.entry.id), [45, 46]);
}

// Picking entries: a click picks one, Shift the run from the last click, ⌘ adds or takes one away.
{
  const order = ["a", "b", "c", "d", "e"];
  const plain = { range: false, toggle: false };
  assert.deepEqual([...picked(order, new Set(["a", "b"]), "a", "c", plain)], ["c"]);
  assert.deepEqual([...picked(order, new Set(["b"]), "b", "d", { range: true, toggle: false })], ["b", "c", "d"]);
  assert.deepEqual([...picked(order, new Set(["d"]), "d", "b", { range: true, toggle: false })], ["b", "c", "d"]);
  assert.deepEqual([...picked(order, new Set(["a", "c"]), "c", "a", { range: false, toggle: true })], ["c"]);
  assert.deepEqual([...picked(order, new Set(["a"]), "a", "e", { range: false, toggle: true })], ["a", "e"]);
  // Shift with nothing to start from picks the one clicked.
  assert.deepEqual([...picked(order, new Set(), null, "c", { range: true, toggle: false })], ["c"]);
  // ⌘⇧ adds the run to what is picked.
  assert.deepEqual([...picked(order, new Set(["a"]), "c", "e", { range: true, toggle: true })].sort(), ["a", "c", "d", "e"]);
}

// Copied text: time, title and how it ended, then every command with its output.
{
  const time = new Date(2026, 9, 20, 7, 12, 3).getTime();
  assert.equal(stamp(time), "2026-10-20 07:12:03");
  const push = entry(5, {
    time,
    title: "Push main",
    failed: true,
    millis: 1200,
    commands: [
      ran("git diff --cached", { role: "secrets check", output: [] }),
      ran("git push origin main", { code: 1, output: [{ t: "! [rejected] main -> main (fetch first)", e: true }] }),
    ],
  });
  assert.equal(entryText(push), ["2026-10-20 07:12:03  ·  Push main  ·  exit 1", "[secrets check] % git diff --cached", "% git push origin main · exit 1", "  ! [rejected] main -> main (fetch first)"].join("\n"));
  const read = entry(6, { time, kind: "read", title: "Read by Oxbow", gitoxide: true, millis: 4, note: "Read the history" });
  assert.equal(entryText(read, "oxbow"), ["2026-10-20 07:12:03  ·  Read by Oxbow  ·  oxbow  ·  gitoxide · no git process  ·  4 ms", "Read the history"].join("\n"));
}

const layout: Layout = {
  timestamps: true, duration: true, days: true, repeated: true, compact: false,
  numbers: true, wrap: true, helpers: true, width: 350, height: 136,
};
const shown = (id: number, extra: Partial<Shown> = {}): Shown =>
  ({ ...entry(id), repo: "/atlas", log: "a", ...extra });

test("Console Find locates the actual occurrence, including in helper output, without interpreting a pattern", () => {
  const item = shown(1, {
    failed: true, title: "Push", commands: [
      ran("git push", { code: 128 }),
      ran("git check", { role: "preflight", output: [{ t: "[file].ts and [FILE].ts" }] }),
    ],
  });
  const search = (text: string, matchCase = false) => findEntries([item], findPattern(text, matchCase), () => "atlas");
  const { count, results } = search("[file].ts");
  assert.equal(count, 2);
  assert.deepEqual(hitAt(results.get("a:1:1"), 1), { field: "1:0", count: 2, first: 0, occurrence: 1, text: "[file].ts and [FILE].ts" });
  assert.equal(search("[file].ts", true).count, 1);
  assert.equal(search("exit 128").count, 1);
  assert.equal(search("ATLAS").count, 1);
  assert.equal(search("preflight").count, 1);
  assert.equal(search("").count, 0);
  assert.equal(status(shown(2, { commands: [ran("git probe", { code: 1, role: "check" })] })), "");
});

test("only identical adjacent successful background operations in the same journal fold together", () => {
  const read = (id: number, extra: Partial<Shown> = {}) => shown(id, { kind: "read", title: "Read", ...extra });
  const list = [read(1), read(2), read(3, { log: "b" }), read(4, { failed: true }), read(5, { stopped: true }),
    read(6, { running: true }), read(7), read(8, { commands: [ran("git status")] }), shown(9), shown(10)];
  const rows = (expanded: string[], searching = false) =>
    logRows(list, layout, false, new Set(), new Set(expanded),
      findEntries(list, findPattern(searching ? "Read" : "", false), () => "atlas").results, searching).rows;
  assert.equal(rows([]).length, 10);
  const closed = rows([])[1];
  assert.ok(closed.kind === "entry" && closed.repeats === 2 && closed.entry.id === 2);
  assert.equal(rows(["a:1:1"]).length, 11);
  assert.equal(rows([], true).length, 11);
  const day = rows([])[0];
  assert.equal(logRows(list, layout, false, new Set([day.key]), new Set(), new Map(), false).rows.length, 1);
});

test("a long Console log keeps only the viewport, overscan and pinned date in the DOM", () => {
  const list = Array.from({ length: 3100 }, (_, i) => shown(i + 1));
  const { rows, height } = logRows(list, layout, false, new Set(), new Set(), new Map(), false);
  for (const [top, expected] of [[-24, 0], [height + 40, height - 1]]) {
    const visible = visibleRows(rows, top, 400);
    assert.equal(visible[0].kind, "day");
    assert.equal(visible[0].top, expected);
  }
  const last = visibleRows(rows, height - 600, 600);
  assert.equal(last[0].kind, "day");
  assert.equal(last[0].top, height - 600);
  assert.equal(last.at(-1)?.key, "a:3100:3100");
  assert.ok(last.length < 20);
  assert.ok(visibleRows(rows, 80000, 600).length < 25);
});

test("Copy as Markdown fences embedded code and retains the redacted text", () => {
  const text = "git show\n••••••\n```\n# file";
  assert.equal(markdown(text), "````text\n" + text + "\n````\n");
});

test("Select All clears text ranges and cannot select hidden journals from details", () => {
  const list = [shown(1), shown(2, { log: "b" })];
  let clears = 0;
  const ranges = { removeAllRanges: () => { clears++; } };
  assert.deepEqual([...selectAllEntries(list, list[0], false, ranges)], ["a:1:1"]);
  assert.deepEqual([...selectAllEntries(list, list[0], true, ranges)], ["a:1:1", "b:2:2"]);
  assert.equal(clears, 2);
});

test("Copy menus expire on Follow, live output changes and eviction, but survive unrelated arrivals", () => {
  const a = shown(1), b = shown(2);
  assert.equal(copyStillValid([a], [a]), true);
  assert.equal(copyStillValid([a], [b]), false);
  assert.equal(copyStillValid([a], [{ ...a, millis: 50 }]), false);
  assert.equal(copyStillValid([a, b], [b]), false);
});

test("a collapsed group represents the selected operation, including its timestamp and output", () => {
  const list = [1, 2, 3].map(id => shown(id, { kind: "read", millis: id, commands: [ran("git status", { output: [{ t: String(id) }] })] }));
  const { rows, collapsed } = logRows(list, layout, false, new Set(), new Set(), new Map(), false);
  const row = rows[1];
  assert.ok(row.kind === "entry");
  assert.equal(rowEntry(row, collapsed, list[1]), list[1]);
  assert.equal(rowEntry(row, collapsed, shown(4)), list[2]);
});

test("paused Console keeps a visible journal entry at its pixel offset across retention and day boundaries", () => {
  const base = new Date(2026, 11, 12, 23, 59, 59, 990).getTime();
  const list = Array.from({ length: 1020 }, (_, i) => shown(i, { time: base + i }));
  for (const compact of [false, true]) {
    const rows = (items: Shown[]) => logRows(items, layout, compact, new Set(), new Set(), new Map(), false).rows;
    const before = rows(list.slice(0, 1000)), after = rows(trimmed(list, e => e.log));
    const top = before[405].top + 13;
    const anchor = scrollAnchor(before, top);
    assert.ok(anchor);
    assert.equal(anchoredTop(after, anchor), after[384].top + 13);
    assert.equal(anchoredTop([], anchor), undefined);
  }
});

test("multiple commands identify the failed step even when its exit code matches the heading", () => {
  const bad = ran("git fetch upstream", { code: 128 });
  const commands = [ran("git fetch origin"), bad];
  const e = shown(1, { failed: true, commands });
  assert.equal(commandStatus(bad, status(e), 2), "Exit 128");
  assert.equal(commandStatus(commands[0], status(e), 2), "");
  assert.equal(commandStatus(bad, status(e), 1), "");
  const found = findEntries([e], findPattern("Exit 128", false), () => "");
  assert.equal(hitAt(found.results.get("a:1:1"), 1)?.field, "state1");
});

test("a match across Git words preserves each token, including spaces, at its own offset", () => {
  const pattern = findPattern("push  --f", false)!;
  const item = shown(1, { commands: [ran("git push  --force origin")] });
  const result = findEntries([item], pattern, () => "").results.get("a:1:1")!;
  const spans = highlights(result, pattern, 0).get("cmd0")!;
  const words = [["git", 0], [" ", 3], ["push", 4], ["  ", 8], ["--force", 10], [" ", 17], ["origin", 18]] as const;
  const parts = words.flatMap(([value, offset]) => matchParts(value, spans, offset));
  assert.equal(parts.filter(p => p.current).map(p => p.text).join(""), "push  --f");
  assert.equal(parts.map(p => p.text).join(""), item.commands[0].display);
});

test("dense output keeps all search results and bounds highlights even at the last occurrence", () => {
  const output = Array.from({ length: 350 }, () => ({ t: "+".repeat(70) }));
  const pattern = findPattern("+", false)!;
  pattern.lastIndex = 33;
  const item = shown(1, { commands: [ran("git diff --stat", { output })] });
  const result = findEntries([item], pattern, () => "").results.get("a:1:1")!;
  assert.equal(result.count, 24500);
  for (const at of [0, 12000, 24499]) {
    const marks = highlights(result, pattern, at);
    const all = [...marks.values()].flat();
    assert.ok(all.length <= 128);
    assert.equal(all.filter(m => m.current).length, 1);
    const parts = matchParts(output[0].t, marks.get("0:" + Math.floor(at / 70))!);
    assert.equal(parts.map(p => p.text).join(""), output[0].t);
    assert.equal(parts.find(p => p.current)?.text, "+");
  }
});

test("Match Case selects the first result immediately while typing still waits", () => {
  const source = fs.readFileSync(new URL("../src/lib/ConsoleWindow.svelte", import.meta.url), "utf8");
  const change = source.slice(source.indexOf("  function changeFind("), source.indexOf("  function pick("));
  const pending: (() => void)[] = [];
  const selected: unknown[] = [];
  const update = Function("setTimeout", "report", ts.transpile(`
    let query = "git", find = { text: query, matchCase: false }, searchTimer;
    function pause() {}
    function selectMatch(at) { report([query, find.matchCase, at]); }
    ${change}
    return changeFind;
  `, { target: ts.ScriptTarget.ES2022 }))((callback: () => void) => pending.push(callback), (result: unknown) => selected.push(result));
  update({ text: "git", matchCase: true });
  assert.deepEqual(selected, [["git", true, 0]]);
  assert.equal(pending.length, 0);
  update({ text: "git log", matchCase: true });
  assert.equal(selected.length, 1);
  pending.shift()!();
  assert.deepEqual(selected[1], ["git log", true, 0]);
});
