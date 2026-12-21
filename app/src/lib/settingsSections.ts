// The Settings window's sections for Oxbow's own settings, which save at once to settings.json
// and reach the main window through prefs: General, Appearance, Diff and External Tools.

import { builtInFiltersGroup, textFiltersGroup } from "./settingsTextFilters";
import { ABSTRACT_PRESETS, isAbstractBackground, resolveBackgroundSource } from "./abstractBackgrounds";
import {
  backgroundIntensity, previewIntensity, saveIntensity,
  sidebarTransparency, previewSidebarTransparency, saveSidebarTransparency,
} from "./backgroundIntensity.svelte";
import { BRANCH_PALETTES, branchPaletteById } from "./branchPalettes";
import { confirm, type Request } from "./confirm.svelte";
import { mac, shortcut } from "./keys";
import { NOTIFICATION_POSITIONS, NOTIFICATION_STYLES, notificationPreviewText, type NotificationPosition, type NotificationStyle } from "./notifications";
import { activeCodeThemeSetting, prefs, selectCodeTheme } from "./prefs.svelte";
import { REPOSITORY_TAB_TAGS, TAB_TAG_COLOR_KEY, TAB_TAG_STYLE_KEY, tabTagLabelProblem, type RepositoryTabTagId, type TabTagStyle } from "./repositoryTabTags";
import { model, prefRow } from "./settingsModel.svelte";
import { REPOSITORY_TAB_TAGS_GROUP, UNDO_HISTORY_GROUP } from "./settingsNavigation";
import { opts, type Group, type Option, type Section } from "./settingsRows";
import { themeStore } from "./themeStore.svelte";
import { adjacentTheme, pickerThemes, themeFallback } from "./themePicker";
import { compareThemeNames } from "./themes";
import { tips, TIP_COUNT } from "./tips.svelte";
import type { OpenApp } from "./types";
import { channelDescription, installedVersion, updateChannels } from "./updates";
import { updates } from "./updates.svelte";

const confirmOff = () => !prefs.get("oxbow.confirm.enabled");

export function previewNotification() {
  confirm.say(
    notificationPreviewText(
      prefs.get("oxbow.notifications.position"),
      prefs.get("oxbow.notifications.style"),
    ),
    "done",
  );
}

function tabTagRequest(id: RepositoryTabTagId, original: string, { label, color }: TabTagStyle): Request {
  const invalid = tabTagLabelProblem(label);
  return {
    title: `Edit ${original} Tag`,
    body: [],
    icon: "tag",
    button: "Save",
    always: true,
    invalid,
    fields: [
      { label: "Name", text: { value: label, edit: (value) => tabTagRequest(id, original, { label: value, color }) }, error: invalid ?? undefined },
      { label: "Color", color: { value: color, edit: (value) => tabTagRequest(id, original, { label, color: value }) } },
    ],
    status: "Saving the tag…",
    recover: (failure) => ({ title: "Couldn’t save the tag", body: [failure.output], icon: "tag", tone: "err" }),
    local: {
      commands: [],
      run: async () => {
        await prefs.saveRepositoryTabTagStyle(id, { label: label.trim(), color });
        return `Saved the ${label.trim()} tag.`;
      },
    },
  };
}

/** Installed apps as popup options; an empty popup says so. */
const apps = (list: OpenApp[] | undefined): Option[] => (list?.length ? list.map((app) => ({ value: app.id, label: app.name })) : [{ value: "", label: "None found" }]);

export const generalSection: Section = {
  id: "general",
  head: "Application",
  label: "General",
  groups: () => [
    {
      title: "Startup",
      rows: [prefRow("oxbow.startup.reopenRepository", "Reopen the repository from the last session", "switch", { sub: "Otherwise Oxbow starts on the Welcome window" })],
    },
    {
      title: "Windows & Tabs",
      rows: [
        prefRow("oxbow.windows.repositoryTabs", "Show repository tabs", "switch", {
          off: () => prefs.pending("oxbow.windows.repositoryTabs"),
        }),
        prefRow("oxbow.windows.tabShortcutHints", "Tab shortcut hints", "seg", {
          options: () => [
            { value: "compact", label: "Compact" },
            { value: "hold", label: mac ? "Hold ⌘" : "Hold Ctrl" },
          ],
          off: () => !prefs.get("oxbow.windows.repositoryTabs"),
        }),
      ],
    },
    {
      title: "Learning",
      foot: "In any terminal block, click a subcommand or flag to see what it does, or a branch name or SHA to see its commit.",
      rows: [
        prefRow("oxbow.tips.show", "Show Git tips", "switch", { sub: "A short card the first time an idea matters, like a partly staged file or a detached HEAD" }),
        {
          id: "tips-again",
          label: "Closed tips",
          sub: () => `${tips.closed} of ${TIP_COUNT} closed with Got It`,
          control: { type: "button", label: "Show Again", run: () => tips.again() },
          off: () => !prefs.get("oxbow.tips.show") || !tips.closed,
        },
      ],
    },
  ],
};

