// Exercise the actual preference store with Svelte's real derived values and effects.
import assert from "node:assert/strict";
import fs from "node:fs";
import ts from "typescript";
import { compileModule } from "svelte/compiler";
import { SvelteMap } from "svelte/reactivity";
import * as runtime from "svelte/internal/client";
import { check } from "../src/lib/jsonCheck.ts";
import { BRANCH_PALETTES, DEFAULT_BRANCH_PALETTE, branchBackdrop, branchPaletteById, branchVariables } from "../src/lib/branchPalettes.ts";
import { BRANCH_PREFIXES } from "../src/lib/branchPrefixes.ts";
import { NOTIFICATION_POSITIONS, NOTIFICATION_STYLES } from "../src/lib/notifications.ts";
import { isNewer, SaveQueue } from "../src/lib/settingSaves.ts";
import { REPOSITORY_TAB_TAGS, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, tabTagEntryProblem, tabTagLabelProblem, tabTagSettingProblem, type TabTagStyle } from "../src/lib/repositoryTabTags.ts";
import { DEFAULT_CODE_THEME_ID, PAIRED_THEME_IDS, RETIRED_THEME_IDS, TEXT_CONTRAST, sortedCodeThemes, themeById, themeVariables } from "../src/lib/themes.ts";
import { LOOK_KEYS } from "../src/lib/lookCache.ts";
import type { AllSettings } from "../src/lib/types.ts";

