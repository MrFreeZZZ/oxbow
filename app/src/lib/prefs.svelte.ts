import { filtersProblem, type TextRule } from "./textFilters";
import { commandsProblem, type UserCommand } from "./userCommands";
// The user's settings, shared by every window: loaded from settings.json once, then kept in
// step through the backend's "settings-changed" event. The file holds only values that differ
// from the defaults below. A setting shows its new value at once; if settings.json doesn't take
// it, it goes back and `failure` says why, so nothing looks saved that isn't.

import { listen } from "@tauri-apps/api/event";
import { untrack } from "svelte";
import { SvelteMap, SvelteSet } from "svelte/reactivity";
import { ABSTRACT_PRESETS, isLegacyBackgroundSource, type BackgroundSource } from "./abstractBackgrounds";
import { api } from "./api";
import { BRANCH_PALETTES, DEFAULT_BRANCH_PALETTE, branchBackdrop, branchPaletteById, branchVariables } from "./branchPalettes";
import { BRANCH_PREFIXES, prefixesProblem, type BranchPrefix } from "./branchPrefixes";
import {
  REPOSITORY_TAB_TAGS, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, tabTagEntryProblem, tabTagSettingProblem,
  type RepositoryTabTagId, type TabTagKey, type TabTagStyle,
} from "./repositoryTabTags";
import { isNewer, SaveQueue } from "./settingSaves";
import { isCommand, useCustom, useUserCommands, validCombo, type Custom } from "./shortcuts";
import { codeThemeSetting, defaultCodeTheme, resolveCodeTheme, themeVariables } from "./themes";
import { NOTIFICATION_POSITIONS, NOTIFICATION_STYLES, type NotificationPosition, type NotificationStyle } from "./notifications";
import { themeStore } from "./themeStore.svelte";
import { LOOK_KEYS, THEME_SLOTS, readLookCache, writeLookCache, type CachedTheme, type LookKey } from "./lookCache";
import type { AllSettings, SecretPatternProblem, SecretStatus } from "./types";

