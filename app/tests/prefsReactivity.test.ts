// Exercise the actual preference store with Svelte's real derived values and effects.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import * as runtime from "svelte/internal/client";
import { ABSTRACT_PRESETS, isLegacyBackgroundSource } from "../src/lib/abstractBackgrounds.ts";
import { check } from "../src/lib/jsonCheck.ts";
import { BRANCH_PALETTES, DEFAULT_BRANCH_PALETTE, branchBackdrop, branchPaletteById, branchVariables } from "../src/lib/branchPalettes.ts";
import { BRANCH_PREFIXES } from "../src/lib/branchPrefixes.ts";
import { NOTIFICATION_POSITIONS, NOTIFICATION_STYLES } from "../src/lib/notifications.ts";
import { isNewer, SaveQueue } from "../src/lib/settingSaves.ts";
import { REPOSITORY_TAB_TAGS, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, tabTagEntryProblem, tabTagLabelProblem, tabTagSettingProblem, type TabTagStyle } from "../src/lib/repositoryTabTags.ts";
import { codeThemeSetting, defaultCodeTheme, resolveCodeTheme, sortedCodeThemes, themeVariables } from "../src/lib/themes.ts";
import { createThemeCatalog, renderKey, type ThemeCatalog, type ThemePayload, type ThemeEntry } from "../src/lib/themeCatalog.ts";
import { createSyntaxWorker } from "../src/lib/codeSyntaxWorker.ts";
import { LOOK_KEYS, THEME_SLOTS, type CachedTheme } from "../src/lib/lookCache.ts";
import type { AllSettings } from "../src/lib/types.ts";