export const updatesSection: Section = {
  id: "updates",
  label: "Updates",
  child: true,
  groups: () => [
    {
      title: "Version",
      detail: "updates",
      rows: [
        {
          id: "update-check",
          label: "Current version",
          sub: () => updates.problem && !updates.info ? "Couldn’t read the installed version" : installedVersion(updates.info),
          off: () => updates.loading || updates.busy || (!updates.problem && !updates.canCheck),
          control: { type: "button", label: () => updates.status?.state === "checking" ? "Checking…" : updates.problem ? "Retry" : "Check Now", run: () => updates.check() },
        },
      ],
    },
    {
      title: "Update Preferences",
      rows: [
        prefRow("oxbow.updates.autoCheck", "Check automatically", "switch", {
          sub: "At startup and every 6 hours. Downloads and installation are up to you.",
          off: () => updates.restarting,
        }),
        prefRow("oxbow.updates.channel", "Update channel", "popup", {
          options: () => updateChannels(updates.info, updates.choice),
          sub: () => channelDescription(updates.info, updates.choice),
          subTone: () => updates.unsupported ? "warn" : undefined,
          off: () => !updates.info || updates.busy || updates.installed,
        }),
      ],
    },
  ],
};

/** Shared safety groups; secrets and repository trust live with their existing handlers. */
export const confirmationGroup = (): Group => ({
  title: "Confirmations",
  foot: "With Risky only, the rest runs at once, and Activity (right-click Fetch) lists its git commands. Background fetch and read-only actions such as Copy never ask.",
  rows: [
    prefRow("oxbow.confirm.enabled", "Confirm actions before running them", "switch", { sub: "Describes the action with branch and commit names before anything changes" }),
    prefRow("oxbow.confirm.scope", "Ask for", "seg", {
      sub: "Risky: discard, reset, delete, abort, rewriting commits, push",
      off: confirmOff,
      options: () => [
        { value: "all", label: "All actions" },
        { value: "risky", label: "Risky only" },
      ],
    }),
    prefRow("oxbow.confirm.showCommand", "Show the git command", "switch", { sub: "A terminal block with the exact commands, to learn git as you go", off: confirmOff }),
    prefRow("oxbow.push.confirmForce", "Ask before force pushing", "switch", { sub: "Oxbow always force pushes with --force-with-lease" }),
  ],
});

export const recoveryGroup = (): Group => ({
  id: UNDO_HISTORY_GROUP,
  title: "Recovery",
  rows: [
    prefRow("oxbow.undo.keepDays", "Keep undo history for", "seg", {
      sub: "Snapshots kept for undoable actions in the Operation Log",
      options: () => [
        { value: 7, label: "7 days" },
        { value: 30, label: "30 days" },
        { value: 90, label: "90 days" },
      ],
    }),
    prefRow("oxbow.localHistory.keepDays", "Keep local history for", "seg", {
      sub: "Each version of a file saved between commits, by any editor, to compare or restore; up to 256 MB a repository",
      options: () => [
        { value: 0, label: "Off" },
        { value: 3, label: "3 days" },
        { value: 7, label: "7 days" },
      ],
    }),
  ],
});

const branchSwatches = BRANCH_PALETTES[0].light.lines.map((_, i) => ({ color: "var(--lane-" + i + ")" }));
const branchPaletteOptions = BRANCH_PALETTES
  .map((palette) => ({ value: palette.id, label: palette.name }))
  .sort((a, b) => compareThemeNames(a.label, b.label));

function savedTheme(slot: ReturnType<typeof activeCodeThemeSetting>) {
  const id = prefs.get(slot);
  return themeStore.resolve(id, themeFallback(slot, id));
}

