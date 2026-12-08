import { commandsProblem, type UserCommand } from "./userCommands";
// The user's settings, shared by every window: loaded from settings.json once, then kept in
// step through the backend's "settings-changed" event. The file holds only values that differ
// from the defaults below. A setting shows its new value at once; if settings.json doesn't take
// it, it goes back and `failure` says why, so nothing looks saved that isn't.

import { listen } from "@tauri-apps/api/event";
import { SvelteMap } from "svelte/reactivity";
import { api, type SettingsBatchChanged } from "./api";
import { BRANCH_PALETTES, DEFAULT_BRANCH_PALETTE, branchBackdrop, branchPaletteById, branchVariables } from "./branchPalettes";
import { BRANCH_PREFIXES, prefixesProblem, type BranchPrefix } from "./branchPrefixes";
import {
  REPOSITORY_TAB_TAGS, TAB_TAG_ASSIGNMENT_KEY, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, tabTagEntryProblem, tabTagSettingProblem,
  type RepositoryTabTagId, type TabTagKey, type TabTagStyle,
} from "./repositoryTabTags";
import { isNewer, SaveQueue } from "./settingSaves";
import { isCommand, useCustom, useUserCommands, validCombo, type Custom } from "./shortcuts";
import { paletteOf, PAIRED_THEME_IDS, TEXT_CONTRAST, THEMES, themeById, themeVariables } from "./themes";
import { NOTIFICATION_POSITIONS, NOTIFICATION_STYLES, type NotificationPosition, type NotificationStyle } from "./notifications";
import { LOOK_KEYS, readLookCache, writeLookCache, type LookKey } from "./lookCache";

