<script lang="ts">
  // The Settings window (⌘,): sections on the left, grouped rows of controls on the right, in
  // the layout of the Settings design. Oxbow's own settings save at once to settings.json and
  // reach the main window through prefs; Git's own (identity, pull, default branch…) are written
  // to ~/.gitconfig or .git/config with `git config`, so a terminal sees the same. The sections
  // are in settingsSections.ts, settingsGit.ts and settingsKeys.svelte.ts, a row's control in
  // SettingsRow.svelte.

  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { followBackgroundStatus } from "./background.svelte";
  import {
    backgroundIntensity, discardIntensity, saveIntensity,
    sidebarTransparency, discardSidebarTransparency, saveSidebarTransparency,
  } from "./backgroundIntensity.svelte";
  import { listen } from "@tauri-apps/api/event";
  import { untrack, onDestroy } from "svelte";
  import { beforeUpdateRestart } from "./updateRestart.svelte";
  import { api } from "./api";
  import ConfirmSheet from "./ConfirmSheet.svelte";
  import { confirm } from "./confirm.svelte";
  import BackgroundChoices from "./BackgroundChoices.svelte";
  import DiffPreview from "./DiffPreview.svelte";
  import GitHubSignIn from "./GitHubSignIn.svelte";
  import GitLabSignIn from "./GitLabSignIn.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { prefs, type PrefKey } from "./prefs.svelte";
  import { accountsSection, gitSection, repoSection, safetySection } from "./settingsGit";
  import { branchesSection } from "./settingsBranches";
  import SettingsJson from "./SettingsJson.svelte";
  import { keySearch, keysSection } from "./settingsKeys.svelte";
  import { config, copy, defaultLabel, load, model } from "./settingsModel.svelte";
  import RepoFileEditor from "./RepoFileEditor.svelte";
  import { closeRepoFile, forgetRepoFiles, loadRepoFiles, repoFiles, repoFilesSection } from "./repoFileState.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import SettingGear from "./SettingGear.svelte";
  import ThemePicker from "./ThemePicker.svelte";
  import SettingsRow from "./SettingsRow.svelte";
  import { confirmSettingReset } from "./settingsReset";
  import { groupResetKeys, prefKey, text, type Group, type PrefGroup, type Row, type Section } from "./settingsRows";
  import { diffSection, filtersSection, fontsSection, generalSection, integrationsSection, previewNotification, themeSection, updatesSection } from "./settingsSections";
  import ShortcutSearch from "./ShortcutSearch.svelte";
  import { shortcutEdit } from "./shortcutEdit.svelte";
  import { commandsSection } from "./settingsCommands";
  import UpdateStatusPanel from "./UpdateStatusPanel.svelte";
  import { filterGroup, highlightTerms, searchTerms, storedSetting } from "./settingsSearch";
  import { REPOSITORY_TAB_TAGS_GROUP, settingsRoute, settingsSection } from "./settingsNavigation";

  function disposeOnClose(registration: Promise<() => void>) {
    const stop = registration.catch(() => undefined);
    onDestroy(() => { void stop.then(unlisten => unlisten?.()).catch(() => {}); });
  }

  // A close can arrive before the Intensity slider's final change event.
  let closingIntensity = false;
  const closing = getCurrentWindow().onCloseRequested(async (event) => {
    if (!backgroundIntensity.saving && !sidebarTransparency.saving) return;
    event.preventDefault();
    if (closingIntensity) return;
    closingIntensity = true;
    try {
      let saved = true;
      while (backgroundIntensity.saving || sidebarTransparency.saving) {
        if (backgroundIntensity.saving) {
          const ok = await saveIntensity();
          saved &&= ok;
        }
        if (sidebarTransparency.saving) {
          const ok = await saveSidebarTransparency();
          saved &&= ok;
        }
      }
      if (saved) await getCurrentWindow().destroy();
    } finally { closingIntensity = false; }
  });
  const flushIntensity = () => { void saveIntensity(); void saveSidebarTransparency(); };
  disposeOnClose(closing);
  window.addEventListener("blur", flushIntensity);
  onDestroy(() => {
    window.removeEventListener("blur", flushIntensity);
    flushIntensity();
  });

  // The graph palette is also visible in search results without BackgroundChoices.
  followBackgroundStatus();
  api.monospaceFonts().then((list) => (model.fonts = list), () => {});
  load();
  disposeOnClose(listen("repo-changed", () => {
    confirm.cancel();
    editing = null;
    load();
  }));
  disposeOnClose(listen("account-changed", () => load()));
  disposeOnClose(listen("trust-changed", () => load()));

  let themePicker: ThemePicker;
  const sections: Section[] = [
    generalSection, updatesSection, themeSection(() => themePicker.open()), fontsSection,
    diffSection, filtersSection, gitSection, branchesSection, accountsSection, safetySection,
    keysSection, integrationsSection, commandsSection, repoSection, repoFilesSection,
  ];

  const shownSections = $derived(sections.filter((s) => (s.id !== "repo" && s.id !== "repoFiles") || model.repo));
  const labelOf = (section: Section) => (section.id === "repo" ? (model.repo?.name ?? "") : section.label);

  let sidebar: HTMLDivElement;
  const mac = navigator.platform.startsWith("Mac");
  const version = (window as Window & { __OXBOW_SETTINGS_VERSION__?: string }).__OXBOW_SETTINGS_VERSION__;

  // Back and Forward walk the sections visited, like System Settings.
  const initial = settingsRoute(location.hash);
  const lastSectionKey = "oxbow.settings.lastSection";
  function startSection() {
    if (location.hash === "#settings") {
      try {
        const last = localStorage.getItem(lastSectionKey);
        if (last && sections.some((section) => section.id === last)) return last;
      } catch { /* Storage can be unavailable in a private webview. */ }
    }
    return initial?.section ?? "general";
  }
  let visited = $state([{ id: startSection(), top: 0 }]);
  let at = $state(0);
  const current = $derived(shownSections.find((s) => s.id === visited[at].id) ?? shownSections[0]);
  let pendingGroup = $state(initial?.group);
  let pendingTop = $state<number>();
  let tagsExpanded = $state(initial?.group === REPOSITORY_TAB_TAGS_GROUP);
  let themePreview = $state(false);
  let navigationRevision = $state(0);
  let scroll = $state<HTMLDivElement>();
  const terms = $derived(searchTerms(model.query));
  const searching = $derived(terms.length > 0 || model.changedOnly);

  let jump = $state<HTMLButtonElement>();
  let jumpOpen = $state(false);

  $effect(() => {
    if (model.loading || searching) return;
    sidebar.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
    try {
      localStorage.setItem(lastSectionKey, current.id);
    } catch { /* Remembering the page is optional. */ }
  });

  function rememberPosition() {
    jumpOpen = false;
    if (scroll && !searching) visited[at].top = scroll.scrollTop;
  }

  function search(query: string, changedOnly = model.changedOnly) {
    rememberPosition();
    model.query = query;
    model.changedOnly = changedOnly;
    pendingGroup = undefined;
    pendingTop = searching ? 0 : visited[at].top;
  }

  function travel(index: number) {
    rememberPosition();
    at = index;
    pendingGroup = undefined;
    pendingTop = visited[at].top;
  }

  function go(id: string, group?: string, keepFile = false) {
    rememberPosition();
    navigationRevision++;
    menu = null;
    const showChangedKeys = model.changedOnly;
    model.query = "";
    model.changedOnly = false;
    json = false;
    shortcutEdit.cancel();
    if (repoFiles.open && !keepFile) closeRepoFile();
    if (id === "repoFiles") loadRepoFiles();
    if (group === REPOSITORY_TAB_TAGS_GROUP) tagsExpanded = true;
    if (id === "keys" && group) Object.assign(keySearch, { query: "", stroke: null, record: false, changedOnly: showChangedKeys });
    if (id !== visited[at].id) {
      visited = [...visited.slice(0, at + 1), { id, top: 0 }];
      at = visited.length - 1;
    }
    pendingGroup = group;
    pendingTop = 0;
  }

  disposeOnClose(listen<string>("settings-section", (event) => {
    const destination = settingsSection(event.payload);
    if (destination) go(destination.section, destination.group);
  }));

  const stored = (key: string) => prefs.hasStored(key);
  const pages = $derived((searching ? shownSections : [current]).map(section => ({ section, groups: section.groups() })));
  const shown = $derived.by(() => {
    return pages.flatMap(({ section, groups }) => groups.flatMap((source, i) => {
      const label = section.id === "repo" || section.id === "repoFiles" ? `This Repository · ${labelOf(section)}` : labelOf(section);
      const group = searching ? filterGroup(label, source, terms, model.changedOnly ? stored : undefined) : source;
      if (!group) return [];
      const key = group.id ?? section.id + "-" + i;
      const title = searching ? [label, group.title].filter(Boolean).join(" · ") : group.title;
      const collapsed = !searching && group.id === REPOSITORY_TAB_TAGS_GROUP && !tagsExpanded;
      const rows = collapsed ? [tagSummary(group.rows)]
        : !searching && group.collapsed?.() ? group.rows.slice(0, 1) : group.rows;
      return [{ ...group, key, title, section, rows }];
    }));
  });
  const hits = $derived(new Set(shown.map((group) => group.section.id)));

  const suggested = $derived.by(() => {
    if (shown.length || model.changedOnly || !terms.length) return [];
    const words = terms.filter((word) => word.length >= 3);
    return pages.filter(({ section, groups }) => {
      const topics = [labelOf(section), ...groups.map((group) => group.title)].join(" ").toLowerCase();
      return words.some((word) => topics.includes(word));
    }).slice(0, 3).map(page => page.section);
  });

  // Apply the position after the new section is rendered, including late repository data.
  $effect(() => {
    if (!scroll || confirm.request) return;
    if (pendingTop !== undefined) {
      scroll.scrollTop = pendingTop;
      pendingTop = undefined;
    }
    if (!pendingGroup || !shown.some((group) => group.key === pendingGroup)) return;
    const heading = document.getElementById(pendingGroup);
    if (!heading) return;
    pendingGroup = undefined;
    heading.scrollIntoView({ block: "start" });
    heading.focus({ preventScroll: true });
  });

  function tagSummary(rows: Row[]): Row {
    return {
      id: "tag-summary",
      label: "Repository Tab Tags",
      swatches: rows.map((row) => ({ label: text(row.label), color: row.swatch! })),
      control: {
        type: "button", label: "Customize…", ariaLabel: "Customize repository tab tags",
        run: () => {
          tagsExpanded = true;
          pendingGroup = REPOSITORY_TAB_TAGS_GROUP;
        },
      },
    };
  }

  // A text value being edited.
  let editing = $state<{ id: string; value: string } | null>(null);

  // The gear for a group or row, or a right click on a row.
  let menu = $state<{ x: number; y: number; row: Row; anchor?: HTMLButtonElement } | null>(null);

  function openMenu(row: Row, x: number, y: number, anchor?: HTMLButtonElement) {
    if (!row.setting && !row.more) return;
    menu = { x, y, row, anchor };
  }

  function closeMenu() {
    const anchor = menu?.anchor;
    menu = null;
    if (document.hasFocus()) anchor?.focus({ preventScroll: true });
  }

  function resetGroupSetting(setting: PrefGroup, label: string) {
    const { keys, resetWarning } = setting;
    const resetKeys = groupResetKeys(setting);
    const beforeReset = () => {
      if (keys.includes("oxbow.background.intensity")) discardIntensity();
      if (keys.includes("oxbow.background.sidebarTransparency")) discardSidebarTransparency();
    };
    if (resetWarning) return confirmSettingReset(resetKeys, label, resetWarning, beforeReset);
    return prefs.resetGroup(resetKeys, beforeReset);
  }

  function menuEntries(row: Row): MenuEntry[] {
    const entries: MenuEntry[] = [];
    const setting = row.setting;
    if (setting?.kind === "pref" || setting?.kind === "prefGroup") {
      const keys = (): readonly PrefKey[] => setting.kind === "pref" ? [prefKey(setting.key)] : setting.keys;
      const fallback = defaultLabel(row);
      if (fallback) entries.push({ kind: "note", label: "Default: " + fallback });
      entries.push(
        { kind: "item", label: "Copy Setting ID", icon: menuIcons.copy, run: () => copy(row.id, keys().join("\n")) },
        { kind: "item", label: "Copy Setting as JSON", icon: "file-json", run: () => copy(row.id, keys().map((key) => `"${key}": ${JSON.stringify(prefs.get(key))}`).join(",\n")) },
        { kind: "item", label: "Edit in settings.json", icon: menuIcons.edit, run: openJson },
      );
      if (setting.kind === "prefGroup" || !setting.resetWithGroup) {
        const storedKeys = setting.kind === "prefGroup" ? groupResetKeys(setting) : keys();
        entries.push({ kind: "sep" }, {
          kind: "item",
          label: "Reset Setting",
          icon: "rotate-ccw",
          off: !storedKeys.some((key) => prefs.hasStored(key)),
          run: () => setting.kind === "pref" ? prefs.reset(prefKey(setting.key)) : resetGroupSetting(setting, text(row.label)),
        });
      }
    } else if (setting?.kind === "git") {
      const commands = setting.commands();
      entries.push(
        { kind: "note", label: `${setting.scope === "global" ? "Git’s own setting, in ~/.gitconfig" : "Git’s own setting, in .git/config"}:` },
        ...commands.map((line): MenuEntry => ({ kind: "note", label: `$ ${line}` })),
        { kind: "item", label: commands.length > 1 ? "Copy Commands" : "Copy Command", icon: menuIcons.copy, run: () => copy(row.id, commands.join("\n")) },
      );
      if (setting.keys.some((key) => config(setting.scope, key) !== undefined)) {
        entries.push({ kind: "sep" }, { kind: "item", label: "Reset to Git’s Default", icon: menuIcons.reset, run: () => setting.reset() });
      }
    }
    const more = row.more?.() ?? [];
    if (more.length && entries.length) entries.push({ kind: "sep" });
    return [...entries, ...more];
  }

  // settings.json as text, like VS Code.
  let json = $state(false);
  let openingJson = $state(false);
  let jsonFolder = $state("");
  let jsonText = $state("");
  let jsonBaseline = $state<{ raw: string | null; text: string }>({ raw: null, text: "" });
  onDestroy(beforeUpdateRestart(() => {
    if (backgroundIntensity.saving || sidebarTransparency.saving) return "Finish saving your settings before restarting to install the update.";
    if (jsonText !== jsonBaseline.text || editing || Object.keys(repoFiles.drafts).length) return "Save or discard your edits in Settings before restarting to install the update.";
    return null;
  }));

  // Repository Files: the file open in its editor, and the list read afresh for another
  // repository, whose drafts don't carry over.
  const fileOpen = $derived(!searching && !json && current.id === "repoFiles" ? repoFiles.open : null);
  const openFile = $derived(fileOpen ? repoFiles.list?.files.find((f) => f.kind === fileOpen) : undefined);
  let filesFor: string | null = null;
  $effect(() => {
    const path = model.repo?.path ?? null;
    untrack(() => {
      if (path === filesFor) return;
      filesFor = path;
      forgetRepoFiles(path);
      if (path) loadRepoFiles();
    });
  });
  // Edit in a row found by the search opens the section too.
  $effect(() => {
    const open = repoFiles.open;
    untrack(() => {
      if (open && (current.id !== "repoFiles" || searching)) go("repoFiles", undefined, true);
    });
  });

  function back() {
    if (fileOpen) closeRepoFile();
    else travel(at - 1);
  }

  async function openJson() {
    if (openingJson) return;
    openingJson = true;
    menu = null;
    try {
      await Promise.all([
        readJson(),
        api.settingsLocation().then(({ folder }) => { jsonFolder = folder; }),
      ]);
      json = true;
    } catch (err) {
      confirm.fail(err);
    } finally {
      openingJson = false;
    }
  }

  async function readJson() {
    await saveIntensity();
    await prefs.settleWrites();
    const raw = await api.settingsText();
    // CodeMirror uses LF; keep the disk text for the Save comparison.
    const text = raw?.replace(/\r\n?/g, "\n") ?? "{}\n";
    jsonBaseline = { raw, text };
    jsonText = text;
  }

  /** What the Settings window calls an Oxbow setting, for the note when it couldn't be saved. */
  function prefLabel(key: PrefKey): string | null {
    for (const section of sections)
      for (const group of section.groups()) {
        for (const row of group.rows) if (row.setting?.kind === "pref" && prefKey(row.setting.key) === key) return text(row.label);
        if (group.title && group.setting?.keys.includes(key)) return group.title;
      }
    return null;
  }
  const failedLabel = $derived(prefs.failure ? prefLabel(prefs.failure.key) : null);

  const revealLabel = mac ? "Reveal in Finder" : navigator.platform.startsWith("Win") ? "Show in Explorer" : "Open Containing Folder";

  function reveal() {
    api.revealSettings().catch((err) => confirm.fail(err));
  }

  /** A path typed into a shell, with ~ left unquoted. */
  const shellPath = (path: string) => path.replace(/[^\w@%+=:,./~-]/g, "\\$&");

  /** Whether there is anything to restore; a file Oxbow can't read counts too. */
  // settings.json that can't be read can still be moved aside.
  const customized = $derived(prefs.customized || !!prefs.unreadable || (json && jsonBaseline.text.trim() !== "{}"));

  async function restoreDefaults() {
    const where = await api.settingsLocation().catch(() => ({ file: "settings.json", backup: "settings.backup.json" }));
    const reopen = async () => {
      if (json) await readJson();
      await prefs.reload();
    };
    await confirm.run({
      title: "Restore the default settings?",
      body: [
        "Every Oxbow setting goes back to its default. Git’s own settings (identity, pull, default branch, signing) stay as they are in ~/.gitconfig and .git/config. The current file is kept as ",
        { code: "settings.backup.json" },
        ".",
      ],
      icon: "reset",
      button: "Restore Defaults",
      danger: true,
      status: "Restoring the default settings…",
      local: {
        commands: [`mv ${shellPath(where.file)} ${shellPath(where.backup)}`],
        comment: "Oxbow does this itself; no git command runs",
        run: async () => {
          discardIntensity();
          discardSidebarTransparency();
          await prefs.settleWrites();
          await api.restoreDefaultSettings();
          await reopen();
          return "Settings are back to their defaults.";
        },
      },
      undo: () => ({
        title: "Put back the settings you had?",
        body: ["The settings from before Restore Defaults come back from ", { code: "settings.backup.json" }, "."],
        icon: "undo",
        button: "Put Back",
        status: "Putting the settings back…",
        local: {
          commands: [`mv ${shellPath(where.backup)} ${shellPath(where.file)}`],
          comment: "Oxbow does this itself; no git command runs",
          run: async () => {
            await api.restoreSettingsBackup();
            await reopen();
            return "Your settings are back.";
          },
        },
      }),
    });
  }