export const themeSection = (openThemePicker: () => void): Section => ({
  id: "theme",
  label: "Appearance",
  groups: () => {
    return [
      {
        title: "Theme",
        preview: "theme",
        setting: {
          kind: "prefGroup", keys: ["oxbow.theme.detectSystem", "oxbow.theme.manual", "oxbow.theme.light", "oxbow.theme.dark"],
          retiredKeys: ["oxbow.theme.variant", "oxbow.theme.textContrast"],
        },
        rows: [
          prefRow("oxbow.theme.detectSystem", "Detect system color mode", "switch", {
            setting: { kind: "pref", key: "oxbow.theme.detectSystem", resetWithGroup: true },
            off: () => prefs.pending("oxbow.theme.detectSystem"),
          }),
          {
            id: "theme",
            label: "Theme",
            sub: () => {
              const key = activeCodeThemeSetting();
              return key === "oxbow.theme.manual" ? "" : key === "oxbow.theme.light" ? "For light mode" : "For dark mode";
            },
            setting: { kind: "pref", key: activeCodeThemeSetting, resetWithGroup: true },
            off: () => prefs.pending("oxbow.theme.detectSystem"),
            control: {
              type: "menu",
              dialog: openThemePicker,
              value: () => savedTheme(activeCodeThemeSetting()).name,
              step: direction => {
                const slot = activeCodeThemeSetting();
                const next = adjacentTheme(pickerThemes(themeStore.entries(), slot), savedTheme(slot).id, direction);
                if (next) selectCodeTheme(next.id);
              },
            },
          },
        ],
      },
      {
        title: "History & Branch Graph",
        foot: "Branch names pick their color. Set the production branch per repository in This Repository.",
        rows: [
          prefRow("oxbow.history.rowStyle", "History rows", "seg", {
            sub: "Two lines show branch labels, author and time under the message",
            options: () => [
              { value: "twoLines", label: "Two lines" },
              { value: "compact", label: "Compact" },
            ],
          }),
          prefRow("oxbow.branchPalette", "Branch palette", "popup", {
            stepPopupWithArrows: true,
            swatches: branchSwatches,
            sub: () => branchPaletteById(prefs.get("oxbow.branchPalette")).note,
            options: () => branchPaletteOptions,
          }),
        ],
      },
      {
        title: "Notifications",
        preview: "notifications",
        rows: [
          prefRow("oxbow.notifications.position", "Position", "popup", {
            sub: "Where floating notifications appear",
            stepPopupWithArrows: true,
            control: {
              type: "popup",
              options: () => [...NOTIFICATION_POSITIONS],
              get: () => prefs.get("oxbow.notifications.position"),
              set: (value) => {
                void prefs.set("oxbow.notifications.position", value as NotificationPosition);
                previewNotification();
              },
            },
          }),
          prefRow("oxbow.notifications.style", "Style", "popup", {
            sub: "Color surface of floating notifications",
            stepPopupWithArrows: true,
            control: {
              type: "popup",
              options: () => [...NOTIFICATION_STYLES],
              get: () => prefs.get("oxbow.notifications.style"),
              set: (value) => {
                void prefs.set("oxbow.notifications.style", value as NotificationStyle);
                previewNotification();
              },
            },
          }),
        ],
      },
      {
        id: REPOSITORY_TAB_TAGS_GROUP,
        title: "Repository Tab Tags",
        setting: {
          kind: "prefGroup", keys: [TAB_TAG_STYLE_KEY, TAB_TAG_COLOR_KEY],
          resetWarning: "Your custom tag names and colors will be removed.",
        },
        rows: REPOSITORY_TAB_TAGS.map(({ id }) => {
          const style = prefs.repositoryTabTagStyle(id);
          return {
            id: `repository-tab-tag:${id}`,
            label: style.label,
            swatch: style.color,
            control: {
              type: "button",
              label: "Edit…",
              ariaLabel: `Edit ${style.label} Tag`,
              run: (event) => {
                event.currentTarget.focus();
                void confirm.run(tabTagRequest(id, style.label, style));
              },
            },
          };
        }),
      },
      {
        title: "Background",
        setting: { kind: "prefGroup", keys: ["oxbow.background.source", "oxbow.background.image", "oxbow.background.intensity", "oxbow.background.sidebarTransparency", "oxbow.background.tagEcho"] },
        preview: "background",
        rows: [
          prefRow("oxbow.background.source", "Background", "popup", {
            setting: { kind: "pref", key: "oxbow.background.source", resetWithGroup: true },
            control: {
              type: "popup",
              options: () => [
                { value: "none", label: "None" },
                ...ABSTRACT_PRESETS.map((preset) => ({ value: preset.id, label: preset.name })),
                { value: "custom", label: "Custom image" },
              ],
              get: () => resolveBackgroundSource(prefs.get("oxbow.background.source")),
              set: (value) => prefs.set("oxbow.background.source", value as never),
            },
          }),
          {
            id: "oxbow.background.image",
            label: "Custom image",
            setting: { kind: "pref", key: "oxbow.background.image", resetWithGroup: true },
            control: { type: "value", text: () => prefs.get("oxbow.background.image") || "None" },
          },
          {
            id: "oxbow.background.intensity",
            label: "Intensity",
            setting: { kind: "pref", key: "oxbow.background.intensity", resetWithGroup: true },
            off: () => resolveBackgroundSource(prefs.get("oxbow.background.source")) === "none",
            control: { type: "range", min: 0, max: 100, step: 1, suffix: "%", get: () => backgroundIntensity.value ?? prefs.get("oxbow.background.intensity"), set: previewIntensity, commit: () => { void saveIntensity(); } },
          },
          {
            id: "oxbow.background.sidebarTransparency",
            label: "Sidebar transparency",
            sub: "Controls how much of the background shows through the frosted-glass sidebar.",
            setting: { kind: "pref", key: "oxbow.background.sidebarTransparency", resetWithGroup: true },
            off: () => resolveBackgroundSource(prefs.get("oxbow.background.source")) === "none",
            control: { type: "range", min: 0, max: 100, step: 1, suffix: "%", get: () => sidebarTransparency.value ?? prefs.get("oxbow.background.sidebarTransparency"), set: previewSidebarTransparency, commit: () => { void saveSidebarTransparency(); } },
          },
          prefRow("oxbow.background.tagEcho", "Echo repository & tab tag", "switch", {
            setting: { kind: "pref", key: "oxbow.background.tagEcho", resetWithGroup: true },
            sub: "Subtly adapts the composition per repository and harmonizes with its tab or project tag color.",
            off: () => !isAbstractBackground(resolveBackgroundSource(prefs.get("oxbow.background.source"))),
          }),
        ],
      },
    ];
  },
});

