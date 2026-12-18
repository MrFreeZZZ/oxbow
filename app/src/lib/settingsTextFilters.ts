import { api } from "./api";
import { confirm, type Request } from "./confirm.svelte";
import { menuIcons, type MenuEntry } from "./Menu.svelte";
import { prefs } from "./prefs.svelte";
import type { Group, Row } from "./settingsRows";
import { reservedNames, filtersProblem, ruleId, type TextRule } from "./textFilters";

const key = "oxbow.diff.textFilters";
const defaultsKey = "oxbow.diff.defaultTextFilters";
const filters = () => prefs.get(key);
type Draft = TextRule & { sample?: string };
const example = "build=\\d+";

function editor(index: number, draft: Draft): Request {
  const list = filters();
  const item: TextRule = { name: draft.name.trim(), pattern: draft.pattern, replacement: draft.replacement };
  if (draft.id) item.id = draft.id;
  const next = index < 0 ? [...list, item] : list.map((r, i) => i === index ? item : r);
  const problem = filtersProblem(next);
  const again = (change: Partial<Draft>) => editor(index, { ...draft, ...change });
  const initial = !draft.name && !item.pattern && !item.replacement && draft.sample === undefined;
  const auto = draft.sample === undefined;
  const nameError = item.name && (reservedNames.includes(item.name) || list.some((r,i) => i !== index && r.name === item.name))
    ? "Choose a unique filter name" : item.name.length > 80 || /[\r\n\0]/.test(item.name) ? "Invalid filter name" : undefined;
  const request: Request = {
    title: index < 0 ? "Add Text Filter" : "Edit Text Filter", icon: "edit", always: true,
    body: [],
    note: "Enter a unique name and a Rust regular expression. For example, build=\\d+ matches build=172. Leave Replacement blank to mask matches with […] or enter fixed text. Sample follows the pattern until you edit it. Enable the filter in Text → Custom Filters. Files stay unchanged.",
    button: index < 0 ? "Add Filter" : "Save",
    invalid: problem || "Checking pattern…",
    fields: [
      { label: "Name", icon: "tag", text: { value: draft.name, placeholder: "Build ID", focus: true, edit: name => again({ name }) }, error: nameError },
      { label: "Pattern", icon: "search-code", text: { value: draft.pattern, placeholder: example, edit: pattern => again({ pattern }) } },
      { label: "Replacement", icon: "arrow-left-right", text: { value: draft.replacement, placeholder: "[…]", edit: replacement => again({ replacement }) } },
    ],
    filterPreview: {
      initial, auto, sample: draft.sample ?? "", result: "…", status: "",
      edit: sample => again({ sample }),
    },
    status: "Saving filter…",
    local: { commands: [], run: async () => {
      if (filters() !== list) throw new Error("Filters changed. Reopen the editor.");
      await prefs.save(key, next);
      return "Filter saved.";
    } },
  };
  // Preview even before a name is entered. Only a response for the current edit may enable Save.
  const current = () => confirm.request?.local?.run === request.local!.run && confirm.phase === "ask";
  setTimeout(async () => {
    if (!current()) return;
    let sample = draft.sample ?? "", result = "—", status = "", error: string | undefined;
    try {
      [sample, result] = await api.previewFilter({ ...item, pattern: item.pattern || example }, draft.sample ?? null);
      if (!sample) result = "Enter a sample to see the result.";
      else if (!item.pattern) status = "Example · " + example;
      else if (result === sample) status = "Unchanged";
    } catch (e) { error = String(e); }
    if (!current()) return;
    const fields = request.fields!.map((field, i) => i === 1 ? { ...field, error } : field);
    confirm.edit({ ...request, fields, invalid: error ?? problem, filterPreview: { ...request.filterPreview!, sample, result, status } });
  }, initial ? 0 : 140);
  return request;
}

export function builtInFiltersGroup(): Group {
  const descriptions = [
    "Whole JSON documents and JSON Lines, regardless of extension",
    "JSON objects and arrays in logs. Keep surrounding text",
    "ISO timestamps with a time zone",
    "Hyphenated UUIDs",
    "Ignore whitespace changes in this tab, except in normalized JSON",
    "Show spaces ·  tabs →  and line endings ↵ in this tab",
  ];
  return {
    id: "built-in-text-filters", title: "Built-in Filters",
    setting: { kind: "prefGroup", keys: [defaultsKey], resetWarning: "Clear default filters for new tabs." },
    rows: reservedNames.map((label, i) => ({
      id: "builtin:" + label, label, sub: descriptions[i],
      control: { type: "value", text: prefs.get(defaultsKey).includes(label) ? "Default" : "" },
    })),
  };
}

export function textFiltersGroup(): Group {
  const list = filters();
  const rows = list.map((rule, i): Row => {
    const edit = () => confirm.run(editor(i, rule));
    const move = (offset: number) => {
      const next = [...list];
      next.splice(i, 1);
      next.splice(i + offset, 0, rule);
      return prefs.set(key, next);
    };
    return {
      id: "filter:" + rule.name, label: rule.name, sub: (prefs.get(defaultsKey).includes(ruleId(rule)) ? "Default · " : "") + rule.pattern + " → " + (rule.replacement || "[…]"), excerpt: true,
      control: { type: "button", label: "Edit…", run: edit },
      more: () => {
        const entries: MenuEntry[] = [{ kind: "item", label: "Edit…", icon: menuIcons.edit, run: edit }];
        if (i) entries.push({ kind: "item", label: "Move Up", icon: menuIcons.up, run: () => move(-1) });
        if (i + 1 < list.length) entries.push({ kind: "item", label: "Move Down", icon: menuIcons.down, run: () => move(1) });
        entries.push({ kind: "sep" }, { kind: "item", label: "Remove Filter", icon: menuIcons.drop, danger: true,
          run: async () => {
            if (!await prefs.set(key, list.filter((_, j) => j !== i))) return;
            const saved = prefs.get(defaultsKey);
            if (saved.includes(ruleId(rule))) await prefs.set(defaultsKey, saved.filter(id => id !== ruleId(rule)));
          } });
        return entries;
      },
    };
  });
  rows.push({ id: "filter-add", label: "Add a text filter", off: () => list.length >= 16,
    control: { type: "button", label: "Add…", run: () => confirm.run(editor(-1, { name: "", pattern: "", replacement: "", id: crypto.randomUUID() })) } });
  return { title: "Custom Filters", id: "text-filters", rows,
    setting: { kind: "prefGroup", keys: [key], resetWarning: "Your text filters will be removed." },
    foot: "Choose filters in Text for this tab. Save as Default applies the selection to new repository tabs. Rules run from top to bottom after JSON, timestamps and UUIDs." };
}
