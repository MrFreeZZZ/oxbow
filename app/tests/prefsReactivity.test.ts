// Exercise the actual preference store with Svelte's real derived values and effects.
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { check } from "../src/lib/jsonCheck.ts";
import { BRANCH_PALETTES, DEFAULT_BRANCH_PALETTE } from "../src/lib/branchPalettes.ts";
import { BRANCH_PREFIXES } from "../src/lib/branchPrefixes.ts";
import { NOTIFICATION_POSITIONS, NOTIFICATION_STYLES } from "../src/lib/notifications.ts";
import { isNewer, loadedOver, SaveQueue } from "../src/lib/settingSaves.ts";
import { REPOSITORY_TAB_TAGS, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, tabTagEntryProblem, tabTagLabelProblem, tabTagSettingProblem, type TabTagStyle } from "../src/lib/repositoryTabTags.ts";
import { TEXT_CONTRAST, THEMES } from "../src/lib/themes.ts";

const backgroundKeys = ["oxbow.background.source", "oxbow.background.image", "oxbow.background.intensity"] as const;
const source = fs.readFileSync(new URL("../src/lib/prefs.svelte.ts", import.meta.url), "utf8");
const defaults = Function("DEFAULT_BRANCH_PALETTE", "BRANCH_PREFIXES", "TAB_TAG_ASSIGNMENT_KEY", "TAB_TAG_COLOR_KEY", "TAB_TAG_STYLE_KEY", "TEXT_CONTRAST",
  ts.transpile(source.slice(source.indexOf("export const defaults"), source.indexOf("export type PrefKey")).replace("export const", "const")) + "return defaults;",
)(DEFAULT_BRANCH_PALETTE, BRANCH_PREFIXES, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, TEXT_CONTRAST) as Record<string, unknown>;
const isDefault = Function("defaults", ts.transpile(source.slice(source.indexOf("function isDefault"), source.indexOf("/** Read inside an effect that loads diffs"))) + "return isDefault;")(defaults);
const cls = source.slice(source.indexOf("const tabTagSaveKey"), source.indexOf("export const prefs"));
const compiled = compileModule(ts.transpile(cls, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "prefs.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
let revision = 0;
let stored: Record<string, unknown> = {};
type SettingChange = { key: string; value: unknown; revision: number };
type GroupReset = { keys: readonly string[]; revision: number };
const listeners = new Map<string, ((event: { payload: SettingChange | GroupReset }) => void)[]>();
const emit = (name: string, payload: SettingChange | GroupReset) => {
  for (const listener of listeners.get(name) ?? []) listener({ payload });
};
const changed = ({ payload }: { payload: SettingChange }) => emit("settings-changed", payload);
let fail = false;
let saving: Promise<void> | undefined;
let resetRequests = 0;
let resetReply: Promise<void> | undefined;
const intensityWrites: unknown[] = [];
const api = {
  allSettings: async () => ({ values: { ...stored }, revision, problem: null }),
  setSetting: async (key: string, value: unknown) => {
    await saving;
    if (fail) throw new Error("Disk full");
    if (key === "oxbow.background.intensity") intensityWrites.push(value);
    if (value === null) delete stored[key]; else stored[key] = value;
    return ++revision;
  },
  resetSettingsGroup: async (keys: readonly string[]) => {
    resetRequests++;
    await saving;
    if (fail) throw new Error("Disk full");
    for (const key of keys) delete stored[key];
    const reset = { keys, revision: ++revision };
    emit("settings-group-reset", reset);
    await resetReply;
    return reset.revision;
  },
  editTabTag: async (setting: "styles" | "assignments", entry: string, value: string | TabTagStyle | null) => {
    await saving;
    if (fail) throw new Error("Disk full");
    const key = setting === "styles" ? TAB_TAG_STYLE_KEY : TAB_TAG_ASSIGNMENT_KEY;
    const entries = { ...stored[key] as Record<string, unknown> | undefined };
    if (value === null) delete entries[entry]; else entries[entry] = value;
    stored[key] = entries;
    return { key, value: entries, revision: ++revision };
  },
};
const prefsClass = (validate: (key: string, value: unknown) => string | null) => Function("$", "api", "listen", "defaults", "SaveQueue", "isNewer", "loadedOver", "problemOf", "isDefault", "REPOSITORY_TAB_TAGS", "TAB_TAG_ASSIGNMENT_KEY", "TAB_TAG_COLOR_KEY", "TAB_TAG_STYLE_KEY", "tabTagEntryProblem", `${compiled}; return Prefs;`)(
  runtime, api, (name: string, callback: (event: { payload: SettingChange | GroupReset }) => void) => {
    listeners.set(name, [...listeners.get(name) ?? [], callback]);
    return Promise.resolve(() => {});
  }, defaults,
  SaveQueue, isNewer, loadedOver, validate,
  isDefault,
  REPOSITORY_TAB_TAGS, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, tabTagEntryProblem,
);
const Prefs = prefsClass((key, value) => typeof defaults[key] === typeof value ? null : "Wrong type");
const prefs = new Prefs();
await prefs.reload();

const branchesCollapsed = "oxbow.sidebar.branchesCollapsed";
const tagsCollapsed = "oxbow.sidebar.tagsCollapsed";
const otherWindow = new Prefs();
await otherWindow.reload();
assert.equal(prefs.get(branchesCollapsed), false);
assert.equal(otherWindow.get(tagsCollapsed), false);
await Promise.all([prefs.set(branchesCollapsed, true), otherWindow.set(tagsCollapsed, true)]);
changed({ payload: { key: branchesCollapsed, value: stored[branchesCollapsed], revision: ++revision } });
changed({ payload: { key: tagsCollapsed, value: stored[tagsCollapsed], revision: ++revision } });
assert.equal(otherWindow.get(branchesCollapsed), true);
assert.equal(prefs.get(tagsCollapsed), true);
const reopenedWindow = new Prefs();
await reopenedWindow.reload();
assert.equal(reopenedWindow.get(branchesCollapsed), true);
assert.equal(reopenedWindow.get(tagsCollapsed), true);
await prefs.reset(branchesCollapsed);
await prefs.reset(tagsCollapsed);
assert.equal(Object.hasOwn(stored, branchesCollapsed), false);
assert.equal(Object.hasOwn(stored, tagsCollapsed), false);

const editorButtonKey = "oxbow.windows.showOpenInEditor";
assert.equal(defaults[editorButtonKey], false, "the editor button is opt-in");
assert.equal(await prefs.set(editorButtonKey, true), true);
assert.equal(stored[editorButtonKey], true);
assert.equal(await prefs.reset(editorButtonKey), true);
assert.equal(prefs.get(editorButtonKey), false);
assert.equal(Object.hasOwn(stored, editorButtonKey), false);

const boldDiffNamesKey = "oxbow.diff.boldFileNames";
assert.equal(defaults[boldDiffNamesKey], true);
assert.equal(prefs.get(boldDiffNamesKey), true);
assert.equal(await prefs.set(boldDiffNamesKey, false), true);
assert.equal(stored[boldDiffNamesKey], false);
assert.equal(prefs.get(boldDiffNamesKey), false);
assert.equal(await prefs.reset(boldDiffNamesKey), true);
assert.equal(prefs.get(boldDiffNamesKey), true);
assert.equal(Object.hasOwn(stored, boldDiffNamesKey), false);

const notificationPositionKey = "oxbow.notifications.position";
assert.equal(defaults[notificationPositionKey], "bottomCenter");
assert.equal(prefs.get(notificationPositionKey), "bottomCenter");
assert.equal(await prefs.set(notificationPositionKey, "topCenter"), true);
assert.equal(stored[notificationPositionKey], "topCenter");
assert.equal(prefs.get(notificationPositionKey), "topCenter");
assert.equal(await prefs.reset(notificationPositionKey), true);
assert.equal(prefs.get(notificationPositionKey), "bottomCenter");
assert.equal(Object.hasOwn(stored, notificationPositionKey), false);

const notificationStyleKey = "oxbow.notifications.style";
assert.equal(defaults[notificationStyleKey], "softGraphite");
assert.equal(prefs.get(notificationStyleKey), "softGraphite");
assert.equal(await prefs.set(notificationStyleKey, "classic"), true);
assert.equal(stored[notificationStyleKey], "classic");
assert.equal(prefs.get(notificationStyleKey), "classic");
assert.equal(await prefs.reset(notificationStyleKey), true);
assert.equal(prefs.get(notificationStyleKey), "softGraphite");
assert.equal(Object.hasOwn(stored, notificationStyleKey), false);

// Opening the JSON editor right after the tab toggle must wait for its disk write.
const tabKey = "oxbow.windows.repositoryTabs";
const tabsGate = Promise.withResolvers<void>();
saving = tabsGate.promise;
const tabSave = prefs.set(tabKey, false);
const editorText = prefs.settleWrites().then(() => JSON.stringify(stored));
assert.equal(prefs.get(tabKey), true);
assert.equal(Object.hasOwn(stored, tabKey), false);
tabsGate.resolve();
assert.equal(JSON.parse(await editorText)[tabKey], false);
assert.equal(await tabSave, true);
assert.equal(prefs.get(tabKey), false);
saving = undefined;
assert.equal(await prefs.reset(tabKey), true);
assert.equal(Object.hasOwn(stored, tabKey), false);

let reads = 0;
let folds = 0;
let intensityChanges = 0;
const stop = runtime.effect_root(() => {
  runtime.user_effect(() => { prefs.get("oxbow.diff.contextLines"); reads++; });
  runtime.user_effect(() => { prefs.get("oxbow.diff.files"); folds++; });
  runtime.user_effect(() => { prefs.get("oxbow.background.intensity"); intensityChanges++; });
});
runtime.flush();
assert.equal(reads, 1);
assert.equal(folds, 1);

// Optimistic slider updates and their save acknowledgements leave diff loads/folding alone.
for (const intensity of [21, 30, 45, 60]) {
  const save = prefs.set("oxbow.background.intensity", intensity);
  runtime.flush();
  assert.equal(prefs.get("oxbow.background.intensity"), intensity);
  assert.equal(await save, true);
  runtime.flush();
}
assert.ok(intensityChanges > 1);
assert.equal(reads, 1);
assert.equal(folds, 1);

// The main window receives backend events rather than making the slider's own saves.
changed({ payload: { key: "oxbow.background.intensity", value: 70, revision: ++revision } });
runtime.flush();
assert.equal(prefs.get("oxbow.background.intensity"), 70);
assert.equal(reads, 1);
assert.equal(folds, 1);

// Failed saves still roll back, without clearing the unrelated diff.
fail = true;
assert.equal(await prefs.set("oxbow.background.intensity", 90), false);
runtime.flush();
assert.equal(prefs.get("oxbow.background.intensity"), 70);
assert.equal(reads, 1);
fail = false;

// Relevant settings must still reload the diff or its folding, once per changed value.
await prefs.set("oxbow.diff.contextLines", 8);
runtime.flush();
assert.equal(reads, 2);
assert.equal(folds, 1);
await prefs.set("oxbow.diff.files", "collapsed");
runtime.flush();
assert.equal(reads, 2);
assert.equal(folds, 2);

// Selecting a file during the save should still use the currently applied mode.
const release = Promise.withResolvers<void>();
saving = release.promise;
const save = prefs.set("oxbow.diff.ignoreWhitespace", true);
runtime.flush();
assert.equal(prefs.get("oxbow.diff.ignoreWhitespace"), false);
release.resolve();
assert.equal(await save, true);
runtime.flush();
assert.equal(prefs.get("oxbow.diff.ignoreWhitespace"), true);
stop();

assert.equal(prefs.repositoryTabTag("/repo"), null);
assert.deepEqual(prefs.repositoryTabTagStyle("red"), { label: "Red", color: "#ff3038" });
const both = Promise.all([prefs.saveRepositoryTabTag("/repo", "red"), prefs.saveRepositoryTabTag("/worktree", "blue")]);
assert.equal(prefs.repositoryTabTag("/repo"), "red");
assert.equal(prefs.repositoryTabTag("/worktree"), "blue");
await both;
assert.deepEqual(stored[TAB_TAG_ASSIGNMENT_KEY], { "/repo": "red", "/worktree": "blue" });
changed({ payload: { key: TAB_TAG_COLOR_KEY, value: { red: "#102030" }, revision: ++revision } });
assert.deepEqual(prefs.repositoryTabTagStyle("red"), { label: "Red", color: "#102030" });
await prefs.saveRepositoryTabTagStyle("red", { label: "Urgent", color: "#102030" });
assert.deepEqual(stored[TAB_TAG_STYLE_KEY], { red: { label: "Urgent", color: "#102030" } });
assert.deepEqual(prefs.repositoryTabTagStyle("red"), { label: "Urgent", color: "#102030" });
assert.equal(prefs.repositoryTabTag("/repo"), "red");
await prefs.saveRepositoryTabTagStyle("red", { label: "Urgent", color: "#0042ff" });
assert.deepEqual(prefs.repositoryTabTagStyle("red"), { label: "Urgent", color: "#0042ff" });
fail = true;
await assert.rejects(prefs.saveRepositoryTabTagStyle("red", { label: "Review", color: "#123abc" }), /Disk full/);
assert.deepEqual(prefs.repositoryTabTagStyle("red"), { label: "Urgent", color: "#0042ff" });
fail = false;
await prefs.saveRepositoryTabTagStyle("red", { label: "Red", color: "#102030" });
assert.deepEqual(prefs.repositoryTabTagStyle("red"), { label: "Red", color: "#102030" });

changed({ payload: { key: TAB_TAG_ASSIGNMENT_KEY, value: { "/repo": "green", "/worktree": "blue" }, revision: ++revision } });
assert.equal(prefs.repositoryTabTag("/repo"), "green");
fail = true;
const removal = prefs.saveRepositoryTabTag("/repo", null);
assert.equal(prefs.repositoryTabTag("/repo"), null);
await assert.rejects(removal, /Disk full/);
assert.equal(prefs.repositoryTabTag("/repo"), "green");
fail = false;
await prefs.saveRepositoryTabTag("/repo", null);
assert.deepEqual(stored[TAB_TAG_ASSIGNMENT_KEY], { "/worktree": "blue" });

assert.equal(tabTagSettingProblem(TAB_TAG_COLOR_KEY, { gray: "#123aBc" }), null);
assert.ok(tabTagSettingProblem(TAB_TAG_COLOR_KEY, { blue: "#123abc\n" }));
assert.ok(tabTagSettingProblem(TAB_TAG_COLOR_KEY, { cyan: "#123abc" }));
assert.equal(tabTagSettingProblem(TAB_TAG_STYLE_KEY, { red: { label: "Urgent", color: "#123abc" } }), null);
assert.ok(tabTagSettingProblem(TAB_TAG_STYLE_KEY, { red: { label: " ", color: "#123abc" } }));
assert.ok(tabTagSettingProblem(TAB_TAG_STYLE_KEY, { red: { label: "Urgent\nNow", color: "#123abc" } }));
const checkTagText = (text: string) => check(text, (key) => key === TAB_TAG_STYLE_KEY,
  (_, value) => tabTagSettingProblem(TAB_TAG_STYLE_KEY, value as Record<string, unknown>)).problems;
const tagText = (label: string) => JSON.stringify({ [TAB_TAG_STYLE_KEY]: { red: { label, color: "#123abc" } } });
for (const separator of ["\u2028", "\u2029"]) {
  for (const label of [`${separator}Review`, `Re${separator}view`, `Review${separator}`, separator]) {
    assert.equal(tabTagLabelProblem(label), "Use a single-line tag name.");
    const raw = tagText(label);
    const escaped = raw.replaceAll(separator, `\\u${separator.charCodeAt(0).toString(16)}`);
    for (const draft of [raw, escaped]) {
      assert.equal(checkTagText(draft)[0]?.level, "error");
      assert.equal(checkTagText(draft)[0]?.message, "Use a single-line tag name.");
    }
  }
}
assert.equal(tabTagLabelProblem("  Ревью 🦊  "), null);
assert.deepEqual(checkTagText(tagText("  Ревью 🦊  ")), []);
assert.equal(tabTagSettingProblem(TAB_TAG_ASSIGNMENT_KEY, { "C:\\Worktree": "purple" }), null);
assert.ok(tabTagSettingProblem(TAB_TAG_ASSIGNMENT_KEY, { worktree: "purple" }));
assert.ok(tabTagSettingProblem(TAB_TAG_ASSIGNMENT_KEY, { "/worktree": "cyan" }));

const contextKey = "oxbow.diff.contextLines";
for (const value of [defaults[contextKey], "invalid", null]) {
  stored[contextKey] = value;
  changed({ payload: { key: contextKey, value, revision: ++revision } });
  // A null event may mean a text edit stored null, so let its reload finish.
  await Promise.resolve();
  assert.equal(prefs.get(contextKey), defaults[contextKey]);
  assert.equal(prefs.changed(contextKey), false);
  assert.equal(prefs.hasStored(contextKey), true);
  assert.equal(await prefs.reset(contextKey), true);
  assert.equal(prefs.hasStored(contextKey), false);
  assert.equal(Object.hasOwn(stored, contextKey), false);
}

const write = prefs.set(contextKey, 8);
assert.equal(prefs.hasStored(contextKey), false);
assert.equal(await write, true);
assert.equal(prefs.hasStored(contextKey), true);
fail = true;
const reset = prefs.reset(contextKey);
assert.equal(prefs.hasStored(contextKey), true);
assert.equal(await reset, false);
assert.equal(prefs.hasStored(contextKey), true);
assert.match(prefs.failure.error, /Disk full/);
fail = false;
assert.equal(await prefs.reset(contextKey), true);
assert.equal(prefs.hasStored(contextKey), false);
assert.equal(prefs.failure, null);

// A failed batch changes neither window. Retry repeats the whole group against the latest file.
const other = new Prefs();
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));
const tagKeys = [TAB_TAG_STYLE_KEY, TAB_TAG_COLOR_KEY] as const;
Object.assign(stored, { [TAB_TAG_STYLE_KEY]: null, [TAB_TAG_COLOR_KEY]: { red: "#102030" }, unknown: true });
revision++;
await Promise.all([prefs.reload(), other.reload()]);
fail = true;
assert.equal(await prefs.resetGroup(tagKeys), false);
assert.deepEqual(tagKeys.map((key) => prefs.hasStored(key)), [true, true]);
assert.deepEqual(tagKeys.map((key) => other.hasStored(key)), [true, true]);
assert.match(prefs.failure.error, /Disk full/);
fail = false;
await other.set(contextKey, 12);
assert.equal(await prefs.retry(), true);
assert.equal(resetRequests, 2);
assert.equal(prefs.failure, null);
assert.deepEqual(tagKeys.map((key) => prefs.hasStored(key)), [false, false]);
assert.deepEqual(tagKeys.map((key) => other.hasStored(key)), [false, false]);
assert.deepEqual(stored[TAB_TAG_ASSIGNMENT_KEY], { "/worktree": "blue" });
assert.equal(stored[contextKey], 12);
assert.equal(stored.unknown, true);