export const defaults = {
  "oxbow.commands": [] as UserCommand[],
  "oxbow.notifications.position": "bottomCenter" as NotificationPosition,
  "oxbow.notifications.style": "softGraphite" as NotificationStyle,
  "oxbow.background.source": "none" as BackgroundSource,
  "oxbow.background.image": "",
  "oxbow.background.intensity": 20,
  "oxbow.background.sidebarTransparency": 70,
  "oxbow.background.tagEcho": true,
  "oxbow.history.rowStyle": "twoLines" as "twoLines" | "compact",
  "oxbow.startup.reopenRepository": true,
  "oxbow.windows.repositoryTabs": true,
  "oxbow.windows.tabShortcutHints": "compact" as "compact" | "hold",
  "oxbow.windows.showOpenInEditor": false,
  "oxbow.sidebar.workspaceCollapsed": false,
  "oxbow.sidebar.branchesCollapsed": false,
  "oxbow.sidebar.stashesCollapsed": false,
  "oxbow.sidebar.lfsCollapsed": false,
  "oxbow.sidebar.worktreesCollapsed": false,
  "oxbow.sidebar.submodulesCollapsed": false,
  "oxbow.sidebar.remotesCollapsed": false,
  "oxbow.sidebar.tagsCollapsed": false,
  [TAB_TAG_COLOR_KEY]: {} as Partial<Record<RepositoryTabTagId, string>>,
  [TAB_TAG_STYLE_KEY]: {} as Partial<Record<RepositoryTabTagId, TabTagStyle>>,
  [TAB_TAG_ASSIGNMENT_KEY]: {} as Partial<Record<string, RepositoryTabTagId>>,
  /** Auto follows this build's channel; explicit choices survive updates and restarts. */
  "oxbow.updates.autoCheck": true,
  "oxbow.updates.channel": "auto" as "auto" | "release" | "preview",
  /** Where Clone and New Repository put repositories; empty: ~/Developer or the like. */
  "oxbow.clone.folder": "",
  "oxbow.confirm.enabled": true,
  "oxbow.confirm.scope": "risky" as "all" | "risky",
  "oxbow.confirm.showCommand": true,
  /** One-time Git tips at the moment an idea first matters. */
  "oxbow.tips.show": true,
  /** Tips closed with Got It, by id. */
  "oxbow.tips.seen": [] as string[],
  "oxbow.push.confirmForce": true,
  /** Days the Operation Log keeps its steps, so they can be undone. */
  "oxbow.undo.keepDays": 30,
  /** Days Local History keeps the versions of saved files; 0 keeps no new ones. */
  "oxbow.localHistory.keepDays": 7,
  "oxbow.diff.view": "changes" as "changes" | "full",
  /** Old and new lines one under the other, or next to each other. */
  "oxbow.diff.layout": "unified" as "unified" | "split",
  "oxbow.diff.contextLines": 3,
  /** The Conflicts screen shows the version both sides started from beside them. */
  "oxbow.conflicts.showBase": false,
  "oxbow.diff.wordHighlight": true,
  "oxbow.diff.renderIndicators": true,
  "oxbow.diff.defaultTextFilters": [] as string[],
  "oxbow.diff.textFilters": [] as TextRule[],
  /** File names in diff headers are bold; folder paths stay regular. */
  "oxbow.diff.boldFileNames": true,
  /** Blame gives a line whose only change was whitespace to the commit before (-w). */
  "oxbow.blame.ignoreWhitespace": false,
  /** Blame skips the commits of the repository's .git-blame-ignore-revs, as GitHub does. */
  "oxbow.blame.ignoreRevs": true,
  /** Long lines wrap at the edge; off, they run on and the lines of a file scroll sideways. */
  "oxbow.diff.wrap": true,
  /** Which files of a commit start open in its diff. */
  "oxbow.diff.files": "smart" as "smart" | "expanded" | "collapsed",
  /** Smart folds files with more changed lines than this. */
  "oxbow.diff.foldOver": 300,
  /** Files with more changed lines than this wait for Show Diff Anyway; 0 shows every diff. */
  "oxbow.diff.maxLines": 5000,
  /** A font family; SF Mono is the system's monospaced font on macOS. */
  "oxbow.text.font": "SF Mono" as string,
  "oxbow.text.fontSize": 12,
  /** Line height of code, as a multiple of the font size. */
  "oxbow.text.lineHeight": 1.6,
  "oxbow.text.tabWidth": 4,
  /** The font of git commands and their output in the Console, Activity and the sheets; empty:
   *  the font of Text. */
  "oxbow.console.font": "" as string,
  "oxbow.console.fontSize": 12,
  /** Line height of commands, as a multiple of the font size. */
  "oxbow.console.lineHeight": 1.6,
  "oxbow.console.layout": {
    timestamps: true, duration: true, days: true, repeated: true, compact: false,
    numbers: true, wrap: true, helpers: true, width: 350, height: 136,
  },
  "oxbow.operationLog.layout": {
    compact: true, days: true, seconds: false,
    time: true, branch: true, head: true, snapshot: true, actions: true,
    timeWidth: 80, branchWidth: 146, headWidth: 88, snapshotWidth: 138, actionsWidth: 64,
  },
  "oxbow.git.englishOutput": true,
  "oxbow.git.path": "",
  "oxbow.git.runHooks": true,
  /** Ask before opening a repository whose own settings run programs (hooks, fsmonitor,
   *  filters…), unless Oxbow cloned or created it or it was trusted before. */
  "oxbow.git.askTrust": true,
  "oxbow.fetch.auto": true,
  /** Pull runs `git fetch <remote>` first, so the remote's other branches are current too. */
  "oxbow.pull.fetchFirst": true,
  "oxbow.pull.submodules": true,
  /** Minutes between background fetches. */
  "oxbow.fetch.interval": 15,
  /** Before each commit, look for passwords and keys in the staged lines. */
  "oxbow.commit.checkSecrets": true,
  /** Your own signatures, checked together with the built-in ones. */
  "oxbow.secrets.patterns": [] as SecretPattern[],
  /** Characters before the commit summary counter warns; 0 is off. */
  "oxbow.commit.subjectGuide": 72,
  /** Empty: the first one installed. */
  "oxbow.openIn.editor": "",
  "oxbow.openIn.terminal": "",
  /** The Client ID of a GitHub OAuth app for signing in with the browser; empty: Oxbow's own. */
  "oxbow.github.clientId": "",
  "oxbow.theme.detectSystem": true,
  "oxbow.theme.manual": defaultCodeTheme("dark"),
  "oxbow.theme.light": defaultCodeTheme("light"),
  "oxbow.theme.dark": defaultCodeTheme("dark"),
  /** Colors of branches everywhere: graph, sidebar, capsules, stacks. */
  "oxbow.branchPalette": DEFAULT_BRANCH_PALETTE.id,
  /** New branch names: spaces become dashes and what git refuses goes, as they are typed. */
  "oxbow.branch.cleanNames": true,
  "oxbow.branch.lowercase": true,
  /** The prefix a new branch's Name box starts with: "last" for the one used last, "" for none. */
  "oxbow.branch.firstPrefix": "last",
  /** The prefix picked last in a Name box, which "last" starts the next one with. */
  "oxbow.branch.lastPrefix": "feature/",
  /** The prefixes the pop-up at the start of a Name box offers, in this order. */
  "oxbow.branch.prefixes": BRANCH_PREFIXES as BranchPrefix[],
  /** Also offer the prefixes the repository's branches have, such as renovate/. */
  "oxbow.branch.repoPrefixes": true,
  /** A prefix with "from": "production" starts the branch there, e.g. hotfix/. */
  "oxbow.branch.prefixStart": true,
  /** New Branch fetches first, so a branch from the production branch starts at the remote's tip. */
  "oxbow.branch.fetchFirst": true,
  /** Uncommitted files when switching to a new branch: "bring" them along, or "stash" them. */
  "oxbow.branch.uncommitted": "bring" as "bring" | "stash",
  /** Your own keyboard shortcuts by command, over VS Code's: { "push": ["Mod+Shift+K"] }; an
   *  empty list takes a command's keys away. Settings › Keyboard Shortcuts writes it. */
  "oxbow.keyboard.shortcuts": {} as Custom,
};

export type PrefKey = keyof typeof defaults;
export type PrefValue<K extends PrefKey> = (typeof defaults)[K];
export type GroupResetKeys = readonly [PrefKey, ...string[]];

/** What a setting may hold beyond the type of its default: the words a text setting knows, or
 *  the range of a number. */
type Rule = { oneOf?: readonly string[]; min?: number; max?: number; whole?: boolean };

