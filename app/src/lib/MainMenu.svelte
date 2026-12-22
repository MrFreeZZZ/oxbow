<script lang="ts">
  import { tick } from "svelte";
  import { getCurrentWindow } from "@tauri-apps/api/window";
  import Menu, { type MenuEntry } from "./Menu.svelte";
  import LucideIcon from "./LucideIcon.svelte";
  import { toolbarMenus, type MenuPart } from "./appMenu";
  import { openInFileManagerLabel } from "./openFile";
  import { useRepoScope } from "./repoScope";
  import { combo, systemKeys, type ShortcutId } from "./shortcuts";
  import { shortcut, withKeys } from "./keys";

  let { parts, run, recent, cleared, extra, update }: {
    parts: () => MenuPart[];
    run: (id: ShortcutId) => void;
    recent: (path: string) => void;
    cleared: () => void;
    extra?: () => MenuEntry[];
    update?: string;
  } = $props();

  const scope = useRepoScope();
  const { api, confirm } = scope;
  const win = getCurrentWindow();
  let anchor = $state<HTMLButtonElement>();
  export function trigger() { return anchor; }
  let open = $state(false);
  let maximized = $state(false);
  let recentItems = $state.raw<MenuEntry[]>([]);
  let editing = $state.raw<MenuEntry[]>([]);
  let generation = 0;
  const sep: MenuEntry = { kind: "sep" };
  const action = (label: string, perform: () => Promise<unknown>, keys?: string): Extract<MenuEntry, { kind: "item" }> =>
    ({ kind: "item", label, keys, run: () => void perform().catch(error => confirm.fail(error)) });

  function close() {
    generation++;
    open = false;
    if (scope.isActive()) anchor?.focus({ preventScroll: true });
  }

  $effect(() => {
    if (open && !scope.isActive()) close();
  });

  export function toggle() {
    if (open) return close();
    if (!scope.isActive() || document.querySelector('[role="menu"]:not([inert] *)')) return;
    const current = ++generation;
    editing = editItems();
    recentItems = [{ kind: "note", label: "Loading…" }];
    open = true;
    void win.isMaximized().then(value => { if (current === generation) maximized = value; }).catch(() => {});
    void api.recentMenu().then(([repos, canClear]) => {
      if (current !== generation) return;
      const items: MenuEntry[] = repos.map(([label, path]) => ({
        kind: "item", label, detail: path, run: () => recent(path),
      }));
      if (items.length) items.push(sep);
      items.push({ ...action("Clear Menu", async () => { await api.clearRecentMenu(); cleared(); }), off: !canClear });
      recentItems = items;
    }).catch(error => {
      if (current === generation) recentItems = [{ kind: "note", label: String(error) }];
    });
  }

  // Capture the field and the selection before the menu takes focus. Edit acts on text,
  // never on the repository's undo history.
  function editItems(): MenuEntry[] {
    const target = document.activeElement;
    const field = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : null;
    const writable = !!field && !field.readOnly && !field.disabled;
    const selection = document.getSelection();
    const range = !field && selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0).cloneRange() : null;
    const selected = field ? field.selectionStart !== field.selectionEnd : !!range;
    function restore() {
      if (field) field.focus({ preventScroll: true });
      else if (range && selection) {
        selection.removeAllRanges();
        selection.addRange(range);
      }
    }
    const edit = (label: string, command: Exclude<keyof typeof systemKeys, "close">, enabled: boolean): MenuEntry => ({
      kind: "item", label, keys: systemKeys[command], off: !enabled, run: () => {
        if (field && (!field.isConnected || field.closest("[inert]"))) return;
        restore();
        if (command === "paste" && navigator.clipboard?.readText) {
          void navigator.clipboard.readText().then(text => {
            if (document.activeElement === field && scope.isActive() && text && !document.execCommand("insertText", false, text)) {
              confirm.say(`Use ${systemKeys.paste} to paste.`);
            }
          }).catch(error => confirm.fail(error));
        } else if (!document.execCommand(command)) confirm.say(`Use ${systemKeys[command]} to ${label.toLowerCase()}.`);
      },
    });
    return [
      edit("Undo", "undo", writable && document.queryCommandEnabled("undo")),
      edit("Redo", "redo", writable && document.queryCommandEnabled("redo")), sep,
      edit("Cut", "cut", writable && selected), edit("Copy", "copy", selected),
      edit("Paste", "paste", writable), edit("Select All", "selectAll", true), sep,
    ];
  }

  function entries(): MenuEntry[] {
    const settings = action("Settings…", () => api.openSettings(), shortcut("settings"));
    return [
      { kind: "sub", label: "Oxbow", menu: () => [
        action("About Oxbow", api.openAbout),
        action("Check for Updates…", async () => { await api.openSettings("updates"); await api.checkUpdates(); }),
        sep, settings, sep, action("Exit", api.quit),
      ] }, sep,
      ...toolbarMenus(parts(), {
        // Commit blocks shortcuts while a menu is mounted.
        run: id => void tick().then(() => { if (scope.isActive()) run(id); }),
        shortcut, fileManager: openInFileManagerLabel(), recent: () => recentItems, edit: editing,
        window: [
          action("Minimize", () => win.minimize()),
          action(maximized ? "Restore" : "Maximize", () => win.toggleMaximize()),
          action("Close Window", () => win.close(), systemKeys.close), sep,
        ],
      }),
      sep, { kind: "sub", label: "Help", menu: () => [
        action("Keyboard Shortcuts…", () => api.openSettings("keys")),
        action("Release Notes", api.openReleaseNotes),
        action("Report a Bug…", api.reportOxbowBug),
      ] },
      ...(extra ? [sep, ...extra()] : []),
    ];
  }
</script>

<svelte:window onresize={() => { if (open) close(); }} />
<button class={["toolbar-control", { "update-available": !!update }]} bind:this={anchor}
  aria-label="Main Menu" aria-haspopup="menu" aria-expanded={open} data-tooltip={update ?? withKeys("Main Menu", combo("mainMenu"))}
  onmousedown={event => event.preventDefault()} onclick={toggle}>
  <span><LucideIcon name="ellipsis" /></span>
</button>
{#if open}
  <Menu {anchor} label="Main Menu" entries={entries()} onClose={close} anchored preferLeft />
{/if}

<style>
  button span { display: flex; transform: rotate(90deg); }
  button[aria-expanded=true] { background: var(--field); }
  .toolbar-control.update-available { background-color: var(--accent-quiet); color: var(--accent); }
  :global(.menu.anchored[aria-label="Main Menu"]) { min-width: min(172px, calc(100vw - 16px)); }
</style>