const backgroundKeys = ["oxbow.background.source", "oxbow.background.image", "oxbow.background.intensity"] as const;
const source = fs.readFileSync(new URL("../src/lib/prefs.svelte.ts", import.meta.url), "utf8");
const defaults = Function("DEFAULT_BRANCH_PALETTE", "BRANCH_PREFIXES", "TAB_TAG_ASSIGNMENT_KEY", "TAB_TAG_COLOR_KEY", "TAB_TAG_STYLE_KEY", "TEXT_CONTRAST", "DEFAULT_CODE_THEME_ID",
  ts.transpile(source.slice(source.indexOf("export const defaults"), source.indexOf("export type PrefKey")).replace("export const", "const")) + "return defaults;",
)(DEFAULT_BRANCH_PALETTE, BRANCH_PREFIXES, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, TEXT_CONTRAST, DEFAULT_CODE_THEME_ID) as Record<string, unknown>;
const isDefault = Function("defaults", ts.transpile(source.slice(source.indexOf("function isDefault"), source.indexOf("/** Read inside an effect that loads diffs"))) + "return isDefault;")(defaults);
const cls = source.slice(source.indexOf("const tabTagSaveKey"), source.indexOf("export const prefs"));
const compiled = compileModule(ts.transpile(cls, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "prefs.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
let revision = 0;
let stored: Record<string, unknown> = {};
type SettingChange = { key: string; value: unknown; revision: number };
type GroupReset = { keys: readonly string[]; revision: number };
type BatchChange = { changes: Record<string, unknown>; revision: number };
type SettingsEvent = SettingChange | GroupReset | BatchChange | AllSettings;
const listeners = new Map<string, ((event: { payload: SettingsEvent }) => void)[]>();
const emit = (name: string, payload: SettingsEvent) => {
  for (const listener of listeners.get(name) ?? []) listener({ payload });
};
const changed = ({ payload }: { payload: SettingChange }) => emit("settings-changed", payload);
let fail = false;
let failTheme: string | null = null;
let saving: Promise<void> | undefined;
let resetRequests = 0;
let resetReply: Promise<void> | undefined;
let readReply: Promise<void> | undefined;
let readProblem: string | null = null;
let settingsReads = 0;
const themeKey = "oxbow.theme";
const appearanceKey = "oxbow.appearance";
const themeBatches: BatchChange[] = [];
const intensityWrites: unknown[] = [];
const api = {
  allSettings: async () => {
    settingsReads++;
    const snapshot = { values: readProblem ? {} : { ...stored }, revision, problem: readProblem };
    if (readReply) await readReply;
    return snapshot;
  },
  setSetting: async (key: string, value: unknown) => {
    await saving;
    if (fail) throw new Error("Disk full");
    if (key === "oxbow.background.intensity") intensityWrites.push(value);
    if (value === null) delete stored[key]; else stored[key] = value;
    return ++revision;
  },
  setCodeTheme: async (id: string, look: "light" | "dark") => {
    await saving;
    if (fail || failTheme === id) throw new Error("Disk full");
    const changes = { [themeKey]: id === DEFAULT_CODE_THEME_ID ? null : id, [appearanceKey]: look };
    if (changes[themeKey] === null) delete stored[themeKey]; else stored[themeKey] = id;
    stored[appearanceKey] = look;
    const batch = { changes, revision: ++revision };
    themeBatches.push(batch);
    return batch;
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
const prefsClass = (validate: (key: string, value: unknown) => string | null) => Function("$", "api", "listen", "defaults", "SaveQueue", "isNewer", "SvelteMap", "problemOf", "isDefault", "REPOSITORY_TAB_TAGS", "TAB_TAG_ASSIGNMENT_KEY", "TAB_TAG_COLOR_KEY", "TAB_TAG_STYLE_KEY", "tabTagEntryProblem", "sortedCodeThemes", `${compiled}; return Prefs;`)(
  runtime, api, (name: string, callback: (event: { payload: SettingsEvent }) => void) => {
    listeners.set(name, [...listeners.get(name) ?? [], callback]);
    return Promise.resolve(() => {});
  }, defaults,
  SaveQueue, isNewer, SvelteMap, validate,
  isDefault,
  REPOSITORY_TAB_TAGS, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, tabTagEntryProblem, sortedCodeThemes,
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
  if (value === null) emit("settings-replaced", { revision: ++revision, values: { ...stored }, problem: null });
  else changed({ payload: { key: contextKey, value, revision: ++revision } });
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
const sliderSource = fs.readFileSync(new URL("../src/lib/settingSlider.svelte.ts", import.meta.url), "utf8");
const slider = compileModule(ts.transpile(sliderSource.slice(sliderSource.indexOf("export function")).replaceAll("export ", ""),
  { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "intensity.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
type Preview = { origin: string; sequence: number; value: number | null };
const previews = new Map<string, ((event: { payload: Preview }) => Promise<void>)[]>();
function sliderFor(windowPrefs: typeof prefs, key: string, min: number, max: number) {
  const timers = new Set<() => void>();
  const create = Function("$", "emit", "listen", "setTimeout", "clearTimeout", `${slider}; return createSettingSlider;`)(
    runtime,
    async (name: string, payload: Preview) => { for (const preview of previews.get(name) ?? []) void preview({ payload }); },
    (name: string, preview: (event: { payload: Preview }) => Promise<void>) => {
      previews.set(name, [...previews.get(name) ?? [], preview]);
      return Promise.resolve();
    },
    (fn: () => void) => (timers.add(fn), fn), (fn: () => void) => timers.delete(fn),
  );
  return { slider: create(key, { min, max }, (value: number) => windowPrefs.setSlider(key, value),
    (revision?: number) => windowPrefs.reloadSlider(key, revision)), timers };
}
function intensity(windowPrefs: typeof prefs) {
  const { slider, timers } = sliderFor(windowPrefs, backgroundKeys[2], 0, 100);
  return { backgroundIntensity: slider, previewIntensity: slider.input, discardIntensity: slider.discard, saveIntensity: slider.save, timers };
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
const { problemOf: realProblemOf, knownSetting } = Function(
  "defaults",
  "NOTIFICATION_POSITIONS",
  "NOTIFICATION_STYLES",
  "RETIRED_THEME_IDS",
  "PAIRED_THEME_IDS",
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
  ts.transpile(rulesSlice, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }) + "\nreturn { problemOf, knownSetting };",
)(
  defaults,
  NOTIFICATION_POSITIONS,
  NOTIFICATION_STYLES,
  RETIRED_THEME_IDS,
  PAIRED_THEME_IDS,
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
) as { problemOf: (key: string, value: unknown) => string | null; knownSetting: (key: string) => boolean };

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

const retiredVariant = "oxbow.theme.variant";
assert.equal(Object.hasOwn(defaults, retiredVariant), false);
for (const id of ["oxbow", "catppuccin", "dracula"]) {
  assert.equal(realProblemOf(themeKey, id), null);
  const oldSettings = check(JSON.stringify({ [themeKey]: id, [appearanceKey]: "dark" }), knownSetting, realProblemOf);
  assert.deepEqual(oldSettings.problems, []);
  assert.equal(themeById(id).id, DEFAULT_CODE_THEME_ID);
}
assert.equal(defaults[themeKey], DEFAULT_CODE_THEME_ID);
assert.equal(defaults[appearanceKey], "system");
assert.match(realProblemOf(themeKey, "typo") ?? "", /"github"/);
assert.doesNotMatch(realProblemOf(themeKey, "typo") ?? "", /"dracula"|"monokai"/);
const legacySettings = check(JSON.stringify({ [themeKey]: "dracula", [retiredVariant]: "dark", "oxbow.text.fontSize": 15 }),
  knownSetting, realProblemOf);
assert.deepEqual(legacySettings.problems, []);
assert.equal(realProblemOf(retiredVariant, "from an older version"), null);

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
const localContrast = sliderFor(prefs, textContrast, 100, 200);
const remoteContrast = sliderFor(otherWindow, textContrast, 100, 200);
localContrast.slider.input(165);
await drain();
assert.equal(localContrast.slider.value, 165);
assert.equal(remoteContrast.slider.value, 165);
assert.equal(stored[textContrast], 200, "preview is visible before saving");
await localContrast.slider.save();
await drain();
assert.equal(remoteContrast.slider.value, null);
assert.equal(otherWindow.get(textContrast), 165);
localContrast.slider.input(150);
await drain();
assert.equal(remoteContrast.slider.value, 150);
stored[retiredVariant] = null;
await prefs.reload();
assert.equal(prefs.hasStored(retiredVariant), true);
await prefs.resetGroup([themeKey, textContrast, retiredVariant], localContrast.slider.discard);
await localContrast.slider.save();
await drain();
assert.equal(localContrast.timers.size, 0);
assert.equal(remoteContrast.slider.value, null);
assert.equal(prefs.hasStored(retiredVariant), false);
assert.equal(otherWindow.get(textContrast), 100);
assert.equal(Object.hasOwn(stored, textContrast), false);

// Settings takes the response directly. Main and the second window take the same batch later.
const [settingsWindow, mainWindow, secondWindow] = Array.from({ length: 3 }, () => new PalettePrefs());
const windows = [settingsWindow, mainWindow, secondWindow];
await Promise.all(windows.map((window) => window.reload()));
fail = true;
assert.equal(await settingsWindow.set(appearanceKey, "dark"), false);
assert.equal(settingsWindow.failure.key, appearanceKey);
fail = false;
const lookOf = (window: typeof prefs) => [window.get(themeKey), window.get(appearanceKey)];
const seen = windows.map(() => [] as unknown[][]);
const stopWatching = runtime.effect_root(() => {
  windows.forEach((window, index) => runtime.user_effect(() => { seen[index].push(lookOf(window)); }));
});
runtime.flush();
assert.equal(await settingsWindow.setCodeTheme("github", "light"), true);
assert.equal(settingsWindow.failure, null);
runtime.flush();
assert.deepEqual(lookOf(settingsWindow), ["github", "light"]);
assert.deepEqual(lookOf(mainWindow), [DEFAULT_CODE_THEME_ID, "system"]);
emit("settings-batch-changed", themeBatches[0]);
runtime.flush();
for (const observed of seen) assert.deepEqual(observed, [[DEFAULT_CODE_THEME_ID, "system"], ["github", "light"]]);

fail = true;
assert.equal(await settingsWindow.setCodeTheme("nightowl", "dark"), false);
runtime.flush();
assert.equal(themeBatches.length, 1);
assert.match(settingsWindow.failure.error, /Disk full/);
for (const observed of seen) assert.equal(observed.length, 2);
fail = false;
assert.equal(await settingsWindow.retry(), true);
emit("settings-batch-changed", themeBatches[1]);
emit("settings-batch-changed", themeBatches[0]);
runtime.flush();
for (const observed of seen) assert.deepEqual(observed.at(-1), ["nightowl", "dark"]);
assert.equal(settingsWindow.failure, null);
stopWatching();

const themeGate = Promise.withResolvers<void>();
saving = themeGate.promise;
const contrastBefore = settingsWindow.set(textContrast, 145);
const earlierLook = settingsWindow.set(appearanceKey, "dark");
const picks = [settingsWindow.setCodeTheme("github", "light"), settingsWindow.setCodeTheme("noctis", "dark")];
const separateLook = settingsWindow.set(appearanceKey, "light");
await drain();
assert.equal(settingsWindow.saving, true);
assert.deepEqual(lookOf(mainWindow), ["nightowl", "dark"]);
assert.equal(themeBatches.length, 2);
themeGate.resolve();
assert.deepEqual(await Promise.all([contrastBefore, earlierLook, ...picks, separateLook]), [true, true, true, true, true]);
saving = undefined;
assert.deepEqual(themeBatches.slice(2).map(({ changes }) => changes), [
  { [themeKey]: "noctis", [appearanceKey]: "dark" },
]);
assert.deepEqual(lookOf(settingsWindow), ["noctis", "light"]);
changed({ payload: { key: appearanceKey, value: "light", revision } });
emit("settings-batch-changed", themeBatches[2]);
for (const window of windows) assert.deepEqual(lookOf(window), ["noctis", "light"]);

const resetGate = Promise.withResolvers<void>();
saving = resetGate.promise;
const contrast = settingsWindow.set(textContrast, 165);
const pickBeforeReset = settingsWindow.setCodeTheme("github", "dark");
await drain();
const resetTheme = settingsWindow.resetGroup([themeKey, textContrast, retiredVariant]);
await drain();
assert.equal(settingsWindow.get(textContrast), 165);
resetGate.resolve();
assert.deepEqual(await Promise.all([contrast, pickBeforeReset, resetTheme]), [true, true, true]);
saving = undefined;
// This batch can arrive after reset. Only its Appearance change still applies.
emit("settings-batch-changed", themeBatches[3]);
for (const window of windows) {
  assert.deepEqual(lookOf(window), [DEFAULT_CODE_THEME_ID, "dark"]);
  assert.equal(window.get(textContrast), 100);
}
assert.equal(Object.hasOwn(stored, themeKey), false);
assert.equal(Object.hasOwn(stored, textContrast), false);
assert.equal(stored[appearanceKey], "dark");

const callsBeforeReset = themeBatches.length;
const queued = settingsWindow.setCodeTheme("noctis", "light");
const resetQueued = settingsWindow.resetGroup([themeKey, textContrast, retiredVariant]);
assert.deepEqual(await Promise.all([queued, resetQueued]), [true, true]);
assert.equal(themeBatches.length, callsBeforeReset);
assert.deepEqual(lookOf(settingsWindow), [DEFAULT_CODE_THEME_ID, "dark"]);

// A one-key action separates choices. If the second choice fails, the first theme survives.
const callsBeforeBarrier = themeBatches.length;
const firstPair = settingsWindow.setCodeTheme("nightowl", "dark");
const appearanceBetween = settingsWindow.set(appearanceKey, "light");
const failedPair = settingsWindow.setCodeTheme("github", "dark");
await firstPair;
await appearanceBetween;
fail = true;
assert.equal(await failedPair, false);
fail = false;
assert.equal(themeBatches.length, callsBeforeBarrier + 1);
assert.deepEqual(lookOf(settingsWindow), ["nightowl", "light"]);

// An acknowledged pair and its duplicate event never revalidate unrelated cached preferences.
const commandsKey = "oxbow.commands";
stored[commandsKey] = [{ name: "Example" }];
let commandValidations = 0;
const CountingPrefs = prefsClass((key, value) => {
  if (key === commandsKey) commandValidations++;
  return realProblemOf(key, value);
});
const countingWindow = new CountingPrefs();
await drain();
const stopCounting = runtime.effect_root(() => runtime.user_effect(() => { countingWindow.get(commandsKey); }));
runtime.flush();
assert.equal(commandValidations, 1);
const pair = { changes: { [themeKey]: "github", [appearanceKey]: "dark" }, revision: ++revision };
Object.assign(stored, pair.changes);
emit("settings-batch-changed", pair);
emit("settings-batch-changed", pair);
runtime.flush();
assert.deepEqual(lookOf(countingWindow), ["github", "dark"]);
assert.equal(commandValidations, 1);
stored[commandsKey] = structuredClone(stored[commandsKey]);
await countingWindow.reload();
runtime.flush();
assert.equal(commandValidations, 1, "an identical JSON snapshot does not repeat command validation");
stopCounting();

// A snapshot captured before a notification cannot overwrite its newer per-key value.
delete stored[commandsKey];
const loadGate = Promise.withResolvers<void>();
readReply = loadGate.promise;
const oldLoad = countingWindow.reload();
readReply = undefined;
stored[appearanceKey] = "light";
changed({ payload: { key: appearanceKey, value: "light", revision: ++revision } });
loadGate.resolve();
await oldLoad;
assert.deepEqual(lookOf(countingWindow), ["github", "light"]);
assert.equal(countingWindow.hasStored(commandsKey), false);

// A batch from a repaired file restores settings that were lost when loading broken JSON.
readProblem = "Invalid settings JSON";
await Promise.all([settingsWindow.reload(), mainWindow.reload()]);
assert.equal(mainWindow.unreadable, readProblem);
readProblem = null;
Object.assign(stored, { [themeKey]: "nightowl", [appearanceKey]: "dark", [textContrast]: 175 });
assert.equal(await settingsWindow.setCodeTheme("nightowl", "dark"), true);
emit("settings-batch-changed", themeBatches.at(-1)!);
await drain();
for (const window of [settingsWindow, mainWindow]) {
  assert.equal(window.unreadable, null);
  assert.deepEqual(lookOf(window), ["nightowl", "dark"]);
  assert.equal(window.get(textContrast), 175);
}

// A read of the broken file can finish after a successful recovery notification.
const errorGate = Promise.withResolvers<void>();
readReply = errorGate.promise;
readProblem = "Invalid settings JSON";
const lateError = mainWindow.reload();
readReply = undefined;
readProblem = null;
assert.equal(await settingsWindow.setCodeTheme("github", "light"), true);
emit("settings-batch-changed", themeBatches.at(-1)!);
errorGate.resolve();
await lateError;
assert.equal(mainWindow.unreadable, null);
assert.deepEqual(lookOf(mainWindow), ["github", "light"]);
assert.equal(mainWindow.get(textContrast), 175);

// Recovery also works when an ordinary setting is saved first, with or without a later theme choice.
readProblem = "Invalid settings JSON";
await Promise.all([settingsWindow.reload(), mainWindow.reload()]);
assert.equal(mainWindow.get(textContrast), 100);
readProblem = null;
assert.equal(await settingsWindow.set(contextKey, 12), true);
changed({ payload: { key: contextKey, value: 12, revision } });
await drain();
for (const window of [settingsWindow, mainWindow]) {
  assert.equal(window.unreadable, null);
  assert.equal(window.get(contextKey), 12);
  assert.equal(window.get(textContrast), 175);
}


assert.equal(typeof settingsWindow.stepCodeTheme, "function", "a closed Theme field can apply a neighboring palette");
await settingsWindow.set(appearanceKey, "system");
const beforeSteps = themeBatches.length;
const stepGate = Promise.withResolvers<void>();
saving = stepGate.promise;
const firstStep = settingsWindow.stepCodeTheme("github", "light", 1);
await drain();
const nextStep = settingsWindow.stepCodeTheme("github", "light", 1);
assert.deepEqual(lookOf(settingsWindow), ["github", "system"]);
stepGate.resolve();
await Promise.all([firstStep, nextStep]);
saving = undefined;
assert.deepEqual(themeBatches.slice(beforeSteps).map(({ changes }) => changes), [
  { [themeKey]: "gruvbox", [appearanceKey]: "light" },
  { [themeKey]: null, [appearanceKey]: "light" },
]);
assert.deepEqual(lookOf(settingsWindow), [DEFAULT_CODE_THEME_ID, "light"]);

const beforeBounds = themeBatches.length;
assert.equal(settingsWindow.stepCodeTheme("unknown", "light", 1), undefined);
await settingsWindow.stepCodeTheme("atom-one", "dark", -1);
await settingsWindow.stepCodeTheme("winter-is-coming", "light", 1);
assert.equal(themeBatches.length, beforeBounds);

fail = true;
assert.equal(await settingsWindow.stepCodeTheme(DEFAULT_CODE_THEME_ID, "light", -1), false);
assert.deepEqual(lookOf(settingsWindow), [DEFAULT_CODE_THEME_ID, "light"]);
fail = false;
assert.equal(await settingsWindow.stepCodeTheme(DEFAULT_CODE_THEME_ID, "light", -1), true);
assert.deepEqual(lookOf(settingsWindow), ["gruvbox", "light"]);
assert.equal(await settingsWindow.stepCodeTheme("ayu", "dark", 1), true);
assert.deepEqual(lookOf(settingsWindow), [DEFAULT_CODE_THEME_ID, "dark"]);

// Non-UI keys keep presence and Restore defaults semantics without full PrefSlots.
stored = { [retiredVariant]: null };
const legacyWindow = new PalettePrefs();
await legacyWindow.reload();
assert.equal(legacyWindow.hasStored(retiredVariant), true);
assert.equal(legacyWindow.customized, false);
stored = { [retiredVariant]: "dark" };
await legacyWindow.reload();
assert.equal(legacyWindow.customized, true);
await legacyWindow.resetGroup([themeKey, textContrast, retiredVariant]);
assert.equal(legacyWindow.customized, false);
assert.equal(legacyWindow.hasStored(retiredVariant), false);

const lookSource = source.slice(source.indexOf("let cachedLook"), source.indexOf("/** A signature"));
const compiledLook = compileModule(ts.transpile(lookSource.replace(/^export /gm, ""),
  { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "look.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
stored = { [themeKey]: "github" };
const lookGate = Promise.withResolvers<void>();
readReply = lookGate.promise;
const lookWindow = new PalettePrefs();
const lookReload = lookWindow.reload();
readReply = undefined;
let changeSystem!: (event: { matches: boolean }) => void;
let paletteCalculations = 0;
let branchCalculations = 0;
const styles = new Map<string, string>();
const mutations: string[] = [];
const root = { dataset: {} as Record<string, string>, style: {
  getPropertyValue: (key: string) => styles.get(key) ?? "",
  setProperty: (key: string, value: string) => { mutations.push(key); styles.set(key, value); },
  removeProperty: (key: string) => { mutations.push(key); styles.delete(key); },
} };
const preview = { get value() { return null; } };
const frames = new Map<number, () => void>();
let nextFrame = 0;
const view = Function("$", "prefs", "defaults", "document", "matchMedia", "themeById", "themeVariables", "branchBackdrop",
  "branchPaletteById", "branchVariables", "fontStack", "LOOK_KEYS", "TEXT_CONTRAST", "readLookCache", "writeLookCache", "problemOf", "createSettingSlider",
  "requestAnimationFrame", "cancelAnimationFrame",
  `${compiledLook}; return { effectiveLook, effectiveCodeTheme, followLook, windowPhoto };`)(
  runtime, lookWindow, defaults, { documentElement: root }, () => ({ matches: true, addEventListener: (_: string, callback: typeof changeSystem) => { changeSystem = callback; } }),
  themeById, (...args: Parameters<typeof themeVariables>) => { paletteCalculations++; return themeVariables(...args); },
  branchBackdrop, branchPaletteById, (...args: Parameters<typeof branchVariables>) => { branchCalculations++; return branchVariables(...args); },
  (value: string) => value, LOOK_KEYS, TEXT_CONTRAST,
  () => ({ [themeKey]: "github" }), () => {}, realProblemOf, () => preview,
  (callback: () => void) => { frames.set(++nextFrame, callback); return nextFrame; }, (id: number) => frames.delete(id),
);
assert.equal(view.effectiveLook(), "dark", "System can resolve before followLook initializes the page");
view.followLook(true);
assert.equal(root.dataset.theme, "dark");
assert.equal(view.effectiveCodeTheme(), themeById("github"));
runtime.flush();
const startupWrites = mutations.length;
assert.equal(new Set(mutations).size, startupWrites, "initial effects do not rewrite the cached frame");
assert.deepEqual([paletteCalculations, branchCalculations], [1, 1]);
lookGate.resolve();
await lookReload;
await drain();
runtime.flush();
assert.equal(mutations.length, startupWrites, "the matching disk snapshot does not rewrite CSS");
assert.deepEqual([paletteCalculations, branchCalculations], [1, 1]);
changeSystem({ matches: false });
runtime.flush();
assert.equal(root.dataset.theme, "light");
const lightWrites = mutations.length;
await lookWindow.set(appearanceKey, "light");
runtime.flush();
assert.equal(root.dataset.theme, "light");
assert.equal(mutations.length, lightWrites);
assert.deepEqual([paletteCalculations, branchCalculations], [2, 2]);
await lookWindow.set(textContrast, 165);
runtime.flush();
assert.deepEqual(mutations.slice(lightWrites), ["--code-contrast"]);
assert.deepEqual([paletteCalculations, branchCalculations], [2, 2]);

const originalGraph = styles.get("--graph-bg");
assert.equal(originalGraph, styles.get("--theme-sidebar"));
await lookWindow.set(themeKey, "gruvbox");
runtime.flush();
const themedGraph = styles.get("--graph-bg");
assert.notEqual(themedGraph, originalGraph);
assert.equal(themedGraph, styles.get("--theme-sidebar"));
const previousLane = styles.get("--lane-0");
await lookWindow.set(branchPalette, "paper");
runtime.flush();
assert.equal(styles.get("--graph-bg"), themedGraph);
assert.notEqual(styles.get("--lane-0"), previousLane);

const beforeFrames = branchCalculations;
view.windowPhoto.opacity = 0.1;
runtime.flush();
assert.equal(branchCalculations, beforeFrames + 1, "enabling the photo applies graph colors synchronously");
assert.equal(frames.size, 0);
view.windowPhoto.opacity = 0.15;
runtime.flush();
view.windowPhoto.opacity = 0.2;
runtime.flush();
assert.equal(frames.size, 1, "photo drags coalesce into the next animation frame");
assert.equal(branchCalculations, beforeFrames + 1);
const [renderFrame] = frames.values();
frames.clear();
renderFrame();
assert.equal(branchCalculations, beforeFrames + 2);

view.windowPhoto.opacity = 0.25;
runtime.flush();
assert.equal(frames.size, 1);
await lookWindow.set(themeKey, "winter-is-coming");
runtime.flush();
assert.equal(frames.size, 0, "a theme switch cancels the queued intensity update");
assert.equal(branchCalculations, beforeFrames + 3);
assert.equal(styles.get("--graph-bg"), styles.get("--theme-sidebar"));

await lookWindow.set(appearanceKey, "dark");
runtime.flush();
assert.equal(frames.size, 0);
assert.equal(branchCalculations, beforeFrames + 4, "Appearance updates the graph in the same frame");
assert.equal(root.dataset.theme, "dark");
assert.equal(styles.get("--graph-bg"), styles.get("--theme-sidebar"));

await lookWindow.set(branchPalette, "mineral");
runtime.flush();
assert.equal(frames.size, 0);
assert.equal(branchCalculations, beforeFrames + 5, "a branch palette change updates immediately");

view.windowPhoto.opacity = 0;
runtime.flush();
assert.equal(branchCalculations, beforeFrames + 6, "removing the photo restores the solid graph synchronously");

styles.clear();
view.followLook();
runtime.flush();
assert.equal(styles.has("--graph-bg"), false, "windows without a graph apply no branch variables");
assert.equal(branchCalculations, beforeFrames + 6);

const newerLook = Promise.withResolvers<void>();
saving = newerLook.promise;
failTheme = "github";
const obsolete = settingsWindow.setCodeTheme("github", "dark");
await drain();
const current = settingsWindow.setCodeTheme("nightowl", "light");
newerLook.resolve();
assert.deepEqual(await Promise.all([obsolete, current]), [true, true]);
saving = undefined;
failTheme = null;
assert.deepEqual(lookOf(settingsWindow), ["nightowl", "light"]);
assert.equal(settingsWindow.failure, null);

// A separate appearance write keeps the theme choice, including its failure and retry.
const themeFailure = Promise.withResolvers<void>();
saving = themeFailure.promise;
failTheme = "github";
const failedTheme = settingsWindow.setCodeTheme("github", "light");
await drain();
const changedAppearance = settingsWindow.set(appearanceKey, "dark");
themeFailure.resolve();
assert.deepEqual(await Promise.all([failedTheme, changedAppearance]), [false, true]);
saving = undefined;
failTheme = null;
assert.equal(settingsWindow.failure.key, themeKey);
assert.deepEqual(lookOf(settingsWindow), ["nightowl", "dark"]);
assert.equal(await settingsWindow.retry(), true);
assert.deepEqual(lookOf(settingsWindow), ["github", "dark"]);
assert.equal(settingsWindow.failure, null);

// System still makes a pending pair's failure obsolete.
const systemFailure = Promise.withResolvers<void>();
saving = systemFailure.promise;
failTheme = "nightowl";
const rejectedPair = settingsWindow.setCodeTheme("nightowl", "light");
await drain();
const system = settingsWindow.set(appearanceKey, "system");
systemFailure.resolve();
assert.deepEqual(await Promise.all([rejectedPair, system]), [true, true]);
saving = undefined;
failTheme = null;
assert.deepEqual(lookOf(settingsWindow), ["github", "system"]);
assert.equal(settingsWindow.failure, null);

// An appearance barrier must not hide a genuine newer theme choice from the previous request.
const secondThemeGate = Promise.withResolvers<void>();
saving = secondThemeGate.promise;
failTheme = "noctis";
const firstTheme = settingsWindow.setCodeTheme("noctis", "light");
const interleavedMode = settingsWindow.set(appearanceKey, "dark");
const newerTheme = settingsWindow.setCodeTheme("nightowl", "dark");
secondThemeGate.resolve();
assert.deepEqual(await Promise.all([firstTheme, interleavedMode, newerTheme]), [true, true, true]);
saving = undefined;
failTheme = null;
assert.deepEqual(lookOf(settingsWindow), ["nightowl", "dark"]);
assert.equal(settingsWindow.failure, null);

const sliderRevision = ++revision;
stored[intensityKey] = 60;
changed({ payload: { key: intensityKey, value: 60, revision: sliderRevision } });
const readsBefore = settingsReads;
await other.reloadSlider(intensityKey, sliderRevision);
assert.equal(settingsReads, readsBefore);
assert.equal(other.get(intensityKey), 60);