export const rules: Partial<Record<PrefKey, Rule>> = {
  "oxbow.notifications.position": { oneOf: NOTIFICATION_POSITIONS.map((item) => item.value) },
  "oxbow.notifications.style": { oneOf: NOTIFICATION_STYLES.map((item) => item.value) },
  "oxbow.background.source": { oneOf: ["none", ...ABSTRACT_PRESETS.map((preset) => preset.id), "custom"] },
  "oxbow.background.intensity": { min: 0, max: 100, whole: true },
  "oxbow.background.sidebarTransparency": { min: 0, max: 100, whole: true },
  "oxbow.history.rowStyle": { oneOf: ["twoLines", "compact"] },
  "oxbow.windows.tabShortcutHints": { oneOf: ["compact", "hold"] },
  "oxbow.updates.channel": { oneOf: ["auto", "release", "preview"] },
  "oxbow.confirm.scope": { oneOf: ["all", "risky"] },
  "oxbow.undo.keepDays": { min: 1, max: 3650, whole: true },
  "oxbow.localHistory.keepDays": { min: 0, max: 30, whole: true },
  "oxbow.diff.view": { oneOf: ["changes", "full"] },
  "oxbow.diff.layout": { oneOf: ["unified", "split"] },
  "oxbow.diff.contextLines": { min: 0, max: 100, whole: true },
  "oxbow.diff.files": { oneOf: ["smart", "expanded", "collapsed"] },
  "oxbow.diff.foldOver": { min: 1, max: 100000, whole: true },
  "oxbow.diff.maxLines": { min: 0, max: 10000000, whole: true },
  "oxbow.text.fontSize": { min: 6, max: 72 },
  "oxbow.text.lineHeight": { min: 1, max: 3 },
  "oxbow.text.tabWidth": { min: 1, max: 16, whole: true },
  "oxbow.console.fontSize": { min: 9, max: 24 },
  "oxbow.console.lineHeight": { min: 1, max: 3 },
  "oxbow.fetch.interval": { min: 1, max: 1440, whole: true },
  "oxbow.commit.subjectGuide": { min: 0, max: 500, whole: true },
  "oxbow.branchPalette": { oneOf: BRANCH_PALETTES.map((palette) => palette.id) },
  "oxbow.branch.uncommitted": { oneOf: ["bring", "stash"] },
};

/** Keys Oxbow keeps in settings.json by itself, e.g. the width of a panel, with their type. */
export const internal: Record<string, "number" | "boolean"> = { "oxbow.history.detailsWidth": "number", "oxbow.sidebar.width": "number", "oxbow.sidebar.hidden": "boolean", "oxbow.history.detailsHidden": "boolean", "oxbow.changes.width": "number", "oxbow.changes.expanded": "boolean", "oxbow.window.zoomLevel": "number" };

const named = (type: string) => (type === "null" ? "null" : type === "boolean" ? "true or false" : `${/^[aeiou]/.test(type) ? "an" : "a"} ${type}`);
const quoted = (words: readonly string[]) => words.map((word) => `"${word}"`).join(", ");

const retiredSetting = (key: string) => key === "oxbow.diff.ignoreWhitespace" || key === "oxbow.diff.panes" || key === "oxbow.appearance"
  || key === "oxbow.theme" || key === "oxbow.theme.variant" || key === "oxbow.theme.textContrast";

/** Whether settings.json may hold the key. */
export const knownSetting = (key: string) => key in defaults || key in internal || retiredSetting(key);

/** What is wrong with a value of settings.json, or null when Oxbow can use it. */
export function problemOf(key: string, value: unknown): string | null {
  if (retiredSetting(key)) return null;
  const fallback = key in defaults ? defaults[key as PrefKey] : undefined;
  const expected = key in defaults ? (Array.isArray(fallback) ? "array" : typeof fallback) : internal[key];
  if (!expected) return `Oxbow has no setting “${key}”`;
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (actual !== expected) return `Expected ${named(expected)}, not ${named(actual)}`;
  if (key === "oxbow.operationLog.layout") {
    const layout = defaults[key];
    for (const [name, field] of Object.entries(value as object)) {
      if (!Object.hasOwn(layout, name)) return `Unknown Operation Log layout option “${name}”`;
      if (typeof field !== typeof layout[name as keyof typeof layout]) return `Invalid Operation Log layout option “${name}”`;
      if (typeof field === "number" && (!Number.isFinite(field) || field < 56 || field > 480)) return "Expected a column width from 56 to 480";
    }
  }
  if (key === "oxbow.console.layout") {
    const layout = defaults[key];
    for (const [name, field] of Object.entries(value as object)) {
      if (!Object.hasOwn(layout, name)) return `Unknown Console layout option “${name}”`;
      if (typeof field !== typeof layout[name as keyof typeof layout]) return `Invalid Console layout option “${name}”`;
      if (typeof field === "number" && (!Number.isFinite(field) || field <= 0)) return "Expected a positive panel size";
    }
  }
  if (key === "oxbow.commands") return commandsProblem(value as unknown[]);
  if (key === "oxbow.secrets.patterns") return patternsProblem(value as unknown[]);
  if (key === "oxbow.diff.defaultTextFilters") {
    const ids = value as unknown[];
    if (ids.length > 22 || new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !id.trim() || id.length > 90))
      return "Expected up to 22 unique text filter identifiers";
  }
  if (key === "oxbow.diff.textFilters") return filtersProblem(value as unknown[]);
  if (key === "oxbow.branch.prefixes") return prefixesProblem(value as unknown[]);
  if (key === TAB_TAG_COLOR_KEY || key === TAB_TAG_STYLE_KEY || key === TAB_TAG_ASSIGNMENT_KEY) return tabTagSettingProblem(key, value as Record<string, unknown>);
  if (key === "oxbow.keyboard.shortcuts") return shortcutsProblem(value as Record<string, unknown>);
  if (key === "oxbow.tips.seen" && (value as unknown[]).some((id) => typeof id !== "string")) return "Expected a list of tip names";
  if (key === "oxbow.background.source" && isLegacyBackgroundSource(value)) return null;
  const rule = rules[key as PrefKey];
  if (!rule) return null;
  if (rule.oneOf && !rule.oneOf.includes(value as string)) return `Expected one of ${quoted(rule.oneOf)}`;
  if (typeof value === "number") {
    if (rule.whole && !Number.isInteger(value)) return "Expected a whole number";
    if ((rule.min !== undefined && value < rule.min) || (rule.max !== undefined && value > rule.max)) return `Expected a number from ${rule.min ?? "−∞"} to ${rule.max ?? "∞"}`;
  }
  return null;
}

/** The font stack for code: the chosen family, then fallbacks for systems that don't have it. */
function fontStack(family: string): string {
  const name = family.replace(/["\\]/g, "").trim();
  return `${name ? `"${name}", ` : ""}ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace`;
}

/** A save settings.json didn't take: the setting stays as it was. */
export interface SaveFailure {
  key: PrefKey;
  error: string;
  retry: () => Promise<boolean>;
}

const tabTagSaveKey = (key: TabTagKey, entry: string) => JSON.stringify([key, entry]);

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameJsonValue(left[key], right[key]));
}

