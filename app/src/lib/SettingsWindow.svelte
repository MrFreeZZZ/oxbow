<script lang="ts">
  // The Settings window (⌘,): sections on the left, grouped rows of controls on the right, in
  // the layout of the Settings design. Oxbow's own settings save at once to settings.json and
  // reach the main window through prefs; Git's own (identity, pull, default branch…) are written
  // to ~/.gitconfig or .git/config with `git config`, so a terminal sees the same. The sections
  // are in settingsSections.ts, settingsGit.ts and settingsKeys.svelte.ts, a row's control in
  // SettingsRow.svelte.

  import { getCurrentWindow } from "@tauri-apps/api/window";
  import { backgroundIntensity, discardIntensity, saveIntensity } from "./backgroundIntensity.svelte";
  import { listen } from "@tauri-apps/api/event";
  import { untrack, onDestroy } from "svelte";
  import { beforeUpdateRestart } from "./updateRestart.svelte";
  import { api } from "./api";
  import ConfirmSheet from "./ConfirmSheet.svelte";
  import { confirm } from "./confirm.svelte";
  import BranchPreview from "./BranchPreview.svelte";
  import BackgroundChoices from "./BackgroundChoices.svelte";
  import DiffPreview from "./DiffPreview.svelte";
  import GitHubSignIn from "./GitHubSignIn.svelte";
  import GitLabSignIn from "./GitLabSignIn.svelte";
  import Menu, { menuIcons, type MenuEntry } from "./Menu.svelte";
  import { prefs, type PrefKey } from "./prefs.svelte";
  import { accountsSection, gitSection, repoSection, safetySection } from "./settingsGit";
  import { branchesSection } from "./settingsBranches";
  import SettingsJson from "./SettingsJson.svelte";
  import { keysSection } from "./settingsKeys.svelte";
  import { config, copy, load, model } from "./settingsModel.svelte";
  import RepoFileEditor from "./RepoFileEditor.svelte";
  import { closeRepoFile, forgetRepoFiles, loadRepoFiles, repoFiles, repoFilesSection } from "./repoFileState.svelte";
  import SettingGear from "./SettingGear.svelte";
  import SettingsRow from "./SettingsRow.svelte";
  import { confirmSettingReset } from "./settingsReset";
  import { text, type Group, type PrefGroup, type Row, type Section } from "./settingsRows";
  import { diffSection, generalSection, integrationsSection, themeSection } from "./settingsSections";
  import ShortcutSearch from "./ShortcutSearch.svelte";
  import { shortcutEdit } from "./shortcutEdit.svelte";
  import { commandsSection } from "./settingsCommands";
  import ThemeCards from "./ThemeCards.svelte";
  import ThemeSample from "./ThemeSample.svelte";
  import { TEXT_CONTRAST } from "./themes";
  import UpdateStatusPanel from "./UpdateStatusPanel.svelte";
  import { settingsRoute, settingsSection } from "./settingsNavigation";

  const textContrastKey = "oxbow.theme.textContrast";
  let textContrastDraft = $state<number | null>(null);
  const textContrast = $derived(textContrastDraft ?? prefs.get(textContrastKey));

  function saveTextContrast() {
    const value = textContrastDraft;
    textContrastDraft = null;
    if (value !== null && value !== prefs.get(textContrastKey)) void prefs.set(textContrastKey, value);
  }

  // A close can arrive before a slider's final change event.
  let closingSliders = false;
  const closing = getCurrentWindow().onCloseRequested(async (event) => {
    saveTextContrast();
    if (!backgroundIntensity.saving && !prefs.pending(textContrastKey)) return;
    event.preventDefault();
    if (closingSliders) return;
    closingSliders = true;
    try {
      while (backgroundIntensity.saving || prefs.pending(textContrastKey) || textContrastDraft !== null) {
        saveTextContrast();
        await saveIntensity();
        await prefs.settleWrites();
      }
      if (!prefs.failure) await getCurrentWindow().destroy();
    } finally { closingSliders = false; }
  });
  const flushSliders = () => { saveTextContrast(); void saveIntensity(); };
  window.addEventListener("blur", flushSliders);
  onDestroy(() => {
    window.removeEventListener("blur", flushSliders);
    void closing.then((stop) => stop());
    flushSliders();
  });

  api.monospaceFonts().then((list) => (model.fonts = list), () => {});
  load();
  listen("repo-changed", () => {
    confirm.cancel();
    editing = null;
    load();
  }).catch(() => {});
  listen("account-changed", () => load()).catch(() => {});
  listen("trust-changed", () => load()).catch(() => {});

  const appearance = themeSection({
    type: "range", ...TEXT_CONTRAST, step: 1, suffix: "%",
    get: () => textContrast, set: (value) => { textContrastDraft = value; }, commit: saveTextContrast,
  });
  const sections: Section[] = [generalSection, commandsSection, appearance, accountsSection, gitSection, branchesSection, diffSection, safetySection, keysSection, integrationsSection, repoSection, repoFilesSection];

  const shownSections = $derived(sections.filter((s) => (s.id !== "repo" && s.id !== "repoFiles") || model.repo));
  const labelOf = (section: Section) => (section.id === "repo" ? (model.repo?.name ?? "") : section.label);

  const mac = navigator.platform.startsWith("Mac");
  const version = (window as Window & { __OXBOW_SETTINGS_VERSION__?: string }).__OXBOW_SETTINGS_VERSION__;

  // Back and Forward walk the sections visited, like System Settings.
  const initial = settingsRoute(location.hash);
  let visited = $state([initial?.section ?? "general"]);
  let at = $state(0);
  const current = $derived(shownSections.find((s) => s.id === visited[at]) ?? shownSections[0]);
  let pendingGroup = $state(initial?.group);
  let scroll = $state<HTMLDivElement>();

  function go(id: string, keepFile = false) {
    pendingGroup = undefined;
    model.query = "";
    json = false;
    shortcutEdit.cancel();
    if (repoFiles.open && !keepFile) closeRepoFile();
    if (id === "repoFiles") loadRepoFiles();
    if (id === visited[at]) return;
    visited = [...visited.slice(0, at + 1), id];
    at = visited.length - 1;
  }

  listen<string>("settings-section", (event) => {
    const destination = settingsSection(event.payload);
    if (!destination) return;
    go(destination.section);
    pendingGroup = destination.group;
    if (pendingGroup) menu = null;
  }).catch(() => {});

  $effect(() => {
    if (!pendingGroup || confirm.request) return;
    const heading = scroll?.querySelector<HTMLElement>(`#${pendingGroup}`);
    if (!heading) return;
    pendingGroup = undefined;
    heading.scrollIntoView({ block: "start" });
    heading.focus({ preventScroll: true });
  });

  const needle = $derived(model.query.trim().toLowerCase());

  const matches = (word: string) => word.toLowerCase().includes(needle);

  /** Groups to show: the current section, or every row that matches the search. */
  const shown = $derived.by(() => {
    if (!needle) return current.groups().map((group, i) => ({ ...group, key: `${current.id}:${i}`, section: current }));
    return shownSections.flatMap((section) =>
      section
        .groups()
        .flatMap((group, i) => {
          const groupMatch = [labelOf(section), group.title ?? "", ...(group.setting?.keys ?? [])].some(matches);
          const rows = groupMatch ? group.rows : group.rows.filter((row) => [text(row.label), text(row.sub), row.id].some(matches));
          if (!rows.length && !(groupMatch && group.setting)) return [];
          return [{
            ...group,
            key: `${section.id}:${i}`,
            title: group.title ? `${labelOf(section)} · ${group.title}` : labelOf(section),
            foot: undefined,
            section,
            rows,
          }];
        }),
    );
  });
  const hits = $derived(new Set(shown.map((group) => group.section.id)));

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
    if (resetWarning) return confirmSettingReset(keys, label, resetWarning);
    if (keys.includes(textContrastKey)) textContrastDraft = null;
    return prefs.resetGroup(keys, keys.includes("oxbow.background.intensity") ? discardIntensity : undefined);
  }

  function menuEntries(row: Row): MenuEntry[] {
    const entries: MenuEntry[] = [];
    const setting = row.setting;
    if (setting?.kind === "pref" || setting?.kind === "prefGroup") {
      const keys: readonly PrefKey[] = setting.kind === "pref" ? [setting.key] : setting.keys;
      if (setting.kind === "prefGroup" || !setting.resetWithGroup) {
        entries.push({
          kind: "item",
          label: "Reset Setting",
          icon: menuIcons.reset,
          off: !keys.some((key) => prefs.hasStored(key)),
          run: () => setting.kind === "pref" ? prefs.reset(setting.key) : resetGroupSetting(setting, text(row.label)),
        }, { kind: "sep" });
      }
      entries.push(
        { kind: "item", label: "Copy Setting ID", icon: menuIcons.copy, run: () => copy(row.id, keys.join("\n")) },
        { kind: "item", label: "Copy Setting as JSON", icon: menuIcons.copy, run: () => copy(row.id, keys.map((key) => `"${key}": ${JSON.stringify(prefs.get(key))}`).join(",\n")) },
        { kind: "item", label: "Edit in settings.json", icon: menuIcons.edit, run: openJson },
      );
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
    if (backgroundIntensity.saving || textContrastDraft !== null || prefs.pending(textContrastKey)) return "Finish saving your settings before restarting to install the update.";
    if (jsonText !== jsonBaseline.text || editing || Object.keys(repoFiles.drafts).length) return "Save or discard your edits in Settings before restarting to install the update.";
    return null;
  }));

  // Repository Files: the file open in its editor, and the list read afresh for another
  // repository, whose drafts don't carry over.
  const fileOpen = $derived(!needle && !json && current.id === "repoFiles" ? repoFiles.open : null);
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
      if (open && (current.id !== "repoFiles" || needle)) go("repoFiles", true);
    });
  });

  function back() {
    if (fileOpen) closeRepoFile();
    else at -= 1;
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
    saveTextContrast();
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
        for (const row of group.rows) if (row.setting?.kind === "pref" && row.setting.key === key) return text(row.label);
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
          textContrastDraft = null;
          if (prefs.pending(textContrastKey)) await prefs.settleWrites();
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

<div class="settings" class:mac>
  <nav aria-label="Settings sections">
    <div class="lights" data-tauri-drag-region></div>
    <label class="search search-control">
      <svg class="icon" viewBox="0 0 16 16"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></svg>
      <!-- svelte-ignore a11y_autofocus -->
      <input type="search" aria-label="Search settings" placeholder="Search" bind:value={model.query} spellcheck="false" autofocus={!initial?.group} />
      {#if model.query}<button type="button" class="clear" onclick={() => { model.query = ""; }} aria-label="Clear the filter" title="Clear the filter">×</button>{/if}
    </label>
    <div class="sections">
      {#each shownSections as section (section.id)}
        {#if section.head}<div class="head">{section.head}</div>{/if}
        <button
          class="section"
          class:child={section.child}
          class:current={!needle && !json && section.id === current.id}
          class:miss={needle && !hits.has(section.id)}
          aria-current={!needle && section.id === current.id ? "page" : undefined}
          onclick={() => go(section.id)}
        >
          <span class="badge" style:background={section.color}>
            <svg class="icon" viewBox="0 0 16 16"><path d={section.icon} /></svg>
          </span>
          <span class="label">{labelOf(section)}</span>
        </button>
      {/each}
    </div>
    <div class="support">
      <button type="button" class="section" onclick={() => api.openOxbowGitHub().catch((err) => confirm.fail(err))}>
        <span class="badge github">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
            <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49C4 14.09 3.48 13.23 3.32 12.78c-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82A7.65 7.65 0 0 1 8 3.86c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
          </svg>
        </span>
        GitHub
      </button>
      <button type="button" class="section" onclick={() => api.reportOxbowBug().catch((err) => confirm.fail(err))}>
        <span class="badge bug">
          <svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
            <rect x="4.5" y="5" width="7" height="9" rx="3.5" />
            <path d="m5 2 1.5 2.5M11 2 9.5 4.5M8 8v6M2 5l2.5 2M2 9h2.5M2 13l2.5-2m7-4L14 5m-2.5 4H14m-2.5 2 2.5 2" />
          </svg>
        </span>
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
        <button class="toolbar-control" aria-label="Back" disabled={(at === 0 && !fileOpen) || !!needle || json} onclick={back}>
          <svg class="icon small" viewBox="0 0 16 16"><path d="M10 3.5 5.5 8l4.5 4.5" /></svg>
        </button>
        <button class="toolbar-control" aria-label="Forward" disabled={at === visited.length - 1 || !!needle || json} onclick={() => (at += 1)}>
          <svg class="icon small" viewBox="0 0 16 16"><path d="M6 3.5 10.5 8 6 12.5" /></svg>
        </button>
      </div>
      {#if fileOpen}
        <h1 data-tauri-drag-region>
          <button class="crumb" onclick={closeRepoFile}>Repository Files</button> › <span class="path">{openFile?.path ?? ""}</span>
        </h1>
        {#if openFile?.exists}
          <button class="folder" onclick={() => api.revealFile(openFile.path).catch((err) => confirm.fail(err))} title={revealLabel} aria-label={revealLabel}>
            <svg class="icon small" viewBox="0 0 16 16"><path d={menuIcons.reveal} /></svg>
          </button>
        {/if}
      {:else if json}
        <div class="json-title">
          <h1 data-tauri-drag-region><span aria-hidden="true">{`{}`}</span> settings.json</h1>
          <button class="folder" onclick={reveal} title="Open Containing Folder" aria-label="Open Containing Folder">
            <svg class="icon small" viewBox="0 0 16 16"><path d={menuIcons.reveal} /></svg>
          </button>
          <span class="json-folder selectable" title={jsonFolder}>{jsonFolder}</span>
        </div>
      {:else}
        <h1 data-tauri-drag-region>{needle ? "Search" : labelOf(current)}</h1>
      {/if}
      <span class="spacer" data-tauri-drag-region></span>
      {#if !fileOpen}
        <button class="button pill" onclick={restoreDefaults} disabled={!customized} title={customized ? "Put every Oxbow setting back to its default. Git’s own settings stay as they are" : "Every Oxbow setting is at its default"}>
          <svg class="icon small" viewBox="0 0 16 16"><path d={menuIcons.reset} /></svg>Restore defaults
        </button>
        {#if json}
          <button class="button pill" onclick={() => (json = false)} title="Back to the Settings window">
            <svg class="icon small" viewBox="0 0 16 16"><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" /></svg>Open Settings UI
          </button>
        {:else}
          <button class="button pill" onclick={openJson} disabled={openingJson} title="The same settings as a JSON file">
            <svg class="icon small" viewBox="0 0 16 16"
              ><path
                d="M5.5 2.5c-1.6 0-2 .7-2 2v1.6c0 .9-.5 1.5-1.5 1.9 1 .4 1.5 1 1.5 1.9v1.6c0 1.3.4 2 2 2M10.5 2.5c1.6 0 2 .7 2 2v1.6c0 .9.5 1.5 1.5 1.9-1 .4-1.5 1-1.5 1.9v1.6c0 1.3-.4 2-2 2"
              /></svg
            >Edit in settings.json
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
      <div class="scroll" bind:this={scroll}>
        {#if model.problem}<p class="problem" role="alert">{model.problem}</p>{/if}
        {#if !needle && current.id === "repoFiles" && repoFiles.problem}<p class="problem" role="alert">{repoFiles.problem}</p>{/if}
        {#if prefs.failure}
          <p class="problem with-actions" role="alert">
            <span class="grow">Couldn’t save {failedLabel ? `“${failedLabel}”` : prefs.failure.key}, so it is back to how it was. {prefs.failure.error}</span>
            <button class="button small" onclick={() => prefs.retry()}>Try Again</button>
            <button class="close" onclick={() => (prefs.failure = null)} aria-label="Close" title="Close">
              <svg class="icon small" viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8" /></svg>
            </button>
          </p>
        {:else if prefs.unreadable}
          <p class="problem with-actions" role="alert">
            <span class="grow">Oxbow is using the default settings. {prefs.unreadable}</span>
            <button class="button small" onclick={openJson}>Edit in settings.json</button>
          </p>
        {/if}

        {#if !needle && current.id === "repoFiles"}
          <p class="section-note">These files are committed, so everyone who clones the repository gets them. Save only writes the file: it shows up in Changes, and you commit it yourself.</p>
        {/if}
        {#each shown as group (group.key)}
          {#if !needle && group.detail === "shortcutSearch"}
            {@render groupHeading(group)}
            <ShortcutSearch empty={shown.length === 1} />
          {:else}
            <section>
              {@render groupHeading(group)}
              {#if !needle && group.preview === "background"}<div class="background-choices"><BackgroundChoices /></div>{/if}
              {#if group.detail !== "shortcutSearch"}
                <div class="settings-panel">
                  {#each group.rows as row (row.id)}
                    {#if needle || group.preview !== "background" || row.id === "oxbow.background.intensity"}
                      <SettingsRow {row} menuOn={menu?.row.id === row.id} onMenu={(x, y) => openMenu(row, x, y)} bind:editing />
                    {/if}
                  {/each}
                  {#if group.detail === "updates"}<UpdateStatusPanel />{/if}
                </div>
              {/if}
              {#if group.preview === "theme"}
                {#if !needle}
                  <div class="theme-choices"><ThemeCards /></div>
                  <p class="foot theme-note">Themes color code: diffs, conflicts and stashes. The window keeps its own look.</p>
                {/if}
                {#if group.rows.some((row) => row.id === textContrastKey)}
                  <ThemeSample contrast={textContrast} />
                {/if}
              {:else if !needle && group.preview === "branches"}
                <BranchPreview />
              {:else if !needle && group.preview === "diff"}
                <DiffPreview />
              {:else if !needle && group.preview === "console"}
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
          {#if needle}<p class="empty">No settings match “{model.query.trim()}”.</p>{/if}
        {/each}
      </div>
    {/if}
  </div>
</div>

{#snippet groupHeading(group: Group & { key: string })}
  {#if group.title}
    <div class="group-heading" class:with-gear={!!group.setting}>
      {#if group.setting}
        {@const target = { id: group.key, label: group.title, setting: group.setting }}
        <SettingGear
          label={group.title}
          on={menu?.row.id === target.id}
          open={(button) => {
            const box = button.getBoundingClientRect();
            openMenu(target, box.left, box.bottom + 4, button);
          }}
        />
      {/if}
      {#if !needle && group.id}<h2 id={group.id} tabindex="-1">{group.title}</h2>
      {:else}<h2>{group.title}</h2>{/if}
    </div>
  {/if}
{/snippet}

{#if menu}
  <Menu x={menu.x} y={menu.y} label="Setting {text(menu.row.label)}" entries={menuEntries(menu.row)} onClose={closeMenu} />
{/if}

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
    --section-grey: #8e8e93;
    --section-green: #6aae80;
    --section-pink: #d58aa5;
    --section-orange: #d99a62;
    --section-purple: #a77bc9;
    --section-teal: #5baeb6;
    --section-blue: #6f8fae;
    position: relative;
    height: 100%;
    display: flex;
    background: var(--win);
  }

  :global(:root[data-theme="dark"]) .settings {
    --section-grey: #7c7c82;
    --section-green: #73be8c;
    --section-pink: #db8aa6;
    --section-orange: #d9965a;
    --section-purple: #b48acf;
    --section-teal: #69b9c4;
  }

  .icon.small {
    width: 14px;
    height: 14px;
  }

  /* The main window's sidebar: the full height of the window, a line on its right. */
  nav {
    width: 230px;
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
    gap: 2px;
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

  .support .section:hover {
    background: var(--hover-wash);
  }

  .github { background: var(--section-grey); }
  .bug { background: var(--section-blue); }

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

  .search {
    margin: 0 10px 8px;
    flex-shrink: 0;
  }

  .head {
    font-size: var(--text-caption);
    font-weight: 600;
    color: var(--text2);
    padding: 14px 18px 4px;
  }

  .section {
    display: flex;
    align-items: center;
    gap: 9px;
    height: 32px;
    margin: 0 8px;
    padding: 0 8px;
    border-radius: var(--radius-m);
    flex-shrink: 0;
  }

  .section.child {
    margin-left: 26px;
  }

  .section.current {
    background: var(--side-sel);
    font-weight: 600;
  }

  .section.miss {
    opacity: 0.4;
  }

  .badge {
    width: 22px;
    height: 22px;
    border-radius: var(--radius-s);
    color: #ffffff;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }

  .badge .icon {
    width: 14px;
    height: 14px;
    stroke-width: 1.5;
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
    gap: 7px;
    padding: 0 14px 0 11px;
  }

  .pill .icon {
    color: var(--icon);
  }

  h1 {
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

  .json-title h1 span {
    font-family: var(--mono);
    color: var(--icon);
  }

  .json-folder {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: var(--text2);
    font-size: var(--text-small);
  }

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

  .group-heading.with-gear {
    position: relative;
    display: flex;
    align-items: center;
    min-height: 20px;
  }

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

  .theme-choices {
    padding: 8px 2px 2px;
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

  /* Diff & Text preview */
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

  @media (max-width: 900px), (max-height: 700px) {
    .theme-choices,
    .theme-note {
      order: 1;
    }
  }

  @media (max-width: 780px) {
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

    header {
      height: auto;
      min-height: 52px;
      flex-wrap: wrap;
      gap: 8px;
      padding: 10px 12px;
    }

    header h1 {
      min-width: 0;
      overflow-wrap: anywhere;
      white-space: normal;
    }

    .spacer {
      flex: 0 0 100%;
      height: 0;
    }

    header .button {
      max-width: 100%;
      white-space: normal;
      text-align: left;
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