const backgroundKeys = ["oxbow.background.source", "oxbow.background.image", "oxbow.background.intensity", "oxbow.background.sidebarTransparency", "oxbow.background.tagEcho"] as const;
const source = fs.readFileSync(new URL("../src/lib/prefs.svelte.ts", import.meta.url), "utf8");
const defaults = Function("DEFAULT_BRANCH_PALETTE", "BRANCH_PREFIXES", "TAB_TAG_ASSIGNMENT_KEY", "TAB_TAG_COLOR_KEY", "TAB_TAG_STYLE_KEY", "defaultCodeTheme",
  ts.transpile(source.slice(source.indexOf("export const defaults"), source.indexOf("export type PrefKey")).replace("export const", "const")) + "return defaults;",
)(DEFAULT_BRANCH_PALETTE, BRANCH_PREFIXES, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, defaultCodeTheme) as Record<string, unknown>;
const isDefault = Function("defaults", ts.transpile(source.slice(source.indexOf("function isDefault"), source.indexOf("/** Read inside an effect that loads diffs"))) + "return isDefault;")(defaults);
const cls = source.slice(source.indexOf("const tabTagSaveKey"), source.indexOf("export const prefs"));
const compiled = compileModule(ts.transpile(cls, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "prefs.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
let revision = 0;
let rulesRevision = 0;
let stored: Record<string, unknown> = {};
type SettingChange = { key: string; value: unknown; revision: number };
type GroupReset = { keys: readonly string[]; revision: number };
type SettingsEvent = SettingChange | GroupReset | AllSettings;
const listeners = new Map<string, ((event: { payload: SettingsEvent }) => void)[]>();
const emit = (name: string, payload: SettingsEvent) => {
  for (const listener of listeners.get(name) ?? []) listener({ payload });
};
const changed = ({ payload }: { payload: SettingChange }) => emit("settings-changed", payload);
let fail = false;
let saving: Promise<void> | undefined;
let resetRequests = 0;
let resetReply: Promise<void> | undefined;
let readReply: Promise<void> | undefined;
let readProblem: string | null = null;
let settingsReads = 0;
const themeKey = "oxbow.theme.manual";
const detectKey = "oxbow.theme.detectSystem";
const lightKey = "oxbow.theme.light";
const darkKey = "oxbow.theme.dark";
const intensityWrites: unknown[] = [];
const api = {
  allSettings: async () => {
    settingsReads++;
    const snapshot = { values: readProblem ? {} : { ...stored }, revision, problem: readProblem };
    if (readReply) await readReply;
    return snapshot;
  },
  setSetting: async (key: string, value: unknown, _expected?: { revision: number; patterns: unknown }) => {
    await saving;
    if (fail) throw new Error("Disk full");
    if (key === "oxbow.background.intensity") intensityWrites.push(value);
    if (value === null) delete stored[key]; else stored[key] = value;
    if (key === "oxbow.commit.checkSecrets" || key === "oxbow.secrets.patterns") rulesRevision++;
    return { revision: ++revision, secretRulesRevision: rulesRevision, secretPatternsProblem: null };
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
const storeSource = fs.readFileSync(new URL("../src/lib/themeStore.svelte.ts", import.meta.url), "utf8");
const storeModule = storeSource.slice(storeSource.indexOf("export class ThemeStore"), storeSource.indexOf("export const themeStore"));
const storeJS = compileModule(ts.transpile(storeModule.replace("export class", "class"),
  { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "store.svelte.js", generate: "client" }).js.code
  .replace(/^import .*$/gm, "");
let snapshot: ThemeCatalog = { generation: 0, installed: [] };
let readCatalog = async () => snapshot;
let readPayload = async (_id: string, _revision: string): Promise<ThemePayload | null> => { throw Error("Unexpected payload"); };
const subscriptions: ((event: { payload: number }) => void)[] = [];
const installedKeys: string[] = [];
const worker = createSyntaxWorker();
const ThemeStore = Function("$", "api", "listen", "createThemeCatalog", "renderKey", "codeSyntaxWorker", "resolveCodeTheme", "sortedCodeThemes",
  storeJS + ";return ThemeStore;")(runtime, {
    themeCatalog: () => readCatalog(), themePayload: (id: string, revision: string) => readPayload(id, revision),
  }, async (_name: string, receive: typeof subscriptions[number]) => { subscriptions.push(receive); }, createThemeCatalog, renderKey, {
    setTheme(value: Parameters<typeof worker.setTheme>[0]) {
      worker.setTheme(value);
      installedKeys.push(typeof value === "string" ? value : value.key);
    },
  }, resolveCodeTheme, sortedCodeThemes);
const themeStore = new ThemeStore();
await themeStore.start();
const prefsClass = (validate: (key: string, value: unknown) => string | null) => Function("$", "api", "listen", "defaults", "SaveQueue", "isNewer", "SvelteMap", "problemOf", "isDefault", "REPOSITORY_TAB_TAGS", "TAB_TAG_ASSIGNMENT_KEY", "TAB_TAG_COLOR_KEY", "TAB_TAG_STYLE_KEY", "tabTagEntryProblem", "themeStore", `${compiled}; return Prefs;`)(
  runtime, api, (name: string, callback: (event: { payload: SettingsEvent }) => void) => {
    listeners.set(name, [...listeners.get(name) ?? [], callback]);
    return Promise.resolve(() => {});
  }, defaults,
  SaveQueue, isNewer, SvelteMap, validate,
  isDefault,
  REPOSITORY_TAB_TAGS, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, tabTagEntryProblem, themeStore,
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

const hintsKey = "oxbow.windows.tabShortcutHints";
assert.equal(defaults[hintsKey], "compact");
assert.equal(await prefs.set(hintsKey, "hold"), true);
await reopenedWindow.reload();
assert.equal(reopenedWindow.get(hintsKey), "hold");
assert.equal(await prefs.reset(hintsKey), true);
assert.equal(prefs.get(hintsKey), "compact");

const editorButtonKey = "oxbow.windows.showOpenInEditor";
assert.equal(defaults[editorButtonKey], false, "the editor button is opt-in");
assert.equal(await prefs.set(editorButtonKey, true), true);
assert.equal(stored[editorButtonKey], true);
assert.equal(await prefs.reset(editorButtonKey), true);
assert.equal(prefs.get(editorButtonKey), false);
assert.equal(Object.hasOwn(stored, editorButtonKey), false);

const indicatorsKey = "oxbow.diff.renderIndicators";
assert.equal(defaults[indicatorsKey], true);
assert.equal(await prefs.set(indicatorsKey, false), true);
assert.equal(stored[indicatorsKey], false);
await reopenedWindow.reload();
assert.equal(reopenedWindow.get(indicatorsKey), false);
assert.equal(await prefs.reset(indicatorsKey), true);
assert.equal(prefs.get(indicatorsKey), true);
assert.equal(Object.hasOwn(stored, indicatorsKey), false);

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
  "ABSTRACT_PRESETS",
  "isLegacyBackgroundSource",
  "NOTIFICATION_POSITIONS",
  "NOTIFICATION_STYLES",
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
  ABSTRACT_PRESETS,
  isLegacyBackgroundSource,
  NOTIFICATION_POSITIONS,
  NOTIFICATION_STYLES,
  BRANCH_PALETTES,
  TAB_TAG_COLOR_KEY,
  TAB_TAG_STYLE_KEY,
  TAB_TAG_ASSIGNMENT_KEY,
  () => null,
  Function(ts.transpile(source.slice(source.indexOf("function patternsProblem"), source.indexOf("function shortcutsProblem"))) + "return patternsProblem;")(),
  () => null,
  tabTagSettingProblem,
  () => null,
) as { problemOf: (key: string, value: unknown) => string | null; knownSetting: (key: string) => boolean };

assert.equal(realProblemOf(hintsKey, "hold"), null);
assert.equal(realProblemOf(hintsKey, "compact"), null);
assert.match(realProblemOf(hintsKey, "always") ?? "", /Expected one of/);

assert.equal(Object.hasOwn(defaults, "oxbow.diff.ignoreWhitespace"), false);
assert.equal(realProblemOf("oxbow.diff.ignoreWhitespace", true), null);
assert.equal(Object.hasOwn(defaults, "oxbow.diff.panes"), false);
assert.equal(realProblemOf("oxbow.diff.panes", { fileListHidden: true, diffHidden: true }), null);

assert.equal(realProblemOf("oxbow.background.source", "horizon"), null);
assert.equal(realProblemOf("oxbow.background.source", "spring"), null, "legacy seasonal background IDs remain valid");
assert.match(realProblemOf("oxbow.background.source", "neon-clouds") ?? "", /Expected one of/);
assert.equal(realProblemOf("oxbow.background.sidebarTransparency", 70), null);
assert.match(realProblemOf("oxbow.background.sidebarTransparency", 101) ?? "", /Expected a number from 0 to 100/);

assert.equal(realProblemOf("oxbow.notifications.position", "topCenter"), null);
assert.match(realProblemOf("oxbow.notifications.position", "middle") ?? "", /Expected one of/);
assert.match(realProblemOf("oxbow.notifications.position", 123) ?? "", /Expected a string/);

assert.equal(realProblemOf("oxbow.notifications.style", "smoky"), null);
assert.match(realProblemOf("oxbow.notifications.style", "neon") ?? "", /Expected one of/);
assert.match(realProblemOf("oxbow.notifications.style", null) ?? "", /Expected a string/);

assert.equal(realProblemOf(indicatorsKey, false), null);
assert.match(realProblemOf(indicatorsKey, "false") ?? "", /Expected true or false/);
assert.equal(realProblemOf("oxbow.diff.boldFileNames", false), null);
assert.match(realProblemOf("oxbow.diff.boldFileNames", "yes") ?? "", /Expected true or false/);

const retiredVariant = "oxbow.theme.variant";
assert.equal(Object.hasOwn(defaults, retiredVariant), false);
assert.deepEqual(check(JSON.stringify({ "oxbow.theme": "dracula", "oxbow.appearance": "dark", [retiredVariant]: "dark" }),
  knownSetting, realProblemOf).problems, []);
assert.equal(defaults[themeKey], defaultCodeTheme("dark"));
assert.equal(defaults[detectKey], true);
assert.equal(realProblemOf(darkKey, "removed-theme"), null, "an older theme ID can remain on disk");
assert.match(realProblemOf(lightKey, true) ?? "", /Expected a string/);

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

const retiredContrast = "oxbow.theme.textContrast";
const retiredContrastSettings = check(JSON.stringify({ "oxbow.theme": "ayu", [retiredContrast]: 175 }), knownSetting, realProblemOf);
assert.deepEqual(retiredContrastSettings.problems, []);
assert.equal(Object.hasOwn(defaults, retiredContrast), false);
const themeGroup = [detectKey, themeKey, lightKey, darkKey, retiredContrast, retiredVariant];
stored[retiredContrast] = 175;
await prefs.reload();
assert.equal(prefs.hasStored(retiredContrast), true);
await prefs.resetGroup(themeGroup);
assert.equal(Object.hasOwn(stored, retiredContrast), false);

const [settingsWindow, mainWindow, secondWindow] = Array.from({ length: 3 }, () => new PalettePrefs());
const windows = [settingsWindow, mainWindow, secondWindow];
const saved = (key: string) => changed({ payload: { key, value: stored[key] ?? null, revision } });
await Promise.all(windows.map(window => window.reload()));
await settingsWindow.set(lightKey, "github/dark");
const earlier = revision;
saved(lightKey);
fail = true;
assert.equal(await settingsWindow.set(darkKey, "ayu/light"), false);
assert.equal(settingsWindow.get(darkKey), defaultCodeTheme("dark"));
assert.equal(settingsWindow.failure.key, darkKey);
fail = false;
assert.equal(await settingsWindow.retry(), true);
saved(darkKey);
changed({ payload: { key: darkKey, value: "github/dark", revision: earlier } });
await settingsWindow.set(themeKey, "noctis/dark");
saved(themeKey);
for (const window of windows) {
  assert.deepEqual([window.get(lightKey), window.get(darkKey), window.get(themeKey), window.get(detectKey)],
    ["github/dark", "ayu/light", "noctis/dark", true]);
}

const resetGate = Promise.withResolvers<void>();
saving = resetGate.promise;
const pickBeforeReset = settingsWindow.set(darkKey, "github/dark");
await drain();
const resetTheme = settingsWindow.resetGroup(themeGroup);
resetGate.resolve();
assert.deepEqual(await Promise.all([pickBeforeReset, resetTheme]), [true, true]);
saving = undefined;
changed({ payload: { key: darkKey, value: "github/dark", revision: revision - 1 } });
for (const window of windows) assert.equal(window.get(darkKey), defaultCodeTheme("dark"));
for (const key of themeGroup) assert.equal(Object.hasOwn(stored, key), false);

// A theme update and its duplicate event never revalidate unrelated cached preferences.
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
const selection = { key: darkKey, value: "github/dark", revision: ++revision };
stored[darkKey] = selection.value;
changed({ payload: selection });
changed({ payload: selection });
runtime.flush();
assert.equal(countingWindow.get(darkKey), "github/dark");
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
stored[detectKey] = false;
changed({ payload: { key: detectKey, value: false, revision: ++revision } });
loadGate.resolve();
await oldLoad;
assert.equal(countingWindow.get(darkKey), "github/dark");
assert.equal(countingWindow.get(detectKey), false);
assert.equal(countingWindow.hasStored(commandsKey), false);

// A settings change from a repaired file restores settings that were lost when loading broken JSON.
readProblem = "Invalid settings JSON";
await Promise.all([settingsWindow.reload(), mainWindow.reload()]);
assert.equal(mainWindow.unreadable, readProblem);
readProblem = null;
const fontSizeKey = "oxbow.text.fontSize";
Object.assign(stored, { [themeKey]: "nightowl/dark", [detectKey]: false, [fontSizeKey]: 17 });
assert.equal(await settingsWindow.set(themeKey, "nightowl/dark"), true);
saved(themeKey);
await drain();
for (const window of [settingsWindow, mainWindow]) {
  assert.equal(window.unreadable, null);
  assert.equal(window.get(themeKey), "nightowl/dark");
  assert.equal(window.get(fontSizeKey), 17);
}

// A read of the broken file can finish after a successful recovery notification.
const errorGate = Promise.withResolvers<void>();
readReply = errorGate.promise;
readProblem = "Invalid settings JSON";
const lateError = mainWindow.reload();
readReply = undefined;
readProblem = null;
assert.equal(await settingsWindow.set(themeKey, "github/light"), true);
saved(themeKey);
errorGate.resolve();
await lateError;
assert.equal(mainWindow.unreadable, null);
assert.equal(mainWindow.get(themeKey), "github/light");
assert.equal(mainWindow.get(fontSizeKey), 17);

// Recovery also works when an ordinary setting is saved first, with or without a later theme choice.
readProblem = "Invalid settings JSON";
await Promise.all([settingsWindow.reload(), mainWindow.reload()]);
assert.equal(mainWindow.get(fontSizeKey), 12);
readProblem = null;
assert.equal(await settingsWindow.set(contextKey, 12), true);
changed({ payload: { key: contextKey, value: 12, revision } });
await drain();
for (const window of [settingsWindow, mainWindow]) {
  assert.equal(window.unreadable, null);
  assert.equal(window.get(contextKey), 12);
  assert.equal(window.get(fontSizeKey), 17);
}


// Non-UI keys keep presence and Restore defaults semantics without full PrefSlots.
stored = { [retiredVariant]: null };
const legacyWindow = new PalettePrefs();
await legacyWindow.reload();
assert.equal(legacyWindow.hasStored(retiredVariant), true);
assert.equal(legacyWindow.customized, false);
stored = { [retiredVariant]: "dark" };
await legacyWindow.reload();
assert.equal(legacyWindow.customized, true);
await legacyWindow.resetGroup(themeGroup);
assert.equal(legacyWindow.customized, false);
assert.equal(legacyWindow.hasStored(retiredVariant), false);

const lookSource = source.slice(source.indexOf("let cachedLook"), source.indexOf("/** A signature"));
const compiledLook = compileModule(ts.transpile(lookSource.replace(/^export /gm, ""),
  { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }), { filename: "look.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
stored = { [lightKey]: "github/light", [darkKey]: "github/dark", [themeKey]: "github/light" };
const lookGate = Promise.withResolvers<void>();
readReply = lookGate.promise;
const lookWindow = new PalettePrefs();
const lookReload = lookWindow.reload();
readReply = undefined;
let systemChanged!: (event: { matches: boolean }) => void;
const systemMatch = { matches: true, addEventListener: (_: string, callback: typeof systemChanged) => { systemChanged = callback; } };
const changeSystem = (event: { matches: boolean }) => {
  systemMatch.matches = event.matches;
  systemChanged(event);
};
let paletteCalculations = 0;
let branchCalculations = 0;
let cacheWrites = 0;
const styles = new Map<string, string>();
const mutations: string[] = [];
const themeReads: string[] = [];
const root = { dataset: {} as Record<string, string>, style: {
  getPropertyValue: (key: string) => {
    if (key.startsWith("--theme-")) themeReads.push(key);
    return styles.get(key) ?? "";
  },
  setProperty: (key: string, value: string) => { mutations.push(key); styles.set(key, value); },
  removeProperty: (key: string) => { mutations.push(key); styles.delete(key); },
} };
const frames = new Map<number, () => void>();
let nextFrame = 0;
const createView = Function("$", "prefs", "defaults", "document", "matchMedia", "resolveCodeTheme", "codeThemeSetting", "sortedCodeThemes", "themeVariables", "branchBackdrop",
  "branchPaletteById", "branchVariables", "fontStack", "LOOK_KEYS", "readLookCache", "writeLookCache", "problemOf", "untrack", "SvelteSet",
  "requestAnimationFrame", "cancelAnimationFrame", "themeStore", "THEME_SLOTS",
  `${compiledLook}; return { effectiveLook, effectiveCodeTheme, followLook, windowPhoto, watchCodeTheme, activeCodeThemeSetting, stepCodeTheme, diffSyntaxTheme };`);
const mountView = (prefs: typeof lookWindow, store: typeof themeStore, media: typeof systemMatch, cache: CachedTheme[] = []) => createView(
  runtime, prefs, defaults, { documentElement: root }, () => media,
  resolveCodeTheme, codeThemeSetting, sortedCodeThemes, (...args: Parameters<typeof themeVariables>) => { paletteCalculations++; return themeVariables(...args); },
  branchBackdrop, branchPaletteById, (...args: Parameters<typeof branchVariables>) => { branchCalculations++; return branchVariables(...args); },
  (value: string) => value, LOOK_KEYS,
  (_validate: unknown, _storage: unknown, themes: CachedTheme[]) => { themes.push(...cache); return { ...stored }; }, () => { cacheWrites++; }, realProblemOf, runtime.untrack, SvelteSet,
  (callback: () => void) => { frames.set(++nextFrame, callback); return nextFrame; }, (id: number) => frames.delete(id), store, THEME_SLOTS,
);
const view = mountView(lookWindow, themeStore, systemMatch);
assert.equal(view.effectiveLook(), "dark", "System can resolve before followLook initializes the page");
view.followLook(true);
assert.equal(root.dataset.theme, "dark");
assert.equal(view.effectiveCodeTheme(), resolveCodeTheme("github/dark", "dark"));
runtime.flush();
const startupWrites = mutations.length;
assert.equal(new Set(mutations).size, startupWrites, "initial effects do not rewrite the cached frame");
assert.deepEqual(themeReads, [], "the first theme uses its snapshot without reading inline CSS");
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
await lookWindow.set(detectKey, false);
runtime.flush();
assert.equal(root.dataset.theme, "light");
assert.equal(mutations.length, lightWrites);
assert.deepEqual([paletteCalculations, branchCalculations], [2, 2]);
stored[retiredContrast] = 165;
await lookWindow.reload();
runtime.flush();
assert.equal(mutations.length, lightWrites, "legacy contrast has no effect on theme styles");
assert.deepEqual([paletteCalculations, branchCalculations], [2, 2]);

const originalGraph = styles.get("--graph-bg");
assert.equal(originalGraph, styles.get("--theme-sidebar"));
assert.equal(styles.get("--theme-tab-active-border"), "#FD8C73");
await lookWindow.set(themeKey, "quiet-light/light");
runtime.flush();
assert.equal(styles.has("--theme-tab-active-border"), false, "theme switches clear roles that are absent from the next palette");
assert.deepEqual(themeReads, [], "theme switches diff against the previous snapshot, not inline CSS");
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
await lookWindow.set(themeKey, "winter-is-coming/light");
runtime.flush();
assert.equal(frames.size, 0, "a theme switch cancels the queued intensity update");
assert.equal(branchCalculations, beforeFrames + 3);
assert.equal(styles.get("--graph-bg"), styles.get("--theme-sidebar"));

await lookWindow.set(themeKey, "github/dark");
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

// The theme's own appearance does not choose which preference is edited.
await lookWindow.set(detectKey, true);
await lookWindow.set(lightKey, "github/dark");
assert.equal(view.activeCodeThemeSetting(), lightKey);
assert.equal(view.effectiveLook(), "dark");
changeSystem({ matches: true });
assert.equal(view.activeCodeThemeSetting(), darkKey);
await lookWindow.set(darkKey, "github/light");
assert.equal(view.effectiveLook(), "light");
systemMatch.matches = false;
assert.equal(view.activeCodeThemeSetting(), lightKey, "gear actions use the actual OS slot before its media event");
view.stepCodeTheme(1);
await lookWindow.settleWrites();
assert.equal(lookWindow.get(lightKey), "gruvbox/dark", "choose the neighbor from the actual OS slot before its media event");
assert.equal(lookWindow.get(darkKey), "github/light");
await lookWindow.set(lightKey, "github/dark");
changeSystem({ matches: true });

const stepGate = Promise.withResolvers<void>();
saving = stepGate.promise;
runtime.flush();
const cacheBeforeSteps = cacheWrites;
view.stepCodeTheme(1);
await drain();
view.stepCodeTheme(1);
runtime.flush();
assert.equal(cacheWrites, cacheBeforeSteps, "preview steps do not touch the startup cache");
stepGate.resolve();
await lookWindow.settleWrites();
saving = undefined;
assert.equal(lookWindow.get(darkKey), "nightowl/light");
assert.equal(lookWindow.get(lightKey), "github/dark");
const detectionGate = Promise.withResolvers<void>();
saving = detectionGate.promise;
const disableDetection = lookWindow.set(detectKey, false);
await drain();
assert.equal(view.activeCodeThemeSetting(), darkKey, "wait for native mode before changing the destination of Theme");
view.stepCodeTheme(1);
assert.equal(lookWindow.get(darkKey), "nightowl/light", "ignore arrows while switching native mode");
detectionGate.resolve();
await disableDetection;
saving = undefined;
assert.equal(view.activeCodeThemeSetting(), themeKey);
assert.equal(view.effectiveCodeTheme().id, "github/dark");
changeSystem({ matches: false });
assert.equal(view.effectiveCodeTheme().id, "github/dark");
await lookWindow.set(detectKey, true);
assert.equal(view.effectiveCodeTheme().id, "github/dark");
changeSystem({ matches: true });
assert.equal(view.effectiveCodeTheme().id, "nightowl/light");
await lookWindow.set(darkKey, "github/dark");

await lookWindow.set(darkKey, "winter-is-coming/light");
view.stepCodeTheme(1);
await lookWindow.settleWrites();
assert.equal(lookWindow.get(darkKey), "atom-one/dark", "Down crosses from the last light theme to the first dark theme");
view.stepCodeTheme(-1);
await lookWindow.settleWrites();
assert.equal(lookWindow.get(darkKey), "winter-is-coming/light", "Up crosses back to the last light theme");
for (const [id, direction] of [["atom-one/light", -1], ["winter-is-coming/dark", 1]] as const) {
  await lookWindow.set(darkKey, id);
  const lastRevision = revision;
  view.stepCodeTheme(direction);
  await lookWindow.settleWrites();
  assert.equal(lookWindow.get(darkKey), id);
  assert.equal(revision, lastRevision, "the ends of the full menu do not wrap or write settings");
}
await lookWindow.set(darkKey, "github/dark");

runtime.flush();
const cacheBeforeError = cacheWrites;
const failureGate = Promise.withResolvers<void>();
saving = failureGate.promise;
fail = true;
const rejectedLook = lookWindow.set(darkKey, "ayu/dark");
runtime.flush();
assert.equal(cacheWrites, cacheBeforeError, "a pending write does not touch the startup cache");
failureGate.resolve();
assert.equal(await rejectedLook, false);
saving = undefined;
fail = false;
runtime.flush();
assert.equal(cacheWrites, cacheBeforeError, "a rejected write does not touch the startup cache");

const sliderRevision = ++revision;
stored[intensityKey] = 60;
changed({ payload: { key: intensityKey, value: 60, revision: sliderRevision } });
const readsBefore = settingsReads;
await other.reloadSlider(intensityKey, sliderRevision);
assert.equal(settingsReads, readsBefore);
assert.equal(other.get(intensityKey), 60);

const activeEditor = runtime.state(true);
const hiddenEditor = runtime.state(false);
const themeEvents: [string, string | undefined][] = [];
const startTheme = view.effectiveCodeTheme().id;
const stopActiveEditor = view.watchCodeTheme(() => runtime.get(activeEditor), startTheme, (theme: string | undefined) => {
  themeEvents.push(["active", theme]);
});
const stopHiddenEditor = view.watchCodeTheme(() => runtime.get(hiddenEditor), undefined, (theme: string | undefined) => {
  themeEvents.push(["hidden", theme]);
});
runtime.flush();
assert.deepEqual(themeEvents, []);
await lookWindow.set(darkKey, "ayu/dark");
runtime.flush();
assert.deepEqual(themeEvents, [["active", "ayu/dark"]]);
runtime.set(activeEditor, false);
runtime.set(hiddenEditor, true);
runtime.flush();
assert.deepEqual(themeEvents.slice(1), [["active", undefined], ["hidden", "ayu/dark"]]);
stopActiveEditor();
stopHiddenEditor();

test("operation log layout validates partial settings", async () => {
  const key = "oxbow.operationLog.layout";
  assert.equal(realProblemOf(key, { compact: true }), null);
  assert.equal(realProblemOf(key, { days: false, branchWidth: 250 }), null);
  for (const invalid of [{ timeWidth: -10 }, { headWidth: Infinity }, { branchWidth: 99999 }, { foo: true }, { compact: "yes" }]) {
    assert.ok(realProblemOf(key, invalid));
  }
  const store = new PalettePrefs();
  await store.reload();
  const original = store.get(key);
  assert.equal(original.compact, true);
  assert.equal(original.days, true);
  assert.equal(original.seconds, false);
  const custom = { ...original, compact: false, branchWidth: 256 };
  assert.equal(await store.set(key, custom), true);
  await store.reload();
  assert.deepEqual(store.get(key), custom);
  fail = true;
  try {
    assert.equal(await store.reset(key), false);
    assert.deepEqual(store.get(key), custom);
    assert.equal(store.failure?.key, key);
  } finally { fail = false; }
  assert.equal(await store.reset(key), true);
  assert.equal(Object.hasOwn(stored, key), false);
});

test("later_snapshot_wins across two windows, including an event during subscription", async () => {
  const entry: ThemeEntry = {
    id: "user/p1/soft/light", packageId: "p1", variantId: "soft", look: "light", revision: "r1",
    source: "file", name: "Soft", highContrast: false,
  };
  const first = Promise.withResolvers<ThemeCatalog>();
  readCatalog = () => first.promise;
  const second = new ThemeStore();
  const started = second.start();
  await drain();
  const known = (id: string) => second.resolve(id, "light").id === id;
  const text = JSON.stringify({ [themeKey]: entry.id, [darkKey]: "absent" });
  const warnings = () => check(text, knownSetting, realProblemOf, second.ready ? known : undefined).problems;
  assert.deepEqual(warnings(), []);
  const announce = async (generation: number, installed: ThemeEntry[]) => {
    snapshot = { generation, installed };
    readCatalog = async () => snapshot;
    for (const receive of subscriptions) receive({ payload: generation });
    await drain();
    runtime.flush();
  };
  const pending = Promise.withResolvers<ThemePayload>();
  const payload = (bg: string) => ({ colors: { "editor.background": bg }, syntax: { settings: [], brackets: [] } });
  readPayload = () => pending.promise;
  changeSystem({ matches: true });
  const replace = (themeGeneration: number) => {
    stored = { [darkKey]: entry.id, [lightKey]: "ayu/light" };
    emit("settings-replaced", { values: stored, revision: ++revision, problem: null, themeGeneration });
    runtime.flush();
  };
  const before = view.diffSyntaxTheme();
  replace(2);
  assert.equal(view.diffSyntaxTheme(), before);
  await announce(2, [entry]);
  first.resolve({ generation: 1, installed: [] });
  await started;
  assert.equal(second.generation, 2);
  assert.equal(themeStore.generation, 2);
  assert.deepEqual(warnings().map(problem => [problem.level, text.slice(problem.from, problem.to)]), [["warn", '"absent"']]);
  changeSystem({ matches: false });
  runtime.flush();
  pending.resolve(payload("#FFEEDD"));
  await drain();
  runtime.flush();
  assert.equal(view.diffSyntaxTheme(), "ayu/light", "late external colors must not replace the new OS slot");
  const observed: string[] = [];
  const stop = view.watchCodeTheme(() => true, view.diffSyntaxTheme(), (key: string) => {
    assert.equal(installedKeys.at(-1), key, "worker prepared before observers run");
    observed.push(key);
  });
  changeSystem({ matches: true });
  runtime.flush();
  await drain();
  runtime.flush();
  assert.equal(view.activeCodeThemeSetting(), darkKey);
  assert.equal(view.effectiveLook(), "light");
  assert.equal(styles.get("--code-bg"), "#FFEEDD");
  assert.deepEqual(observed, [renderKey(entry)]);
  await second.select(entry.id, "dark");
  assert.equal(second.active.key, renderKey(entry));
  const [cached] = await second.cachedThemes([entry.id]);
  const startup = new ThemeStore();
  await startup.select(entry.id, "dark", cached);
  assert.equal(startup.active.theme.palette.bg, "#FFEEDD");
  assert.equal(startup.active.key, defaultCodeTheme("light"), "cached colors never publish an unprepared worker key");

  const next = { ...entry, revision: "r2" };
  readPayload = async () => payload("#DDEEFF");
  await announce(3, [next]);
  await startup.refresh();
  const loading = startup.select(entry.id, "dark", cached);
  assert.notEqual(startup.active.theme.palette.bg, "#FFEEDD", "a different revision retires the startup palette");
  await loading;
  assert.equal(startup.active.key, renderKey(next));
  await second.select(entry.id, "dark");
  assert.equal(second.active.theme.palette.bg, "#DDEEFF");
  assert.equal(view.diffSyntaxTheme(), renderKey(next));
  assert.equal(styles.get("--code-bg"), "#DDEEFF");
  readPayload = async () => ({
    ...payload("#CCFFEE"),
    syntax: { brackets: [], settings: Array.from({ length: 512 }, (_, i) =>
      ({ scope: "keyword", settings: { foreground: "#" + i.toString(16).padStart(6, "0") } })) },
  });
  await announce(4, [{ ...entry, revision: "bad" }]);
  assert.match(themeStore.loadError, /511/);
  assert.equal(styles.get("--code-bg"), "#DDEEFF");
  assert.equal(view.diffSyntaxTheme(), renderKey(next));
  readPayload = async () => null;
  await announce(5, [{ ...entry, revision: "r3" }]);
  assert.equal(view.diffSyntaxTheme(), defaultCodeTheme("dark"));
  assert.match(themeStore.loadError, /missing/);
  assert.equal(stored[darkKey], entry.id);
  readPayload = async () => payload("#ABCDEF");
  await lookWindow.reload();
  await drain();
  runtime.flush();
  assert.equal(view.diffSyntaxTheme(), renderKey({ ...entry, revision: "r3" }));
  assert.equal(styles.get("--code-bg"), "#ABCDEF");
  await announce(6, []);
  assert.equal(view.diffSyntaxTheme(), defaultCodeTheme("dark"));
  assert.equal(lookWindow.get(darkKey), entry.id);
  assert.equal(stored[darkKey], entry.id);
  assert.equal(await lookWindow.resetGroup(themeGroup), true);
  assert.equal(lookWindow.get(darkKey), defaultCodeTheme("dark"));
  stop();
});

test("two windows retire cached colors on catalog failure and recover together", async () => {
  const entry: ThemeEntry = {
    id: "user/p1/soft/light", packageId: "p1", variantId: "soft", look: "light", revision: "r1",
    source: "file", name: "Soft", highContrast: false,
  };
  snapshot = { generation: 7, installed: [entry] };
  readCatalog = async () => snapshot;
  readPayload = async () => ({ colors: { "editor.background": "#FFEEDD" }, syntax: { settings: [], brackets: [] } });
  const seed = new ThemeStore();
  await seed.refresh();
  const cached = await seed.cachedThemes([entry.id]);
  stored = { [darkKey]: entry.id, [lightKey]: "ayu/light" };
  const windows = [new ThemeStore(), new ThemeStore()].map(store => {
    const page = mountView(new PalettePrefs(), store, { matches: true, addEventListener() {} }, cached);
    page.followLook();
    return { store, page };
  });
  runtime.flush();
  for (const { page } of windows) assert.equal(page.effectiveCodeTheme().palette.bg, "#FFEEDD");
  readCatalog = async () => { throw Error("Invalid index"); };
  await Promise.all(windows.map(({ store }) => store.refresh()));
  runtime.flush();
  for (const { page } of windows) {
    assert.equal(page.effectiveCodeTheme().id, defaultCodeTheme("dark"));
    assert.equal(page.diffSyntaxTheme(), defaultCodeTheme("dark"));
  }
  readCatalog = async () => snapshot;
  await Promise.all(windows.map(({ store }) => store.refresh()));
  await drain();
  runtime.flush();
  for (const { page } of windows) {
    assert.equal(page.effectiveCodeTheme().palette.bg, "#FFEEDD");
    assert.equal(page.diffSyntaxTheme(), renderKey(entry));
  }
});

test("a broken theme in another OS slot gives existing and new windows the same fallback", async () => {
  const entry: ThemeEntry = {
    id: "user/p2/pale/dark", packageId: "p2", variantId: "pale", look: "dark", revision: "r1",
    source: "file", name: "Pale", highContrast: false,
  };
  stored = { [darkKey]: "ayu/dark", [lightKey]: entry.id };
  snapshot = { generation: 8, installed: [entry] };
  readCatalog = async () => snapshot;
  readPayload = async () => { throw Error("Invalid theme"); };
  const existing = new ThemeStore();
  const fresh = new ThemeStore();
  await Promise.all([existing.refresh(), fresh.refresh()]);
  let switchMode!: typeof systemChanged;
  const media = { matches: true, addEventListener: (_: string, callback: typeof systemChanged) => { switchMode = callback; } };
  const oldPage = mountView(new PalettePrefs(), existing, media);
  oldPage.followLook();
  runtime.flush();
  assert.equal(oldPage.diffSyntaxTheme(), "ayu/dark");
  media.matches = false;
  switchMode(media);
  const newPage = mountView(new PalettePrefs(), fresh, { matches: false, addEventListener() {} });
  newPage.followLook();
  await drain();
  runtime.flush();
  for (const page of [oldPage, newPage]) {
    assert.equal(page.effectiveCodeTheme().id, defaultCodeTheme("light"));
    assert.equal(page.diffSyntaxTheme(), defaultCodeTheme("light"));
  }
  readPayload = async () => ({ colors: { "editor.background": "#ABCDEF" }, syntax: { settings: [], brackets: [] } });
  await Promise.all([existing.refresh(), fresh.refresh()]);
  await drain();
  runtime.flush();
  for (const page of [oldPage, newPage]) {
    assert.equal(page.effectiveCodeTheme().palette.bg, "#ABCDEF");
    assert.equal(page.diffSyntaxTheme(), renderKey(entry));
  }
});

test("a package change retires an open preview of the old revision, even if the ID survives", async () => {
  const store = new ThemeStore();
  const entry: ThemeEntry = {
    id: "user/p3/soft/light", packageId: "p3", variantId: "soft", look: "light", revision: "a1",
    source: "file", name: "Soft", highContrast: false,
  };
  const revised = { ...entry, revision: "a2" };
  readCatalog = async () => ({ generation: 1, installed: [entry] });
  readPayload = async (_, revision) => ({
    colors: { "editor.background": revision === "a1" ? "#CCDDEE" : "#BBAACC" }, syntax: { settings: [], brackets: [] },
  });
  await store.refresh();
  await store.select(entry.id, "dark");
  const old = await store.preparePreview(entry, new AbortController().signal);
  store.showPreview(old);
  readCatalog = async () => ({ generation: 2, installed: [revised] });
  await store.refresh();
  await store.select(entry.id, "dark");
  store.showPreview(old);
  assert.equal(store.active.key, renderKey(revised));
  assert.equal(store.active.theme.palette.bg, "#BBAACC");
  assert.equal(installedKeys.at(-1), renderKey(revised));
});

{
  const key = "oxbow.secrets.patterns";
  const patterns = [{ kind: "text", pattern: "(?i)acme" }];
  for (const row of [["text", "abc"], { kind: { text: null }, pattern: "abc" }]) {
    assert.ok(realProblemOf(key, [row]));
    const invalid = check(JSON.stringify({ [key]: [row] }), knownSetting, realProblemOf);
    assert.equal(invalid.problems[0].level, "error");
  }
  assert.equal(realProblemOf(key, patterns), null);
  const first: AllSettings = { revision: ++revision, values: { [key]: patterns }, problem: null, secretRulesRevision: 7 };
  emit("settings-replaced", first);
  const original = prefs.patternSnapshot();
  assert.deepEqual(original, { revision: 7, patterns });
  assert.deepEqual(otherWindow.patternSnapshot(), original);
  const diffSettings = Function("prefs", ts.transpile(source.slice(source.indexOf("export function diffSettings"),
    source.indexOf("export function wholeByDefault")).replace("export ", "")) + "return diffSettings;")(otherWindow);
  const working: number[] = [];
  let history = 0;
  const stop = runtime.effect_root(() => {
    runtime.user_effect(() => { diffSettings(); history++; });
    runtime.user_effect(() => { diffSettings(); working.push(otherWindow.secretRulesRevision); });
  });
  runtime.flush();
  for (const [index, values] of [
    { ...first.values, "oxbow.commit.checkSecrets": false },
    first.values,
    {},
  ].entries()) {
    emit("settings-replaced", { ...first, revision: ++revision, values, secretRulesRevision: 8 + index });
    runtime.flush();
  }
  emit("settings-replaced", first);
  runtime.flush();
  stop();
  assert.deepEqual(working, [7, 8, 9, 10]);
  assert.equal(history, 1);
  assert.deepEqual(prefs.patternSnapshot(), { revision: 10, patterns: [] });
  assert.equal(otherWindow.secretRulesRevision, 10);
  assert.deepEqual(original, { revision: 7, patterns });
}

test("pattern edits queue their opening snapshot and consume the command status without rereading settings", async () => {
  const key = "oxbow.secrets.patterns";
  const opening = prefs.patternSnapshot();
  const first = [{ kind: "name", pattern: "ONE" }];
  const second = [{ kind: "name", pattern: "TWO" }];
  const firstStarted = Promise.withResolvers<void>();
  const firstReply = Promise.withResolvers<void>();
  const requests: unknown[] = [];
  const original = api.setSetting;
  const before = settingsReads;
  const saved = { revision: ++revision, secretRulesRevision: opening.revision + 1, secretPatternsProblem: null };
  api.setSetting = async (name, value, expected) => {
    requests.push({ name, value, expected });
    if (requests.length === 1) {
      firstStarted.resolve();
      await firstReply.promise;
      return saved;
    }
    throw new Error("Secret patterns changed.");
  };
  try {
    const pending = prefs.savePatterns(opening, first);
    await firstStarted.promise;
    const stale = assert.rejects(prefs.savePatterns(opening, second), /Secret patterns changed/);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [{ name: key, value: first, expected: opening }]);
    firstReply.resolve();
    await Promise.all([pending, stale]);
    assert.deepEqual(requests[1], { name: key, value: second, expected: opening });
    assert.equal(settingsReads, before);
    assert.deepEqual(prefs.patternSnapshot(), { revision: saved.secretRulesRevision, patterns: first });
    emit("settings-changed", { key, value: first, ...saved });
    assert.deepEqual(otherWindow.patternSnapshot(), prefs.patternSnapshot());
    assert.equal(settingsReads, before);
  } finally {
    firstReply.resolve();
    api.setSetting = original;
  }
});