class PrefSlot {
  /** undefined means absent. A null written by hand still counts as stored. */
  stored = $state.raw<unknown>(undefined);
  unsaved = $state.raw<unknown>(undefined);
  latest = $derived(this.unsaved === undefined ? this.stored : this.unsaved);
  // Publish these settings once the backend can serve the new diff or apply the new window mode.
  #visible = $derived.by(() => this.key === "oxbow.windows.repositoryTabs" || this.key === "oxbow.theme.detectSystem"
    ? this.stored : this.latest);
  value = $derived(this.#valueOrDefault(this.#visible));

  get committed() { return this.#valueOrDefault(this.stored); }

  #valueOrDefault(value: unknown) {
    return value !== undefined && value !== null && !problemOf(this.key, value)
      ? value : defaults[this.key as PrefKey];
  }

  constructor(readonly key: string) {}
}

class Prefs {
  #slots = new Map(Object.keys(defaults).map((key) => [key, new PrefSlot(key)] as const));
  /** Settings with no live value. False means a null was explicitly written. */
  #otherStored = new SvelteMap<string, boolean>();
  #customizedCount = 0;
  #customized = $state(false);
  #tabTagEdits = $state<{
    [TAB_TAG_ASSIGNMENT_KEY]?: Partial<Record<string, RepositoryTabTagId | null>>;
    [TAB_TAG_STYLE_KEY]?: Partial<Record<string, TabTagStyle | null>>;
  }>({});
  /** The number of the change behind each key's value, so an older word can't undo a newer one. */
  #revisions: Record<string, number> = Object.create(null);
  /** The number of the change settings.json was loaded at. */
  #loadedAt = -1;
  #saves = new SaveQueue();
  #batchSaves = $state(0);
  /** True once settings.json has been read. */
  loaded = $state(false);
  secretRulesRevision = $state(0);
  secretPatternsProblem = $state.raw<SecretPatternProblem | null>(null);
  /** Why settings.json can't be read, so the defaults are in use; null when it can. */
  unreadable = $state<string | null>(null);
  /** The last save that failed, until the setting is saved or the note is closed. */
  failure = $state<SaveFailure | null>(null);

  constructor() {
    void Promise.allSettled([
      listen<SecretStatus & { key: string; value: unknown; revision: number; themeGeneration?: number }>("settings-changed", ({ payload }) => {
        const { key, value, revision, themeGeneration } = payload;
        if (themeGeneration) themeStore.requireGeneration(themeGeneration);
        this.#takeSecretStatus(payload);
        this.#take(revision, { [key]: value });
      }),
      listen<SecretStatus & { keys: string[]; revision: number }>("settings-group-reset", ({ payload }) => {
        this.#takeSecretStatus(payload);
        this.#takeReset(payload.keys, payload.revision);
      }),
      listen<AllSettings>("settings-replaced", ({ payload }) => this.#applySnapshot(payload)),
    ]).then(() => this.reload());
  }

  /** Read settings.json again, e.g. after it was fixed by hand. */
  async reload(): Promise<void> {
    try {
      const all = await api.allSettings();
      if (themeStore.catalogError || themeStore.loadError) void themeStore.refresh();
      // A newer change already confirmed the file was readable.
      if (all.problem && Object.values(this.#revisions).some((revision) => revision > all.revision)) return this.reload();
      this.#applySnapshot(all);
    } catch (err) {
      this.unreadable = String(err);
    }
    this.loaded = true;
  }

  #applySnapshot(all: AllSettings) {
    if (all.themeGeneration) themeStore.requireGeneration(all.themeGeneration);
    if (all.revision < this.#loadedAt) return;
    this.#takeSecretStatus(all);
    for (const [key, slot] of this.#slots) {
      if ((this.#revisions[key] ?? -1) <= all.revision && !Object.hasOwn(all.values, key)) {
        this.#putStored(key, undefined, slot);
      }
    }
    for (const key of this.#otherStored.keys()) {
      if ((this.#revisions[key] ?? -1) <= all.revision && !Object.hasOwn(all.values, key)) this.#putStored(key, undefined);
    }
    for (const [key, value] of Object.entries(all.values)) {
      if ((this.#revisions[key] ?? -1) <= all.revision) this.#putStored(key, value);
    }
    this.#loadedAt = all.revision;
    this.unreadable = all.problem;
    this.loaded = true;
  }

  #takeSecretStatus(status: SecretStatus) {
    if (status.secretRulesRevision === undefined || status.secretRulesRevision < this.secretRulesRevision) return;
    this.secretRulesRevision = status.secretRulesRevision;
    this.secretPatternsProblem = status.secretPatternsProblem ?? null;
  }

  /** Keep the raw value for a reset, even when a malformed list can't be displayed. */
  patternSnapshot(): PatternSnapshot {
    const stored = this.#slots.get("oxbow.secrets.patterns")!.stored;
    return { revision: this.secretRulesRevision, patterns: stored === undefined ? [] : stored };
  }

  async savePatterns(expected: PatternSnapshot, patterns: SecretPattern[]): Promise<void> {
    const key = "oxbow.secrets.patterns";
    this.#batchSaves++;
    try {
      await this.#saves.after([key], async () => {
        const value = patterns.length ? patterns : null;
        const saved = await api.setSetting(key, value, expected);
        this.#takeSecretStatus(saved);
        this.#take(saved.revision, { [key]: value });
        if (this.failure?.key === key) this.failure = null;
      });
    } finally {
      this.#batchSaves--;
    }
  }

  /** A change the backend wrote, `null` for a key put back to its default. */
  #take(revision: number, changes: Record<string, unknown>) {
    let reloadSnapshot = false;
    for (const key in changes) {
      if (!Object.hasOwn(changes, key) || !isNewer(this.#revisions, this.#loadedAt, key, revision)) continue;
      this.#revisions[key] = revision;
      this.#putStored(key, changes[key] === null ? undefined : changes[key]);
      reloadSnapshot ||= this.unreadable !== null;
    }
    // A successful write can recover a broken file, but only a full read restores the other keys.
    if (reloadSnapshot) void this.reload();
  }

  #putStored(key: string, value: unknown, slot = this.#slots.get(key)) {
    if (slot) {
      if (sameJsonValue(slot.stored, value)) return;
      if (slot.unsaved === undefined) this.#countCustomized(slot.stored != null, value != null);
      slot.stored = value;
    } else {
      this.#countCustomized(this.#otherStored.get(key) === true, value != null);
      if (value === undefined) this.#otherStored.delete(key);
      else this.#otherStored.set(key, value !== null);
    }
  }

  #putUnsaved(slot: PrefSlot, value: unknown) {
    const before = slot.unsaved === undefined ? slot.stored : slot.unsaved;
    const after = value === undefined ? slot.stored : value;
    this.#countCustomized(before != null, after != null);
    slot.unsaved = value;
  }

  #countCustomized(before: boolean, after: boolean) {
    if (before === after) return;
    this.#customizedCount += after ? 1 : -1;
    this.#customized = this.#customizedCount > 0;
  }

  #takeReset(keys: readonly string[], revision: number) {
    this.#take(revision, Object.fromEntries(keys.map((key) => [key, null])));
  }

  get<K extends PrefKey>(key: K): PrefValue<K> {
    return this.#slots.get(key)!.value as PrefValue<K>;
  }

  committedLook(key: LookKey): unknown {
    return this.#slots.get(key)!.committed;
  }

  repositoryTabTag(canonicalPath: string): RepositoryTabTagId | null {
    const edit = this.#tabTagEdits[TAB_TAG_ASSIGNMENT_KEY]?.[canonicalPath];
    return edit === undefined ? this.get(TAB_TAG_ASSIGNMENT_KEY)[canonicalPath] ?? null : edit;
  }

  repositoryTabTagStyle(id: RepositoryTabTagId): TabTagStyle {
    const edit = this.#tabTagEdits[TAB_TAG_STYLE_KEY]?.[id];
    return (edit === undefined ? this.get(TAB_TAG_STYLE_KEY)[id] : edit) ?? this.#defaultTabTagStyle(id);
  }

  #defaultTabTagStyle(id: RepositoryTabTagId): TabTagStyle {
    const { label, color } = REPOSITORY_TAB_TAGS.find((tag) => tag.id === id)!;
    return { label, color: this.get(TAB_TAG_COLOR_KEY)[id] ?? color };
  }

  saveRepositoryTabTag(canonicalPath: string, id: RepositoryTabTagId | null): Promise<void> {
    return this.#saveTabTag(TAB_TAG_ASSIGNMENT_KEY, canonicalPath, id);
  }

  saveRepositoryTabTagStyle(id: RepositoryTabTagId, { label, color }: TabTagStyle): Promise<void> {
    const fallback = this.#defaultTabTagStyle(id);
    return this.#saveTabTag(TAB_TAG_STYLE_KEY, id,
      label === fallback.label && color.toLowerCase() === fallback.color.toLowerCase() ? null : { label, color });
  }

  /** Like save(), the caller reports errors. Each entry can be edited while others are saving. */
  async #saveTabTag(key: TabTagKey, entry: string, value: RepositoryTabTagId | TabTagStyle | null): Promise<void> {
    const problem = tabTagEntryProblem(key, entry, value);
    if (problem) throw problem;
    this.#tabTagEdits = { ...this.#tabTagEdits, [key]: { ...this.#tabTagEdits[key], [entry]: value } };
    await this.#saves.run(tabTagSaveKey(key, entry), async (newest) => {
      try {
        const change = await api.editTabTag(key === TAB_TAG_STYLE_KEY ? "styles" : "assignments", entry, value);
        this.#take(change.revision, { [change.key]: change.value });
      } catch (err) {
        if (newest()) throw err;
      } finally {
        if (newest()) {
          const entries: Partial<Record<string, RepositoryTabTagId | TabTagStyle | null>> = { ...this.#tabTagEdits[key] };
          delete entries[entry];
          this.#tabTagEdits = { ...this.#tabTagEdits, [key]: entries };
        }
      }
    }, undefined);
  }

  get saving(): boolean {
    if (this.#batchSaves > 0 || Object.values(this.#tabTagEdits).some((entries) => Object.keys(entries).length > 0)) return true;
    for (const slot of this.#slots.values()) if (slot.unsaved !== undefined) return true;
    return false;
  }

  pending(key: PrefKey): boolean { return this.#slots.get(key)!.unsaved !== undefined; }

  settleWrites(): Promise<void> {
    return this.#saves.settle();
  }

  /** Whether the file holds the key, even if its value falls back to the default. */
  hasStored(key: string): boolean {
    return this.#slots.get(key)?.stored !== undefined || this.#otherStored.has(key);
  }

  /** Whether settings.json holds anything, so Restore Defaults has something to do. */
  get customized(): boolean {
    return this.#customized;
  }

  /** Whether the setting differs from its default. */
  changed(key: PrefKey): boolean {
    return !isDefault(key, this.get(key));
  }

  /** Save a setting; its default value is saved as no value at all. It shows at once, and
   *  resolves once settings.json has it: true, or false when it couldn't be written, and the
   *  setting went back to what it was, with the reason in `failure`. */
  set<K extends PrefKey>(key: K, value: PrefValue<K>): Promise<boolean> {
    return this.#set(key, value);
  }

  async setSlider<K extends PrefKey>(key: K, value: PrefValue<K>): Promise<number | null> {
    if (!await this.set(key, value)) return null;
    return Math.max(this.#loadedAt, this.#revisions[key] ?? -1);
  }

  async reloadSlider(key: PrefKey, revision?: number): Promise<void> {
    if (revision === undefined || Math.max(this.#loadedAt, this.#revisions[key] ?? -1) < revision) await this.reload();
  }

  async #set<K extends PrefKey>(key: K, value: PrefValue<K>, after?: Promise<boolean>): Promise<boolean> {
    const error = await this.#save(key, value, after);
    if (error === null) {
      if (this.failure?.key === key) this.failure = null;
    } else if (error) this.failure = { key, error, retry: () => this.set(key, value) };
    return error === null;
  }

  saveBackgroundImage(path: string): Promise<boolean> {
    const image = this.set("oxbow.background.image", path);
    // Register both saves now so a group reset can't run between them.
    return this.#set("oxbow.background.source", "custom", image);
  }

  /** Save a setting for a step that reports its own result: rejects with why it wasn't saved,
   *  without a note in `failure`. */
  async save<K extends PrefKey>(key: K, value: PrefValue<K>): Promise<void> {
    const error = await this.#save(key, value);
    if (error) throw error;
  }

  reset(key: PrefKey): Promise<boolean> {
    return this.set(key, defaults[key]);
  }

  async resetGroup(keys: GroupResetKeys, beforeReset?: () => void): Promise<boolean> {
    if (keys.length === 1) return this.reset(keys[0]);
    beforeReset?.();
    try {
      await this.saveGroupReset(keys);
      return true;
    } catch (err) {
      this.failure = { key: keys[0], error: String(err), retry: () => this.resetGroup(keys, beforeReset) };
      return false;
    }
  }

  /** Like save(), leave write errors to the caller. */
  async saveGroupReset(keys: GroupResetKeys): Promise<void> {
    if (keys.length === 1) {
      await this.save(keys[0], defaults[keys[0]]);
      if (this.failure?.key === keys[0]) this.failure = null;
      return;
    }
    const lanes: readonly string[] = keys.includes(TAB_TAG_STYLE_KEY)
      ? [...keys, ...REPOSITORY_TAB_TAGS.map(({ id }) => tabTagSaveKey(TAB_TAG_STYLE_KEY, id))]
      : keys;
    this.#batchSaves++;
    return this.#saves.after(lanes, async () => {
      try {
        this.#takeReset(keys, await api.resetSettingsGroup(keys));
        if (this.failure && keys.includes(this.failure.key)) this.failure = null;
      } finally {
        this.#batchSaves--;
      }
    });
  }

  /** Save the failed setting again. */
  retry() {
    return this.failure?.retry();
  }

  /** null once saved; why not, when it failed and no newer save of the key replaced it; "" when one did. */
  #save(key: PrefKey, value: unknown, after?: Promise<boolean>): Promise<string | null> {
    const slot = this.#slots.get(key)!;
    const stored = isDefault(key, value) ? null : value;
    if (!after) this.#putUnsaved(slot, stored);
    return this.#saves.run(
      key,
      async (newest) => {
        try {
          if (after) {
            if (!(await after) || !newest()) return "";
            this.#putUnsaved(slot, stored);
          }
          const saved = await api.setSetting(key, stored);
          this.#takeSecretStatus(saved);
          this.#take(saved.revision, { [key]: stored });
          return null;
        } catch (err) {
          return newest() ? String(err) : "";
        } finally {
          if (newest()) this.#putUnsaved(slot, undefined);
        }
      },
      null,
    );
  }
}

