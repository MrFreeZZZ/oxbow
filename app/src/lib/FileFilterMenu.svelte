<script lang="ts">
  import { mac } from "./keys";
  import { useRepoScope } from "./repoScope";
  import LucideIcon, { type LucideName } from "./LucideIcon.svelte";
  import Menu, { type MenuEntry } from "./Menu.svelte";
  import { fileFilterCounts, filterGroups, hasFileFilter, optionCount, toggleFilter,
    type FileFilterCounts, type FileFilterSource, type FileFilterState, type FilterGroup } from "./fileFilter";

  let { filter, source, partial, onOpen, onFilter, onkeydown }: {
    filter: FileFilterState;
    source: FileFilterSource;
    partial?: string;
    onOpen?: () => void;
    onFilter: (state: FileFilterState) => void;
    onkeydown: (event: KeyboardEvent) => void;
  } = $props();

  const scope = useRepoScope();
  let anchor = $state<HTMLButtonElement>();
  let open = $state(false);
  let more = $state(false);
  const count = $derived(optionCount(filter));
  const names = { show: "Show", status: "Change Type", type: "File Type", exclude: "Exclude" };
  const options: Record<string, { label: string; icon: LucideName; tooltip?: string }> = {
    code: { label: "Source Code", icon: "code-xml", tooltip: "Recognized source file extensions and build scripts" },
    images: { label: "Images", icon: "image", tooltip: "Supported image formats, including SVG" },
    binary: { label: "Binary Files", icon: "binary", tooltip: "Confirmed binary files, including binary images" },
    added: { label: "Added", icon: "file-plus" },
    modified: { label: "Modified", icon: "file-pen" },
    deleted: { label: "Deleted", icon: "file-minus" },
    renamed: { label: "Renamed", icon: "text-cursor-input" },
    copied: { label: "Copied", icon: "copy" },
    conflicted: { label: "Conflicted", icon: "file-warning" },
    untracked: { label: "Untracked", icon: "file-question" },
    lock: { label: "Lock Files", icon: "lock", tooltip: "Known lock files such as Cargo.lock and package-lock.json" },
    generated: { label: "Generated Files", icon: "settings", tooltip: "Minified JS and CSS, their source maps and .snap files" },
  };
  const label = (value: string) => options[value]?.label ?? (value || "No Extension");
  const title = $derived(count ? filterGroups.flatMap(group =>
    (filter[group] ?? []).map(value => names[group] + " · " + label(value))).join("\n") : "File Filters");

  // Computing the menu must not add another scan to each keystroke.
  const counts = $derived("show" in source ? source : fileFilterCounts(source));
  const entries = $derived.by(() => menuEntries(counts));

  function menuEntries(data: FileFilterCounts): MenuEntry[] {
    const result: MenuEntry[] = [{ kind: "item", label: "Reset All Filters", icon: "rotate-ccw",
      off: !hasFileFilter(filter), run: () => onFilter({ text: "" }) }];
    if (partial) result.push({ kind: "note", label: partial });
    for (const group of filterGroups) {
      const map = data[group];
      const selected = filter[group] ?? [];
      const available = new Set([...map.keys(), ...selected]);
      if (!available.size) continue;
      const values = group === "type"
        ? [...available].sort((a, b) => (map.get(b) ?? 0) - (map.get(a) ?? 0) || a.localeCompare(b))
        : Object.keys(options).filter(value => available.has(value));
      result.push({ kind: "sep" }, { kind: "header", label: names[group],
        keys: group === "type" ? (mac ? "⌥ Click to isolate" : "Alt-click to isolate") : undefined });
      const visible = group === "type" && !more ? values.filter((v, i) => i < 5 || selected.includes(v)) : values;
      for (const value of visible) {
        const option = options[value];
        result.push({
          kind: "item", label: label(value), icon: option?.icon, keys: String(map.get(value) ?? 0),
          filePath: group === "type" ? "example" + value : undefined,
          tooltip: map.has(value) ? option?.tooltip : "No longer in this list. Click to remove.",
          checked: selected.includes(value), keepOpen: true,
          run: () => toggle(group, value), isolate: () => toggle(group, value, true),
        });
      }
      if (visible.length < values.length) result.push({ kind: "item", label: `Show ${values.length - visible.length} More`,
        icon: "chevron-down", keepOpen: true, run: () => more = true });
    }
    return result;
  }

  function toggle(group: FilterGroup, value: string, isolate = false) {
    onFilter(toggleFilter(filter, group, value, isolate));
  }

  function close() {
    open = more = false;
    if (scope.isActive()) anchor?.focus({ preventScroll: true });
  }
  $effect(() => {
    if (!scope.isActive()) open = more = false;
  });
</script>

<button type="button" class="options" class:active={count > 0} bind:this={anchor}
  {title} aria-label="File Filters" aria-haspopup="menu" aria-expanded={open}
  onclick={event => {
    event.stopPropagation();
    onOpen?.();
    open = true;
  }}
  onkeydown={event => { if (!open && event.key === "Escape") onkeydown(event); }}>
  <LucideIcon name="sliders-horizontal" size={14} />{#if count}<b>{count}</b>{/if}
</button>
{#if open}
  <Menu label="File Filters" {entries} {anchor} anchored onClose={close} />
{/if}

<style>
  .options {
    display: flex;
    flex: none;
    align-items: center;
    justify-content: center;
    height: var(--history-file-row-height);
    min-width: var(--history-file-row-height);
    padding: 0 5px;
    gap: 4px;
    color: var(--text2);
    border-radius: 6px;
  }
  .options:hover, .options[aria-expanded="true"] { background: var(--side-sel); color: var(--text); }
  .options.active {
    background: color-mix(in srgb, var(--cap-lane, var(--accent)) 18%, transparent);
    color: var(--text);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--cap-lane, var(--accent)) 35%, transparent);
  }
  b { font-size: var(--text-small); font-variant-numeric: tabular-nums; }
</style>