export const fontsSection: Section = {
  id: "fonts",
  label: "Fonts & Spacing",
  child: true,
  groups: () => [
    {
      title: "Code Text",
      preview: "diff",
      rows: [
        prefRow("oxbow.text.font", "Font", "popup", {
          sub: "Monospaced fonts installed on this computer",
          options: () => opts(...new Set(["SF Mono", ...model.fonts])),
        }),
        prefRow("oxbow.text.fontSize", "Size", "popup", { options: () => opts(10, 11, 12, 13, 14, 15, 16, 17, 18, 20, 22, 24) }),
        prefRow("oxbow.text.lineHeight", "Line height", "popup", {
          sub: () => `${Math.round(prefs.get("oxbow.text.fontSize") * prefs.get("oxbow.text.lineHeight"))} px per line at size ${prefs.get("oxbow.text.fontSize")}`,
          options: () => opts(1.2, 1.4, 1.5, 1.6, 1.8, 2),
        }),
        prefRow("oxbow.text.tabWidth", "Tab width", "popup", { options: () => opts(2, 4, 8) }),
      ],
    },
    {
      title: "Console & Activity",
      preview: "console",
      rows: [
        prefRow("oxbow.console.font", "Font", "popup", {
          sub: "Of git commands and their output, also in the sheets",
          options: () => [{ value: "", label: "Same as Code Text" }, ...opts(...new Set(["SF Mono", ...model.fonts]))],
        }),
        prefRow("oxbow.console.fontSize", "Size", "popup", { options: () => opts(10, 11, 12, 13, 14, 15, 16, 17, 18) }),
        prefRow("oxbow.console.lineHeight", "Line height", "popup", {
          sub: () => `${Math.round(prefs.get("oxbow.console.fontSize") * prefs.get("oxbow.console.lineHeight"))} px per line at size ${prefs.get("oxbow.console.fontSize")}`,
          options: () => opts(1.2, 1.4, 1.5, 1.6, 1.8, 2),
        }),
      ],
    },
  ],
};