export const prefs = new Prefs();

// Every window's shortcuts follow settings.json.
useCustom(() => prefs.get("oxbow.keyboard.shortcuts"));

/** Whether a value is the setting's default, so settings.json needn't hold it: the same value,
 *  or an empty list or object for an empty default. */
function isDefault(key: PrefKey, value: unknown): boolean {
  const fallback = defaults[key];
  if (value === fallback) return true;
  if (!value || !fallback || typeof value !== "object" || typeof fallback !== "object") return false;
  if (Array.isArray(value) || Array.isArray(fallback)) return Array.isArray(value) && Array.isArray(fallback) && !value.length && !fallback.length;
  const keys = Object.keys(value);
  const fallbackKeys = Object.keys(fallback);
  return keys.length === fallbackKeys.length && fallbackKeys.every((k) => Object.hasOwn(value, k) && (value as Record<string, unknown>)[k] === (fallback as Record<string, unknown>)[k]);
}

/** Read inside an effect that loads diffs, so it loads them again when Diff changes how
 *  the backend makes them. */
export function diffSettings(ignoreWhitespace = false): string {
  return `${prefs.get("oxbow.diff.contextLines")}:${ignoreWhitespace}:${prefs.get("oxbow.diff.maxLines")}`;
}

/** Whether code views start on the whole file, from Diff. */
export function wholeByDefault(): boolean {
  return prefs.get("oxbow.diff.view") === "full";
}