// A pending style edit runs before reset. A later assignment can save independently.
const styleGate = Promise.withResolvers<void>();
saving = styleGate.promise;
const style = prefs.saveRepositoryTabTagStyle("red", { label: "Pending", color: "#123abc" });
const clearStyles = prefs.resetGroup(tagKeys);
await drain();
assert.equal(resetRequests, 2);
saving = undefined;
await prefs.saveRepositoryTabTag("/repo", "green");
assert.equal(resetRequests, 2);
styleGate.resolve();
await Promise.all([style, clearStyles]);
assert.equal(resetRequests, 3);
assert.equal(Object.hasOwn(stored, TAB_TAG_STYLE_KEY), false);
assert.equal(prefs.repositoryTabTag("/repo"), "green");

// A late reset event or old write event can affect only keys it is still newer than.
const resetRevision = revision;
stored[TAB_TAG_STYLE_KEY] = { red: { label: "New", color: "#123abc" } };
changed({ payload: { key: TAB_TAG_STYLE_KEY, value: stored[TAB_TAG_STYLE_KEY], revision: ++revision } });
emit("settings-group-reset", { keys: tagKeys, revision: resetRevision });
changed({ payload: { key: TAB_TAG_COLOR_KEY, value: { red: "#abcdef" }, revision: resetRevision - 1 } });
assert.equal(other.repositoryTabTagStyle("red").label, "New");
assert.equal(other.hasStored(TAB_TAG_COLOR_KEY), false);