export const defaults = {
  "oxbow.commands": [] as UserCommand[],
  "oxbow.appearance": "system" as "system" | "light" | "dark",
  "oxbow.notifications.position": "bottomCenter" as NotificationPosition,
  "oxbow.notifications.style": "softGraphite" as NotificationStyle,
  "oxbow.background.source": "none" as "none" | "spring" | "summer" | "autumn" | "winter" | "custom",
  "oxbow.background.image": "",
  "oxbow.background.intensity": 20,
  "oxbow.history.rowStyle": "twoLines" as "twoLines" | "compact",
  "oxbow.startup.reopenRepository": true,
  "oxbow.windows.repositoryTabs": true,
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
  /** File names in diff headers are bold; folder paths stay regular. */
  "oxbow.diff.boldFileNames": true,
  "oxbow.diff.ignoreWhitespace": false,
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
  "oxbow.theme": "oxbow",
  "oxbow.theme.variant": "auto" as "auto" | "light" | "dark",
  "oxbow.theme.textContrast": TEXT_CONTRAST.min,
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

/** What a setting may hold beyond the type of its default: the words a text setting knows, or
 *  the range of a number. */
type Rule = { oneOf?: readonly string[]; min?: number; max?: number; whole?: boolean };

export const rules: Partial<Record<PrefKey, Rule>> = {
  "oxbow.appearance": { oneOf: ["system", "light", "dark"] },
  "oxbow.notifications.position": { oneOf: NOTIFICATION_POSITIONS.map((item) => item.value) },
  "oxbow.notifications.style": { oneOf: NOTIFICATION_STYLES.map((item) => item.value) },
  "oxbow.background.source": { oneOf: ["none", "spring", "summer", "autumn", "winter", "custom"] },
  "oxbow.background.intensity": { min: 0, max: 100, whole: true },
  "oxbow.history.rowStyle": { oneOf: ["twoLines", "compact"] },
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
  "oxbow.theme": { oneOf: [...new Set([...THEMES.map(({ id }) => id), ...PAIRED_THEME_IDS])] },
  "oxbow.theme.variant": { oneOf: ["auto", "light", "dark"] },
  "oxbow.theme.textContrast": { ...TEXT_CONTRAST, whole: true },
  "oxbow.branchPalette": { oneOf: BRANCH_PALETTES.map((palette) => palette.id) },
  "oxbow.branch.uncommitted": { oneOf: ["bring", "stash"] },
};

/** Keys Oxbow keeps in settings.json by itself, e.g. the width of a panel, with their type. */
export const internal: Record<string, "number" | "boolean"> = { "oxbow.history.detailsWidth": "number", "oxbow.sidebar.hidden": "boolean", "oxbow.history.detailsHidden": "boolean", "oxbow.changes.width": "number", "oxbow.changes.expanded": "boolean", "oxbow.window.zoomLevel": "number" };

const named = (type: string) => (type === "null" ? "null" : type === "boolean" ? "true or false" : `${/^[aeiou]/.test(type) ? "an" : "a"} ${type}`);
const quoted = (words: readonly string[]) => words.map((word) => `"${word}"`).join(", ");

/** Whether settings.json may hold the key. */
export const knownSetting = (key: string) => key in defaults || key in internal || key === "oxbow.diff.panes";

/** What is wrong with a value of settings.json, or null when Oxbow can use it. */
export function problemOf(key: string, value: unknown): string | null {
  // Old installations may still have the retired file pane preference in settings.json.
  if (key === "oxbow.diff.panes") return null;
  const fallback = key in defaults ? defaults[key as PrefKey] : undefined;
  const expected = key in defaults ? (Array.isArray(fallback) ? "array" : typeof fallback) : internal[key];
  if (!expected) return `Oxbow has no setting “${key}”`;
  const actual = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
  if (actual !== expected) return `Expected ${named(expected)}, not ${named(actual)}`;
  if (key === "oxbow.commands") return commandsProblem(value as unknown[]);
  if (key === "oxbow.secrets.patterns") return patternsProblem(value as unknown[]);
  if (key === "oxbow.branch.prefixes") return prefixesProblem(value as unknown[]);
  if (key === TAB_TAG_COLOR_KEY || key === TAB_TAG_STYLE_KEY || key === TAB_TAG_ASSIGNMENT_KEY) return tabTagSettingProblem(key, value as Record<string, unknown>);
  if (key === "oxbow.keyboard.shortcuts") return shortcutsProblem(value as Record<string, unknown>);
  if (key === "oxbow.tips.seen" && (value as unknown[]).some((id) => typeof id !== "string")) return "Expected a list of tip names";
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
const themeKey = "oxbow.theme";
const appearanceKey = "oxbow.appearance";

class PrefSlot {
  /** undefined means absent. A null written by hand still counts as stored. */
  stored = $state.raw<unknown>(undefined);
  unsaved = $state.raw<unknown>(undefined);
  latest = $derived(this.unsaved === undefined ? this.stored : this.unsaved);
  // Publish these settings only once the backend can serve the new diff or tab mode.
  #visible = $derived.by(() => this.key === "oxbow.diff.ignoreWhitespace" || this.key === "oxbow.windows.repositoryTabs"
    ? this.stored : this.latest);
  value = $derived.by(() => {
    const value = this.#visible;
    return value !== undefined && value !== null && !problemOf(this.key, value)
      ? value : defaults[this.key as PrefKey];
  });

  constructor(readonly key: string) {}
}

class Prefs {
  #slots = new SvelteMap(Object.keys(defaults).map((key) => [key, new PrefSlot(key)] as const));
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
  #queuedCodeTheme?: { replaced: boolean };
  /** True once settings.json has been read. */
  loaded = $state(false);
  /** Why settings.json can't be read, so the defaults are in use; null when it can. */
  unreadable = $state<string | null>(null);
  /** The last save that failed, until the setting is saved or the note is closed. */
  failure = $state<SaveFailure | null>(null);

  constructor() {
    void Promise.allSettled([
      listen<{ key: string; value: unknown; revision: number }>("settings-changed", ({ payload: { key, value, revision } }) => {
        // A full-file edit can also send null for a key it kept.
        this.#take(revision, { [key]: value }, value === null);
      }),
      listen<{ keys: PrefKey[]; revision: number }>("settings-group-reset", ({ payload: { keys, revision } }) => {
        this.#takeReset(keys, revision);
      }),
      listen<SettingsBatchChanged>("settings-batch-changed", ({ payload: { revision, changes } }) => {
        this.#take(revision, changes);
      }),
    ]).then(() => this.reload());
  }

  /** Read settings.json again, e.g. after it was fixed by hand. */
  async reload(): Promise<void> {
    try {
      const all = await api.allSettings();
      if (all.revision < this.#loadedAt) return;
      // A newer change already confirmed the file was readable.
      if (all.problem && Object.values(this.#revisions).some((revision) => revision > all.revision)) return this.reload();
      for (const [key, slot] of this.#slots) {
        if ((this.#revisions[key] ?? -1) <= all.revision && !Object.hasOwn(all.values, key)) {
          this.#putStored(key, undefined, slot);
        }
      }
      for (const [key, value] of Object.entries(all.values)) {
        if ((this.#revisions[key] ?? -1) <= all.revision) this.#putStored(key, value);
      }
      this.#loadedAt = all.revision;
      this.unreadable = all.problem;
    } catch (err) {
      this.unreadable = String(err);
    }
    this.loaded = true;
  }

  /** A change the backend wrote, `null` for a key put back to its default. */
  #take(revision: number, changes: Record<string, unknown>, reloadSnapshot = false) {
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
    if (value === undefined && !Object.hasOwn(defaults, key)) this.#slots.delete(key);
    else if (slot) slot.stored = value;
    else if (value !== undefined) {
      const added = new PrefSlot(key);
      added.stored = value;
      this.#slots.set(key, added);
    }
  }

  #takeReset(keys: readonly PrefKey[], revision: number) {
    this.#take(revision, Object.fromEntries(keys.map((key) => [key, null])));
  }

  get<K extends PrefKey>(key: K): PrefValue<K> {
    return this.#slots.get(key)!.value as PrefValue<K>;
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
  hasStored(key: PrefKey): boolean {
    return this.#slots.get(key)?.stored !== undefined;
  }

  /** Whether settings.json holds anything, so Restore Defaults has something to do. */
  get customized(): boolean {
    for (const slot of this.#slots.values()) if (slot.latest !== undefined && slot.latest !== null) return true;
    return false;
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

  /** Show the pair once both values are on disk. */
  setCodeTheme(themeId: string, appearance: "light" | "dark"): Promise<boolean> {
    if (this.#queuedCodeTheme) this.#queuedCodeTheme.replaced = true;
    const queued = { replaced: false };
    this.#queuedCodeTheme = queued;
    this.#batchSaves++;
    return this.#saves.after([themeKey, appearanceKey], async () => {
      try {
        if (queued.replaced) return true;
        if (this.#queuedCodeTheme === queued) this.#queuedCodeTheme = undefined;
        const { revision, changes } = await api.setCodeTheme(themeId, appearance);
        this.#take(revision, changes);
        if (this.failure?.key === themeKey || this.failure?.key === appearanceKey) this.failure = null;
        return true;
      } catch (err) {
        this.failure = { key: themeKey, error: String(err), retry: () => this.setCodeTheme(themeId, appearance) };
        return false;
      } finally {
        this.#batchSaves--;
      }
    });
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

  async resetGroup(keys: readonly [PrefKey, ...PrefKey[]], beforeReset?: () => void): Promise<boolean> {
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
  async saveGroupReset(keys: readonly [PrefKey, ...PrefKey[]]): Promise<void> {
    if (keys.length === 1) {
      await this.save(keys[0], defaults[keys[0]]);
      if (this.failure?.key === keys[0]) this.failure = null;
      return;
    }
    if (keys.includes(themeKey) || keys.includes(appearanceKey)) this.#queuedCodeTheme = undefined;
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
    // Keep a full pair on either side of an operation that replaces only part of it.
    if (key === themeKey || key === appearanceKey) this.#queuedCodeTheme = undefined;
    const slot = this.#slots.get(key)!;
    const stored = isDefault(key, value) ? null : value;
    if (!after) slot.unsaved = stored;
    return this.#saves.run(
      key,
      async (newest) => {
        try {
          if (after) {
            if (!(await after) || !newest()) return "";
            slot.unsaved = stored;
          }
          this.#take(await api.setSetting(key, stored), { [key]: stored });
          return null;
        } catch (err) {
          return newest() ? String(err) : "";
        } finally {
          if (newest()) slot.unsaved = undefined;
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

/** Read inside an effect that loads diffs, so it loads them again when Diff & Text changes how
 *  the backend makes them. */
export function diffSettings(): string {
  return `${prefs.get("oxbow.diff.contextLines")}:${prefs.get("oxbow.diff.ignoreWhitespace")}:${prefs.get("oxbow.diff.maxLines")}`;
}

/** Whether code views start on the whole file, from Diff & Text. */
export function wholeByDefault(): boolean {
  return prefs.get("oxbow.diff.view") === "full";
}

/** Light or dark, after following the system when the setting says so. */
export function effectiveLook(): "light" | "dark" {
  const appearance = prefs.get("oxbow.appearance");
  if (appearance !== "system") return appearance;
  return matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export const windowPhoto = $state({ opacity: 0, hidden: false });

/** Keep the page's light or dark look and its code font in step with the settings. */
export function followLook() {
  const root = document.documentElement;
  const media = matchMedia("(prefers-color-scheme: dark)");
  let system = $state(media.matches);
  media.addEventListener("change", () => (system = media.matches));
  const cached = readLookCache((key, value) => value !== null && problemOf(key, value) === null);
  const pick = <K extends LookKey>(key: K): PrefValue<K> => (prefs.loaded ? prefs.get(key) : (cached[key] ?? defaults[key])) as PrefValue<K>;
  const currentLook = () => {
    const appearance = pick("oxbow.appearance");
    return appearance === "system" ? (system ? "dark" : "light") : appearance;
  };
  const applyAppearance = () => {
    root.dataset.theme = currentLook();
  };
  const applyToastStyle = () => {
    root.dataset.toastStyle = pick("oxbow.notifications.style");
  };
  const applyTheme = () => {
    const look = currentLook();
    const theme = themeById(pick("oxbow.theme"));
    const { palette, dark } = paletteOf(theme, pick("oxbow.theme.variant"), look);
    for (const [name, value] of Object.entries(themeVariables(theme, palette, dark, look, pick("oxbow.theme.textContrast")))) {
      if (value) root.style.setProperty(name, value);
      else root.style.removeProperty(name);
    }
  };
  const applyBranchPalette = () => {
    const look = currentLook();
    const backdrop = branchBackdrop[look];
    const photo = !windowPhoto.hidden && windowPhoto.opacity > 0 ? {
      ...backdrop,
      opacity: windowPhoto.opacity,
    } : undefined;
    const palette = branchPaletteById(pick("oxbow.branchPalette"));
    for (const [name, value] of Object.entries(branchVariables(palette, look, backdrop.detached, photo))) {
      if (value) root.style.setProperty(name, value);
      else root.style.removeProperty(name);
    }
  };
  const applyCodeFont = () => {
    const size = pick("oxbow.text.fontSize");
    root.style.setProperty("--code-font", fontStack(pick("oxbow.text.font")));
    root.style.setProperty("--code-size", `${size}px`);
    root.style.setProperty("--code-line", `${Math.round(size * pick("oxbow.text.lineHeight"))}px`);
    root.style.setProperty("--tab", String(pick("oxbow.text.tabWidth")));
  };
  const applyTermFont = () => {
    root.style.setProperty("--term-font", fontStack(pick("oxbow.console.font") || pick("oxbow.text.font")));
    root.style.setProperty("--term-size", `${pick("oxbow.console.fontSize")}px`);
    root.style.setProperty("--term-line", String(pick("oxbow.console.lineHeight")));
  };
  // Apply cached (or default) tokens synchronously before mount so frame 0 does not flash.
  applyAppearance();
  applyToastStyle();
  applyTheme();
  applyBranchPalette();
  applyCodeFont();
  applyTermFont();
  $effect.root(() => {
    $effect(applyAppearance);
    $effect(applyToastStyle);
    // The code theme, from Settings › Appearance.
    $effect(applyTheme);
    // Branch colors, from Settings › Appearance › Branches & graph. They follow the window's look.
    $effect(applyBranchPalette);
    $effect(applyCodeFont);
    // Git commands and their output, from Diff & Text › Console & Activity.
    $effect(applyTermFont);
    $effect(() => {
      if (!prefs.loaded || prefs.unreadable) return;
      const values: Partial<Record<LookKey, unknown>> = {};
      for (const key of LOOK_KEYS) values[key] = prefs.get(key);
      writeLookCache(values);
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

function patternsProblem(list: unknown[]): string | null {
  for (const item of list) {
    const p = item as Partial<SecretPattern> | null;
    if (!p || typeof p !== "object" || (p.kind !== "name" && p.kind !== "text") || typeof p.pattern !== "string" || !p.pattern.trim())
      return 'Expected items like { "kind": "name", "pattern": "CLIENT_ID" } or { "kind": "text", "pattern": "pk_live_\\w+" }';
    if (p.kind === "text") {
      try {
        new RegExp(p.pattern);
      } catch {
        return `“${p.pattern}” is not a regular expression`;
      }
    }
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