let cachedLook = $state.raw<Partial<Record<LookKey, unknown>> | null>(null);

function lookPreference<K extends LookKey>(key: K) {
  const value = $derived((prefs.loaded ? prefs.get(key) : (cachedLook?.[key] ?? defaults[key])) as PrefValue<K>);
  return () => value;
}

const lookPreferences = Object.fromEntries(LOOK_KEYS.map((key) => [key, lookPreference(key)])) as {
  [K in LookKey]: () => PrefValue<K>;
};
const lookPref = <K extends LookKey>(key: K) => lookPreferences[key]();
const systemAppearance = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;
let systemDark = $state(systemAppearance?.matches ?? false);
// AppKit can report the temporary frame through matchMedia. The preview owner
// and every other window keep the OS slot verified by the backend until it ends.
const systemLook = () => themeStore.previewSlot === "oxbow.theme.dark" ? "dark"
  : themeStore.previewSlot === "oxbow.theme.light" ? "light"
  : systemDark ? "dark" : "light";
const selectedThemeKey = $derived(codeThemeSetting(lookPref("oxbow.theme.detectSystem"), systemLook()));
export function activeCodeThemeSetting() {
  const key = selectedThemeKey;
  if (themeStore.previewSlot || key === "oxbow.theme.manual" || !systemAppearance) return key;
  return codeThemeSetting(true, systemAppearance.matches ? "dark" : "light");
}