</script>

<svelte:window
  onfocus={() => {
    if (model.loading || repoFiles.loading) return;
    void prefs.reload();
    load();
    if (model.repo && !repoFiles.open) loadRepoFiles();
  }}
/>

<div class={["settings", { mac }]}>
  <nav aria-label="Settings sections">
    <div class="lights" data-tauri-drag-region></div>
    <div class="filters">
      <label class="search search-control">
        <LucideIcon name="search" size={13} />
        <!-- svelte-ignore a11y_autofocus -->
        <input type="search" aria-label="Search settings" disabled={json} placeholder="Search settings" value={model.query} oninput={(event) => search(event.currentTarget.value)} spellcheck="false" autofocus={!initial?.group} />
        {#if model.query && !json}<button type="button" class="clear" onclick={() => search("")} aria-label="Clear the filter" data-tooltip="Clear the filter"><LucideIcon name="x" size={13} /></button>{/if}
      </label>
      <button class={["button small changed", { on: model.changedOnly }]} aria-label="Changed settings" disabled={json} aria-pressed={model.changedOnly}
        data-tooltip="Show settings saved in settings.json" onclick={() => search(model.query, !model.changedOnly)}>Changed</button>
    </div>
    <div class="sections" bind:this={sidebar}>
      {#each shownSections as section (section.id)}
        {#if section.head}<div class="head">{section.head}</div>{/if}
        <button
          class={["section", {
            child: section.child,
            current: !searching && !json && section.id === current.id,
            match: searching && hits.has(section.id),
          }]}
          aria-current={!searching && !json && section.id === current.id ? "page" : undefined}
          onclick={() => go(section.id)}
        >
          <LucideIcon name={section.id} />
          <span class="label">{labelOf(section)}</span>
        </button>
      {/each}
    </div>
    <div class="support">
      <button type="button" class="section" onclick={() => api.openOxbowGitHub().catch((err) => confirm.fail(err))}>
        <span class="github"><LucideIcon name="github" size={16} /></span>
        GitHub
      </button>
      <button type="button" class="section" onclick={() => api.reportOxbowBug().catch((err) => confirm.fail(err))}>
        <LucideIcon name="bug" />
        Report a Bug
      </button>
      {#if version}
        <div class="version">{version}</div>
      {/if}
    </div>
  </nav>

  <div class="content">
    <header data-tauri-drag-region>
      <div class="nav-buttons">
        <button class="toolbar-control" aria-label="Back" disabled={(at === 0 && !fileOpen) || searching || json} onclick={back}>
          <LucideIcon name="chevron-left" size={14} />
        </button>
        <button class="toolbar-control" aria-label="Forward" disabled={at === visited.length - 1 || searching || json} onclick={() => travel(at + 1)}>
          <LucideIcon name="chevron-right" size={14} />
        </button>
      </div>
      {#if fileOpen}
        <h1 data-tauri-drag-region>
          <button class="crumb" onclick={closeRepoFile}>Repository Files</button> <LucideIcon name="chevron-right" size={12} /> <span class="path">{openFile?.path ?? ""}</span>
        </h1>
        {#if openFile?.exists}
          <button class="folder" onclick={() => api.revealFile(openFile.path).catch((err) => confirm.fail(err))} data-tooltip={revealLabel} aria-label={revealLabel}>
            <LucideIcon name="folder-open" size={14} />
          </button>
        {/if}
      {:else if json}
        <div class="json-title">
          <h1 data-tauri-drag-region><LucideIcon name="file-json" size={16} color="var(--icon)" /> settings.json</h1>
          <button class="folder" onclick={reveal} data-tooltip="Open Containing Folder" aria-label="Open Containing Folder">
            <LucideIcon name="folder-open" size={14} />
          </button>
          <span class="json-folder selectable" data-tooltip={jsonFolder}>{jsonFolder}</span>
        </div>
      {:else if !searching && (shown.length >= 4 || (current.id === "keys" && shown.length > 1))}
        <h1 data-tauri-drag-region>
          <button class="jump-title" bind:this={jump} aria-expanded={jumpOpen} aria-haspopup="menu"
            data-tooltip="Jump to a group" onclick={() => (jumpOpen = true)}>
            <span>{labelOf(current)}</span><LucideIcon name="chevron-down" size={14} color="var(--icon)" />
          </button>
        </h1>
        {#if jumpOpen && jump}
          <Menu
            x={jump.getBoundingClientRect().left} y={jump.getBoundingClientRect().bottom + 4}
            anchored belowAnchor label="Jump to a group" onClose={() => { jumpOpen = false; jump?.focus(); }}
            entries={shown.filter(g => g.title && g.detail !== "shortcutSearch").map(g => ({
              kind: "item", label: g.title!, run: () => { pendingGroup = g.key; },
            }))}
          />
        {/if}
      {:else}
        <h1 data-tauri-drag-region>{model.changedOnly ? "Changed" : searching ? "Search" : labelOf(current)}</h1>
      {/if}
      <span class="spacer" data-tauri-drag-region></span>
      {#if !fileOpen}
        <button class="button pill" onclick={restoreDefaults} disabled={!customized} data-tooltip={customized ? "Put every Oxbow setting back to its default. Git’s own settings stay as they are" : "Every Oxbow setting is at its default"}>
          <LucideIcon name="rotate-ccw" size={14} color="var(--icon)" />Restore defaults
        </button>
        {#if json}
          <button class="button pill" onclick={() => (json = false)} data-tooltip="Back to the Settings window">
            <LucideIcon name="list" size={14} color="var(--icon)" />Open Settings UI
          </button>
        {:else}
          <button class="button pill" onclick={openJson} disabled={openingJson} data-tooltip="The same settings as a JSON file">
            <LucideIcon name="file-json" size={14} color="var(--icon)" />Edit in settings.json
          </button>
        {/if}
      {/if}
    </header>

    {#if json}
      <SettingsJson bind:text={jsonText} bind:baseline={jsonBaseline} />
    {:else if fileOpen}
      {#key fileOpen}
        <RepoFileEditor kind={fileOpen} gitlab={repoFiles.list?.gitlab ?? false} />
      {/key}
    {:else}
      <div class={["scroll", { diffOverview: !searching && current.id === "diff" }]} bind:this={scroll}>
        {#if model.problem}<p class="problem" role="alert">{model.problem}</p>{/if}
        {#if !searching && current.id === "repoFiles" && repoFiles.problem}<p class="problem" role="alert">{repoFiles.problem}</p>{/if}
        {#if prefs.failure}
          <p class="problem with-actions" role="alert">
            <span class="grow">Couldn’t save {failedLabel ? `“${failedLabel}”` : prefs.failure.key}, so it is back to how it was. {prefs.failure.error}</span>
            <button class="button small" onclick={() => prefs.retry()}>Try Again</button>
            <button class="close" onclick={() => (prefs.failure = null)} aria-label="Close" data-tooltip="Close">
              <LucideIcon name="x" size={14} />
            </button>
          </p>
        {:else if prefs.unreadable}
          <p class="problem with-actions" role="alert">
            <span class="grow">Oxbow is using the default settings. {prefs.unreadable}</span>
            <button class="button small" onclick={openJson}>Edit in settings.json</button>
          </p>
        {/if}

        {#if !searching && current.id === "filters"}
          <p class="section-note">Use the Text menu in a diff to turn filters on or off for that tab. Choose Save as Default to apply them to new tabs. These filters are marked Default below.</p>
        {:else if !searching && current.id === "repoFiles"}
          <p class="section-note">These files are committed, so everyone who clones the repository gets them. Save only writes the file: it shows up in Changes, and you commit it yourself.</p>
        {/if}
        {#each shown as group (group.key)}
          {#if !searching && group.detail === "shortcutSearch"}
            {@render groupHeading(group)}
            <ShortcutSearch empty={shown.length === 1} />
          {:else}
            <section>
              {@render groupHeading(group)}
              {#if group.preview === "background" && (!searching || group.rows.some(row => row.id === "oxbow.background.source" || row.id === "oxbow.background.image"))}<div class="background-choices"><BackgroundChoices /></div>{/if}
              {#if group.rows.length}
                <div class="settings-panel">
                  {#each group.rows as row (row.id)}
                    {#if searching || group.preview !== "background" || row.id === "oxbow.background.intensity" || row.id === "oxbow.background.sidebarTransparency" || row.id === "oxbow.background.tagEcho"}
                      <SettingsRow
                        {row} {terms} {navigationRevision} bind:editing
                        changed={storedSetting(row.setting, stored) || row.changed?.()}
                        menuOn={menu?.row.id === row.id}
                        onMenu={(x, y, anchor) => openMenu(row, x, y, anchor)}
                      />
                    {/if}
                  {/each}
                  {#if group.detail === "updates"}<UpdateStatusPanel expanded={!searching} />{/if}
                </div>
              {/if}
              {#if !searching && (group.preview === "diff" || (group.preview === "theme" && themePreview))}
                <DiffPreview />
              {:else if !searching && group.preview === "console"}
                <div class="term-preview" aria-label="Git commands">
                  <div><span class="dim">%</span> <span class="git">git</span> push origin main</div>
                  <div class="dim">To github.com:acme/api.git</div>
                  <div class="dim">{"   3f2a1c9..7c1e9a2  main -> main"}</div>
                </div>
              {/if}
              {#if text(group.foot)}<p class="foot">{text(group.foot)}</p>{/if}
            </section>
          {/if}
        {:else}
          {#if searching}
            <p class="empty" role="status">
              {#if terms.length}
                {model.changedOnly ? "No changed settings" : "No settings"} match “{model.query.trim()}”.
                {#if model.changedOnly}<button class="jump" onclick={() => search(model.query, false)}>Search all settings</button>{/if}
                {#each suggested as section (section.id)}
                  <button class="jump" onclick={() => go(section.id)}>Open {labelOf(section)}</button>
                {/each}
              {:else}
                No settings in this window have been customized.
              {/if}
            </p>
          {/if}
        {/each}
      </div>
    {/if}
  </div>
</div>

{#snippet groupHeading(group: Group & { key: string; section: Section })}
  {#if group.title}
    <div class="group-heading">
      {#if group.setting}
        {const target = $derived({ id: group.key, label: group.resetLabel ?? group.title, setting: group.setting })}
        <SettingGear
          label={target.label}
          changed={storedSetting(group.setting, stored)}
          on={menu?.row.id === target.id}
          open={(button) => {
            const box = button.getBoundingClientRect();
            openMenu(target, box.left, box.bottom + 4, button);
          }}
        />
      {/if}
      {#if searching}
        <h2><button class="jump" data-tooltip="Show in section" onclick={() => go(group.section.id, group.key)}>
          <span>{#each highlightTerms(group.title, terms) as part, i (i)}{#if i % 2}<mark>{part}</mark>{:else}{part}{/if}{/each}</span>
          <LucideIcon name="chevron-right" size={14} color="var(--icon)" />
        </button></h2>
      {:else}
        {#if group.id === REPOSITORY_TAB_TAGS_GROUP && tagsExpanded}
          <!-- Direct navigation focuses the heading. Tab must reach the first Edit button. -->
          <button class="preview collapse" aria-expanded="true" onclick={() => {
            tagsExpanded = false;
            pendingGroup = REPOSITORY_TAB_TAGS_GROUP;
          }}>Collapse</button>
        {/if}
        <h2 id={group.key} tabindex="-1">{group.title}</h2>
        {#if group.preview === "theme"}
          <button class="preview" aria-expanded={themePreview} onclick={() => (themePreview = !themePreview)}>{themePreview ? "Hide Preview" : "Preview"}</button>
        {:else if group.preview === "notifications"}
          <button class="preview" onclick={previewNotification}>Preview</button>
        {/if}
      {/if}
    </div>
  {/if}
{/snippet}

{#if menu}
  <Menu x={menu.x} y={menu.y} label="Setting {text(menu.row.label)}" entries={menuEntries(menu.row)} onClose={closeMenu} />
{/if}

<ThemePicker bind:this={themePicker} />
<ConfirmSheet repo={model.repo?.name ?? ""} branch={null} color={0} toastTop={60} />
{#if model.signIn}
  <GitHubSignIn
    tokenFirst={model.signIn.tokenFirst}
    onClose={() => (model.signIn = null)}
    onDone={(signedIn) => {
      model.account = signedIn;
      model.signIn = null;
    }}
  />
{/if}
{#if model.gitlabSignIn}
  <GitLabSignIn
    server={model.gitlabSignIn.server}
    onClose={() => (model.gitlabSignIn = null)}
    onDone={() => {
      model.gitlabSignIn = null;
      load();
    }}
  />
{/if}

<style>
  .settings {
    container: settings / size;
    position: relative;
    height: 100%;
    display: flex;
    background: var(--win);
  }

  /* The main window's sidebar: the full height of the window, a line on its right. */
  nav {
    width: 244px;
    flex-shrink: 0;
    background: var(--side);
    border-right: 1px solid var(--sep);
    display: flex;
    flex-direction: column;
    gap: 2px;
    overflow: hidden;
  }

  .sections, .support {
    display: flex;
    flex-direction: column;
  }

  .sections {
    flex: 1;
    overflow: hidden auto;
  }

  .support {
    flex-shrink: 0;
    margin-top: var(--space-2);
    padding-bottom: var(--space-3);
  }

  .support::before {
    content: "";
    border-top: 1px solid var(--sep);
    margin: 0 var(--space-4) var(--space-2);
  }

  .section:not(.current):hover {
    background: var(--hover-wash);
  }

  .github { display: flex; margin: 0 1px; flex: none; }

  .version {
    padding: var(--space-2) var(--space-4) 0;
    color: var(--text2);
    font-size: var(--text-small);
    user-select: text;
  }

  /* Room for the traffic lights, which macOS draws over the sidebar. */
  .lights {
    height: 10px;
    flex-shrink: 0;
  }

  .mac .lights {
    height: 44px;
  }

  .filters {
    display: flex;
    gap: var(--space-2);
    margin: 0 10px var(--space-2);
    flex: none;
  }

  .search { flex: 1; }
  .filters .changed { min-width: 0; padding: 0 var(--space-2); }
  .changed.on { background: var(--accent-quiet); color: var(--accent-ink); }

  .head {
    font-size: var(--text-small);
    font-weight: 500;
    line-height: 16px;
    color: var(--text2);
    padding: 11px 18px var(--space-1);
  }

  .head:first-child {
    padding-top: 2px;
  }

  .section {
    display: flex;
    align-items: center;
    gap: 11px;
    height: 32px;
    margin: 0 8px;
    padding: 0 8px 0 9px;
    border-radius: var(--radius-m);
    flex-shrink: 0;
  }

  .section.child {
    margin-left: 26px;
  }

  .section.current {
    background: var(--side-sel);
    font-weight: 500;
  }

  .section.match {
    color: var(--accent-text);
    font-weight: 600;
  }

  .label {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .content {
    flex-grow: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
  }

  header {
    height: 52px;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 0 20px 0 18px;
    flex-shrink: 0;
  }

  .spacer {
    flex-grow: 1;
    align-self: stretch;
  }

  .nav-buttons {
    display: flex;
    align-items: center;
  }

  .pill {
    flex: none;
    gap: 7px;
    padding: 0 14px 0 11px;
  }

  header:has(.jump-title) { gap: 8px; }
  header:has(.jump-title) .spacer { min-width: 12px; }
  .jump-title {
    display: flex;
    align-items: center;
    font: inherit;
    gap: 5px;
    border-radius: 6px;
    padding: 4px 5px;
    max-width: 100%;
    width: max-content;
  }
  .jump-title span, h1 .path { overflow: hidden; text-overflow: ellipsis; }
  .jump-title:hover, .jump-title[aria-expanded="true"] { background: var(--hover-wash); }

  h1 {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    margin: 0;
    font-size: var(--text-heading);
    font-weight: 700;
    white-space: nowrap;
  }

  h1 .crumb {
    font-weight: 500;
    color: var(--text2);
  }

  h1 .path {
    font-family: var(--mono);
    font-weight: 600;
  }

  .json-title {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
  }

  .json-title h1 {
    flex: none;
    white-space: nowrap;
  }

  h1 :global(svg) { vertical-align: -2px; }

  .json-folder {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text2);
    font-size: var(--text-small);
  }

  .scroll.diffOverview { padding-bottom: 8px; }
  .scroll {
    flex-grow: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 6px 30px 20px 28px;
    display: flex;
    flex-direction: column;
    gap: 18px;
  }

  section {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }

  h2 {
    margin: 0;
    padding: 0 12px;
    font-size: var(--text-body);
    font-weight: 600;
  }

  .group-heading {
    position: relative;
    display: flex;
    align-items: center;
    min-height: 20px;
  }

  .preview {
    margin-left: auto;
    padding: 2px var(--space-3);
    color: var(--accent-text);
    font-size: var(--text-small);
    border-radius: var(--radius-s);
  }
  .collapse { order: 1; }
  .preview:hover { background: var(--hover-wash); }

  .jump { display: flex; align-items: center; gap: var(--space-1); text-align: left; }
  mark { color: inherit; background: var(--found-bg); }
  .jump:hover { color: var(--accent-text); }
  h2[id^="keys-"] { scroll-margin-top: 54px; }

  .group-heading > :global(.setting-gear) {
    position: absolute;
    left: -26px;
  }

  .group-heading:hover > :global(.setting-gear) {
    opacity: 1;
  }

  h2[tabindex="-1"]:focus {
    outline: none;
  }

  .background-choices {
    padding: 2px 2px var(--space-3);
  }

  .section-note {
    margin: 0;
    padding: 6px 12px;
    font-size: var(--text-body);
    line-height: 1.5;
    color: var(--text);
  }

  .button.small {
    min-width: 72px;
  }

  .foot,
  .empty {
    margin: 0;
    padding: 0 12px;
    font-size: var(--text-small);
    line-height: 1.4;
    color: var(--text2);
  }

  .empty .jump { margin-top: var(--space-2); color: var(--accent-text); }

  .empty {
    padding-top: 8px;
    font-size: var(--text-body);
  }

  .problem {
    margin: 0;
    padding: 8px 12px;
    border-radius: var(--radius-l);
    background: var(--danger-soft);
    color: var(--danger);
    font-size: var(--text-small);
  }
  .problem.with-actions {
    display: flex;
    align-items: center;
    gap: 10px;
  }
  .problem .grow {
    flex-grow: 1;
    min-width: 0;
  }
  .problem .close {
    display: grid;
    place-items: center;
    width: 20px;
    height: 20px;
    border-radius: var(--radius-s);
    color: inherit;
  }

  .folder {
    flex: none;
    display: grid;
    place-items: center;
    width: 26px;
    height: 26px;
    border-radius: var(--radius-m);
    color: var(--icon);
  }

  .folder:hover {
    background: var(--field);
  }

  /* Fonts & Spacing preview */
  .term-preview {
    border-radius: var(--radius-l);
    background: var(--term);
    border: 0.5px solid var(--term-border);
    padding: 10px 14px;
    color: var(--term-text);
    font-family: var(--term-font);
    font-size: var(--term-size);
    line-height: var(--term-line);
  }
  .term-preview div {
    white-space: pre-wrap;
  }
  .term-preview .dim {
    color: var(--term-dim);
  }
  .term-preview .git {
    color: var(--term-git);
    font-weight: 600;
  }

  @container settings (height < 795px) and (width >= 820px) {
    .section { height: 28px; }
    .head:not(:first-child) { padding-top: 7px; }
  }

  @container settings (width < 920px) {
    header { gap: 5px; padding: 0 10px; }
    header:has(.jump-title) { gap: 4px; }
    header .pill { padding: 0 7px; gap: 3px; font-size: 12px; }
    header h1 { font-size: 14px; }
    h2[id^="keys-"] { scroll-margin-top: 88px; }
  }

  @container settings (width < 820px) {
    .filters { flex-direction: column; }
    .search { flex: none; }

    nav {
      width: 170px;
    }

    .section.child {
      margin-left: 16px;
    }

    .section {
      height: auto;
      min-height: 32px;
      padding-top: 5px;
      padding-bottom: 5px;
    }

    .label {
      white-space: normal;
      overflow: visible;
    }

    .scroll {
      overflow-x: hidden;
      padding: 6px 14px 20px;
    }

    .group-heading > :global(.setting-gear) {
      position: static;
      flex-shrink: 0;
      opacity: 1;
    }
  }
</style>