export const diffSection: Section = {
  id: "diff",
  label: "Diff",
  groups: () => [
    {
      title: "Layout",
      rows: [
        prefRow("oxbow.diff.layout", "Layout", "seg", {
          sub: "Side by Side puts the old lines next to the new ones",
          options: () => [
            { value: "unified", label: "Unified" },
            { value: "split", label: "Side by Side" },
          ],
        }),
        prefRow("oxbow.diff.view", "Show", "seg", {
          sub: "The default for History, Changes and Stashes",
          options: () => [
            { value: "changes", label: "Changes only" },
            { value: "full", label: "Full file" },
          ],
        }),
        prefRow("oxbow.diff.contextLines", "Context lines", "popup", { sub: "Unchanged lines kept around each change", options: () => opts(1, 3, 5, 10) }),
      ],
    },
    {
      title: "Display",
      rows: [
        prefRow("oxbow.diff.wrap", "Wrap long lines", "switch", { sub: () => `Off, long lines run on and scroll sideways${shortcut("wrap") ? ` · ${shortcut("wrap")}` : ""}` }),
        prefRow("oxbow.diff.wordHighlight", "Highlight changed words", "switch"),
        prefRow("oxbow.diff.renderIndicators", "Show + and − markers", "switch"),
        prefRow("oxbow.diff.boldFileNames", "Bold file names", "switch", {
          sub: "In diff file headers; folder paths stay regular",
        }),
      ],
    },
    {
      id: "diff-limits",
      title: "File Folding & Large Diffs",
      rows: [
        prefRow("oxbow.diff.files", "Files of a commit", "seg", {
          sub: "Smart folds long, generated, deleted and binary files",
          options: () => [
            { value: "smart", label: "Smart" },
            { value: "expanded", label: "Expanded" },
            { value: "collapsed", label: "Collapsed" },
          ],
        }),
        prefRow("oxbow.diff.foldOver", "Fold diffs longer than", "popup", {
          off: () => prefs.get("oxbow.diff.files") !== "smart",
          options: () => [100, 300, 1000].map((value) => ({ value, label: `${value} lines` })),
        }),
        prefRow("oxbow.diff.maxLines", "Hide diffs longer than", "popup", {
          sub: "A bigger diff waits for Show Diff Anyway, so History stays fast",
          options: () => [
            ...[1000, 5000, 20000].map((value) => ({ value, label: `${value.toLocaleString("en-US")} lines` })),
            { value: 0, label: "Never" },
          ],
        }),
      ],
    },
    {
      title: "Blame",
      rows: [
        prefRow("oxbow.blame.ignoreWhitespace", "Ignore whitespace changes", "switch", {
          sub: "A line whose only change was whitespace keeps the commit before it (git blame -w)",
        }),
        prefRow("oxbow.blame.ignoreRevs", "Skip the commits of .git-blame-ignore-revs", "switch", {
          sub: "Reformatting and the like listed there, as GitHub does; or the file blame.ignoreRevsFile names",
        }),
      ],
    },
  ],
};

export const filtersSection: Section = {
  id: "filters",
  label: "Text Filters",
  child: true,
  groups: () => [builtInFiltersGroup(), textFiltersGroup()],
};

export const integrationsSection: Section = {
  id: "integrations",
  label: "External Tools",
  groups: () => [
    {
      title: "Open In",
      rows: [
        prefRow("oxbow.openIn.editor", "Editor", "popup", {
          sub: () => {
            if (model.git && !model.git.editors.length) return "No supported editor found";
            const editor = prefs.get("oxbow.openIn.editor") || model.git?.defaultEditor;
            if (!editor && model.git) return "Choose an editor to open files from the diff";
            if (editor === "eclipse" || editor === "visualstudio") return "Opens the file without jumping to a line";
            return "The ↗ button on a file’s diff opens it at its first change; a click on a line number opens it at that line";
          },
          off: () => !model.git?.editors.length,
          control: {
            type: "popup",
            options: () => {
              const options = apps(model.git?.editors);
              return model.git?.editors.length && !model.git.defaultEditor
                ? [{ value: "", label: "Choose an editor" }, ...options]
                : options;
            },
            get: () => prefs.get("oxbow.openIn.editor") || model.git?.defaultEditor || "",
            set: (value) => prefs.set("oxbow.openIn.editor", String(value)),
          },
        }),
        prefRow("oxbow.windows.showOpenInEditor", "Show Open in Editor button", "switch", {
          sub: "Adds a button to the repository toolbar next to the branch picker.",
        }),
        prefRow("oxbow.openIn.terminal", "Terminal", "popup", {
          sub: () => (model.git && !model.git.terminals.length ? "No terminal Oxbow knows is installed" : "Right-click the repository in the sidebar › Open in Terminal"),
          off: () => !model.git?.terminals.length,
          control: {
            type: "popup",
            options: () => apps(model.git?.terminals),
            get: () => prefs.get("oxbow.openIn.terminal") || model.git?.terminals[0]?.id || "",
            set: (value) => prefs.set("oxbow.openIn.terminal", String(value)),
          },
        }),
      ],
    },
  ],
};