const themeChoice = $derived.by(() => {
  const key = selectedThemeKey;
  const id = lookPref(key);
  // A removed manual theme falls back to its own light or dark appearance.
  const manualLook = id.endsWith("/light") ? "light" : "dark";
  const fallback = key === "oxbow.theme.manual" ? manualLook : systemLook();
  return { id, fallback } as const;
});

const resolvedCodeTheme = $derived.by(() => {
  if (themeStore.preview) return themeStore.preview.theme;
  const { id, fallback } = themeChoice;
  if (id.startsWith("user/") && themeStore.active) return themeStore.active.theme;
  return resolveCodeTheme(id, fallback);
});

export const effectiveLook = () => resolvedCodeTheme.look;
export const effectiveCodeTheme = () => resolvedCodeTheme;
export const diffSyntaxTheme = () => themeStore.active?.key ?? resolvedCodeTheme.id;

function codeThemeSettingForEdit() {
  if (prefs.pending("oxbow.theme.detectSystem")) return;
  // The media query can already have its new value before WebKit delivers the change event.
  if (systemAppearance) systemDark = systemAppearance.matches;
  return selectedThemeKey;
}

export function selectCodeTheme(id: string) {
  const key = codeThemeSettingForEdit();
  if (key) void prefs.set(key, id);
}

export function stepCodeTheme(direction: -1 | 1) {
  const key = codeThemeSettingForEdit();
  if (!key) return;
  const themes = themeStore.entries();
  const id = themeStore.resolve(lookPref(key), themeChoice.fallback).id;
  const next = themes[themes.findIndex(theme => theme.id === id) + direction];
  if (next) void prefs.set(key, next.id);
}

type CodeThemeObserver = { active: () => boolean; theme: string | undefined; update: (theme: string | undefined) => void };
const codeThemeObservers = new SvelteSet<CodeThemeObserver>();
let stopWatchingCodeTheme: (() => void) | undefined;

/** Share one observer for theme changes and repository tab visibility. */
export function watchCodeTheme(active: () => boolean, initial: string | undefined, update: CodeThemeObserver["update"]) {
  const observer = { active, theme: initial, update };
  codeThemeObservers.add(observer);
  stopWatchingCodeTheme ??= $effect.root(() => {
    $effect(() => {
      const theme = diffSyntaxTheme();
      for (const observer of codeThemeObservers) {
        const next = observer.active() ? theme : undefined;
        if (next === observer.theme) continue;
        observer.theme = next;
        untrack(() => observer.update(next));
      }
    });
  });
  return () => {
    codeThemeObservers.delete(observer);
    if (codeThemeObservers.size) return;
    stopWatchingCodeTheme?.();
    stopWatchingCodeTheme = undefined;
  };
}

export const windowPhoto = $state({ opacity: 0, hidden: false });