const reply = Promise.withResolvers<void>();
resetReply = reply.promise;
const resetWithLateReply = prefs.resetGroup(tagKeys);
await drain();
assert.equal(prefs.hasStored(TAB_TAG_STYLE_KEY), false);
const newerStyle = { red: { label: "After reset", color: "#123abc" } };
stored[TAB_TAG_STYLE_KEY] = newerStyle;
changed({ payload: { key: TAB_TAG_STYLE_KEY, value: newerStyle, revision: ++revision } });
reply.resolve();
assert.equal(await resetWithLateReply, true);
resetReply = undefined;
assert.equal(prefs.repositoryTabTagStyle("red").label, "After reset");

// A background image selection finishes both writes before the reset.
const imageGate = Promise.withResolvers<void>();
saving = imageGate.promise;
const image = prefs.saveBackgroundImage("/tmp/background.png");
const resetImage = prefs.resetGroup(backgroundKeys);
imageGate.resolve();
await Promise.all([image, resetImage]);
saving = undefined;
assert.ok(backgroundKeys.every((key) => !Object.hasOwn(stored, key)));
assert.ok(backgroundKeys.every((key) => !other.hasStored(key)));

// Exercise the real debounce and preview code without depending on wall-clock timing.
const sliderSource = fs.readFileSync(new URL("../src/lib/backgroundIntensity.svelte.ts", import.meta.url), "utf8");
const slider = compileModule(ts.transpile(sliderSource.slice(sliderSource.indexOf("export const")).replaceAll("export ", ""),
  { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "intensity.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
type Preview = { origin: string; sequence: number; value: number | null };
const previews: ((event: { payload: Preview }) => Promise<void>)[] = [];
function intensity(windowPrefs: typeof prefs) {
  const timers = new Set<() => void>();
  const controls = Function("$", "prefs", "emit", "listen", "setTimeout", "clearTimeout",
    `${slider}; return { backgroundIntensity, previewIntensity, discardIntensity, saveIntensity };`)(
    runtime, windowPrefs,
    async (_name: string, payload: Preview) => { for (const preview of previews) void preview({ payload }); },
    (_name: string, preview: typeof previews[number]) => { previews.push(preview); return Promise.resolve(); },
    (fn: () => void) => (timers.add(fn), fn), (fn: () => void) => timers.delete(fn),
  );
  return { ...controls, timers };
}
const localSlider = intensity(prefs);
const remoteSlider = intensity(other);
const intensityKey = backgroundKeys[2];
intensityWrites.length = 0;
await prefs.set(intensityKey, 40);
localSlider.previewIntensity(75);
await drain();
assert.equal(remoteSlider.backgroundIntensity.value, 75);
assert.equal(await prefs.resetGroup(backgroundKeys, localSlider.discardIntensity), true);
assert.equal(localSlider.timers.size, 0);
await localSlider.saveIntensity(); // Blur / close may still request a flush.
await drain();
assert.deepEqual(intensityWrites, [40]);
assert.equal(remoteSlider.backgroundIntensity.value, null);
assert.equal(other.get(intensityKey), 20);

// The confirmation sheet owns these errors and offers the next confirmation itself.
await prefs.set(contextKey, 8);
fail = true;
await assert.rejects(prefs.saveGroupReset([contextKey]), /Disk full/);
await assert.rejects(prefs.saveGroupReset(tagKeys), /Disk full/);
assert.equal(prefs.failure, null);
assert.equal(prefs.get(contextKey), 8);
assert.equal(prefs.repositoryTabTagStyle("red").label, "After reset");
fail = false;

const intensityGate = Promise.withResolvers<void>();
saving = intensityGate.promise;
localSlider.previewIntensity(80);
const inflight = localSlider.saveIntensity();
await drain();
const resetWhileSaving = prefs.resetGroup(backgroundKeys, localSlider.discardIntensity);
localSlider.previewIntensity(55);
const later = localSlider.saveIntensity();
assert.equal(localSlider.backgroundIntensity.value, 55);
intensityGate.resolve();
await Promise.all([inflight, resetWhileSaving, later]);
saving = undefined;
await drain();
assert.deepEqual(intensityWrites, [40, 80, 55]);
assert.equal(stored[intensityKey], 55);
assert.equal(other.get(intensityKey), 55);
assert.equal(remoteSlider.backgroundIntensity.value, null);

fail = true;
assert.equal(await prefs.resetGroup(backgroundKeys, localSlider.discardIntensity), false);
localSlider.previewIntensity(90);
fail = false;
assert.equal(await prefs.retry(), true);
await localSlider.saveIntensity();
assert.equal(localSlider.timers.size, 0);
assert.equal(Object.hasOwn(stored, intensityKey), false);
assert.equal(other.get(intensityKey), 20);

const rulesSlice = source
  .slice(source.indexOf("export const rules"), source.indexOf("/** The font stack for code"))
  .replaceAll("export ", "");
const realProblemOf = Function(
  "defaults",
  "NOTIFICATION_POSITIONS",
  "NOTIFICATION_STYLES",
  "THEMES",
  "TEXT_CONTRAST",
  "BRANCH_PALETTES",
  "TAB_TAG_COLOR_KEY",
  "TAB_TAG_STYLE_KEY",
  "TAB_TAG_ASSIGNMENT_KEY",
  "commandsProblem",
  "patternsProblem",
  "prefixesProblem",
  "tabTagSettingProblem",
  "shortcutsProblem",
  ts.transpile(rulesSlice, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }) + "\nreturn problemOf;",
)(
  defaults,
  NOTIFICATION_POSITIONS,
  NOTIFICATION_STYLES,
  THEMES,
  TEXT_CONTRAST,
  BRANCH_PALETTES,
  TAB_TAG_COLOR_KEY,
  TAB_TAG_STYLE_KEY,
  TAB_TAG_ASSIGNMENT_KEY,
  () => null,
  () => null,
  () => null,
  tabTagSettingProblem,
  () => null,
) as (key: string, value: unknown) => string | null;

assert.equal(Object.hasOwn(defaults, "oxbow.diff.panes"), false);
assert.equal(realProblemOf("oxbow.diff.panes", { fileListHidden: true, diffHidden: true }), null);

assert.equal(realProblemOf("oxbow.notifications.position", "topCenter"), null);
assert.match(realProblemOf("oxbow.notifications.position", "middle") ?? "", /Expected one of/);
assert.match(realProblemOf("oxbow.notifications.position", 123) ?? "", /Expected a string/);

assert.equal(realProblemOf("oxbow.notifications.style", "smoky"), null);
assert.match(realProblemOf("oxbow.notifications.style", "neon") ?? "", /Expected one of/);
assert.match(realProblemOf("oxbow.notifications.style", null) ?? "", /Expected a string/);

assert.equal(realProblemOf("oxbow.diff.boldFileNames", false), null);
assert.match(realProblemOf("oxbow.diff.boldFileNames", "yes") ?? "", /Expected true or false/);

const branchPalette = "oxbow.branchPalette";
const PalettePrefs = prefsClass(realProblemOf);
const palettePrefs = new PalettePrefs();
for (const removed of ["oxbow", "missing-palette"]) {
  stored[branchPalette] = removed;
  await palettePrefs.reload();
  assert.equal(palettePrefs.get(branchPalette), "mineral");
  assert.equal(stored[branchPalette], removed);
}
stored[branchPalette] = "winter";
await palettePrefs.reload();
assert.equal(palettePrefs.get(branchPalette), "winter");
delete stored[branchPalette];

const textContrast = "oxbow.theme.textContrast";
assert.equal(prefs.get(textContrast), 100);
for (const value of [100, 150, 200]) assert.equal(realProblemOf(textContrast, value), null);
for (const value of [99, 201, 125.5, "200"]) assert.ok(realProblemOf(textContrast, value));
assert.equal(await prefs.set(textContrast, 200), true);
assert.equal(stored[textContrast], 200);
await otherWindow.reload();
assert.equal(otherWindow.get(textContrast), 200);
await prefs.resetGroup(["oxbow.theme", "oxbow.theme.variant", textContrast]);
assert.equal(otherWindow.get(textContrast), 100);
assert.equal(Object.hasOwn(stored, textContrast), false);

assert.match(source, /if\s*\(!prefs\.loaded\s*\|\|\s*prefs\.unreadable\)\s*return;[\s\S]*?writeLookCache\(values\)/);