/** Keep the page's appearance in step with settings, including the frame before settings.json loads. */
export function followLook(graph = false) {
  const root = document.documentElement;
  const cached: CachedTheme[] = [];
  if (!prefs.loaded) cachedLook = readLookCache((key, value) => value !== null && problemOf(key, value) === null, undefined, cached);
  function select() {
    const { id, fallback } = themeChoice;
    if (id.startsWith("user/")) {
      void themeStore.generation;
      void themeStore.ready;
      void themeStore.catalogError;
    }
    untrack(() => void themeStore.select(id, fallback, cached.find(item => item.theme.id === id)));
  }
  select();
  systemAppearance?.addEventListener("change", (event) => (systemDark = event.matches));

  function setStyle(name: string, value: string) {
    if (root.style.getPropertyValue(name) === value) return;
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
  const applyVariables = (variables: Readonly<Record<string, string | null>>) => {
    for (const name in variables) setStyle(name, variables[name] ?? "");
  };
  const codeTokens = $derived(themeVariables(effectiveCodeTheme()));
  let appliedCodeTokens: typeof codeTokens | undefined;
  function applyCodeTokens() {
    const next = codeTokens;
    if (next === appliedCodeTokens) return;
    for (const name in appliedCodeTokens) {
      if (!(name in next)) root.style.removeProperty(name);
    }
    for (const name in next) {
      if (next[name] !== appliedCodeTokens?.[name]) root.style.setProperty(name, next[name]);
    }
    const borders = ["add", "del"].filter(side => next[`--diff-${side}-border`]).join(" ");
    if (borders) root.dataset.diffBorders = borders;
    else delete root.dataset.diffBorders;
    appliedCodeTokens = next;
  }
  const branchInput = $derived.by(() => {
    const look = effectiveLook();
    const backdrop = branchBackdrop[look];
    const opacity = windowPhoto.hidden ? 0 : windowPhoto.opacity;
    const photo = opacity > 0 ? { ...backdrop, labelTint: backdrop.photoLabelTint, opacity } : undefined;
    return [
      branchPaletteById(lookPref("oxbow.branchPalette")), look, backdrop.detached, photo, codeTokens,
    ] as const;
  });
  let applied: typeof branchInput | undefined;
  let frame: number | undefined;
  function applyBranch(input: typeof branchInput) {
    const [palette, look, detached, photo, tokens] = input;
    applyVariables(branchVariables(palette, look, detached, photo, tokens["--theme-sidebar"]));
    applied = input;
  }
  const apply = [
    () => {
      if (root.dataset.theme !== effectiveLook()) root.dataset.theme = effectiveLook();
    },
    () => {
      const style = lookPref("oxbow.notifications.style");
      if (root.dataset.toastStyle !== style) root.dataset.toastStyle = style;
    },
    applyCodeTokens,
    () => {
      const size = lookPref("oxbow.text.fontSize");
      setStyle("--code-font", fontStack(lookPref("oxbow.text.font")));
      setStyle("--code-size", `${size}px`);
      setStyle("--code-line", `${Math.round(size * lookPref("oxbow.text.lineHeight"))}px`);
      setStyle("--tab", String(lookPref("oxbow.text.tabWidth")));
    },
    () => {
      setStyle("--term-font", fontStack(lookPref("oxbow.console.font") || lookPref("oxbow.text.font")));
      setStyle("--term-size", `${lookPref("oxbow.console.fontSize")}px`);
      setStyle("--term-line", String(lookPref("oxbow.console.lineHeight")));
    },
  ];

  for (const render of apply) render();
  if (graph) untrack(() => applyBranch(branchInput));
  $effect.root(() => {
    $effect(select);
    for (const render of apply) $effect(render);
    if (graph) $effect(() => {
      const input = branchInput;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      if (input === applied) return;
      const intensityOnly = input[3] && applied?.[3] && input[3].opacity !== applied[3].opacity
        && input[0] === applied[0] && input[1] === applied[1] && input[4] === applied[4];
      if (intensityOnly && typeof requestAnimationFrame === "function") {
        frame = requestAnimationFrame(() => { frame = undefined; applyBranch(input); });
      } else applyBranch(input);
    });
    $effect(() => {
      if (!prefs.loaded) return;
      cachedLook = null;
      if (prefs.unreadable) return;
      const ids = THEME_SLOTS.map(key => prefs.committedLook(key) as string).filter(id => id.startsWith("user/"));
      if (!ids.length) return writeLookCache(key => prefs.committedLook(key));
      const generation = themeStore.generation;
      if (!themeStore.ready) return;
      const snapshot = new Map(LOOK_KEYS.map(key => [key, prefs.committedLook(key)]));
      let current = true;
      void themeStore.cachedThemes(ids).then(themes => {
        if (current && generation === themeStore.generation && themeStore.ready) {
          writeLookCache(key => snapshot.get(key), undefined, themes);
        }
      });
      return () => { current = false; };
    });
  });
}

/** A signature of your own for the secrets check. `name`: a variable or key name, `*` for any
 *  characters, e.g. `CLIENT_ID` or `*_API_KEY*`; a line that gives it a value is flagged.
 *  `text`: a regular expression for the secret itself, e.g. `pk_live_[0-9a-zA-Z]{24}`. */
export interface SecretPattern {
  kind: "name" | "text";
  pattern: string;
}

export interface PatternSnapshot {
  revision: number;
  patterns: unknown;
}

export function patternMessage(problem: SecretPatternProblem, item?: unknown): string {
  switch (problem.reason) {
    case "duplicate": return "This pattern is already in the list.";
    case "empty": return "Type a pattern";
    case "invalid": {
      if (problem.index >= 256) return "Keep at most 256 secret patterns.";
      const rule = item as Partial<SecretPattern> | undefined;
      if (typeof rule?.pattern === "string") {
        if (new TextEncoder().encode(rule.pattern).length > 2048) return "Use at most 2,048 UTF-8 bytes per pattern.";
        if (rule.kind === "name") return "Use at most 64 wildcards in a variable name.";
      }
      return "Unsupported regular expression. Check its size and syntax and remove any look-around.";
    }
    case "invalidToggle": return "Set oxbow.commit.checkSecrets to true or false in settings.json.";
    case "unreadable": return "Check the secrets settings in settings.json.";
  }
}

function patternsProblem(list: unknown[]): string | null {
  for (const item of list) {
    const p = item as Partial<SecretPattern> | null;
    if (!p || typeof p !== "object" || (p.kind !== "name" && p.kind !== "text") || typeof p.pattern !== "string" || !p.pattern.trim())
      return 'Expected items like { "kind": "name", "pattern": "CLIENT_ID" } or { "kind": "text", "pattern": "pk_live_\\w+" }';
  }
  return null;
}

/** Commands Oxbow doesn't know are let be, so keys set in a later version don't undo the rest. */
function shortcutsProblem(map: Record<string, unknown>): string | null {
  for (const [id, list] of Object.entries(map)) {
    if (!Array.isArray(list) || list.some((c) => !validCombo(c)))
      return `Expected lists of keys like { "push": ["Mod+Shift+K"] }${isCommand(id) ? `; “${id}” has ${JSON.stringify(list)}` : ""}`;
  }
  return null;
}

/** Mirror the system's Reduce Transparency and Increase Contrast on the page as `data-transparency`
 *  and `data-contrast` (app.css). The media queries cover what WebKit knows; macOS answers the rest,
 *  asked again whenever the window comes back to the front, as after a visit to System Settings. */
export function followDisplay() {
  const root = document.documentElement;
  const transparency = matchMedia("(prefers-reduced-transparency: reduce)");
  const contrast = matchMedia("(prefers-contrast: more)");
  let native = { reduceTransparency: false, increaseContrast: false };
  const apply = () => {
    const reduceTransparency = transparency.matches || native.reduceTransparency;
    const increaseContrast = contrast.matches || native.increaseContrast;
    windowPhoto.hidden = reduceTransparency || increaseContrast;
    if (reduceTransparency) root.dataset.transparency = "reduce";
    else delete root.dataset.transparency;
    if (increaseContrast) root.dataset.contrast = "more";
    else delete root.dataset.contrast;
  };
  const ask = () =>
    api
      .displayOptions()
      .then((options) => ((native = options), apply()))
      .catch(() => {});
  transparency.addEventListener("change", apply);
  contrast.addEventListener("change", apply);
  window.addEventListener("focus", ask);
  apply();
  ask();
}

useUserCommands(() => prefs.get("oxbow.commands"));
