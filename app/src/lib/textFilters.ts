import type { FileDiff, Hunk } from "./types";

export type TextRule = { id?: string; name: string; pattern: string; replacement: string };
export const builtIns = ["Normalize JSON", "Normalize Embedded JSON", "Ignore Timestamps", "Ignore UUIDs"];
export const ignoreSpaces = "Ignore Whitespace";
export const showMarks = "Show Invisible Characters";
// Bound the extra DOM for one logical line before syntax, word and Find runs split it.
export function markWhitespace(text: string) {
  if (text.length > 4096) return false;
  let marks = 0;
  for (const char of text) {
    if ((char === " " || char === "\t") && ++marks > 256) return false;
  }
  return marks > 0;
}

export const whitespace = [ignoreSpaces, showMarks];
export const reservedNames = [...builtIns, ...whitespace];
export type TextOptions = {
  ignore_whitespace: boolean;
  json: boolean;
  embedded: boolean;
  expect_json: boolean;
  timestamps: boolean;
  uuids: boolean;
  rules: TextRule[];
  whole: boolean;
  original: boolean;
};

export function filtersProblem(list: unknown[]): string | null {
  if (list.length > 16) return "Keep at most 16 text filters";
  const names = new Set(reservedNames);
  const ids = new Set<string>();
  const bytes = new TextEncoder();
  for (const value of list) {
    const rule = value as Partial<TextRule> | null;
    if (!rule || typeof rule.name !== "string" || typeof rule.pattern !== "string" || typeof rule.replacement !== "string")
      return "Each text filter needs a name, pattern and replacement";
    if (!rule.name.trim() || rule.name !== rule.name.trim() || rule.name.length > 80 || /[\r\n\0]/.test(rule.name))
      return "Enter a name of up to 80 characters without surrounding spaces";
    if (names.has(rule.name)) return "Choose a unique filter name";
    names.add(rule.name);
    if (rule.id !== undefined && (typeof rule.id !== "string" || !/^[\w-]{1,64}$/.test(rule.id) || ids.has(rule.id)))
      return "Each text filter ID must be unique and contain only letters, digits, underscores or hyphens";
    if (rule.id) ids.add(rule.id);
    if (!rule.pattern || bytes.encode(rule.pattern).length > 512) return "Enter a pattern of up to 512 bytes";
    if (/[\r\n\0]/.test(rule.replacement) || bytes.encode(rule.replacement).length > 256)
      return "Use a single-line replacement of up to 256 bytes";
  }
  return null;
}

// UI-created rules retain their identity across renames. Hand-written settings can omit id.
export const ruleId = (rule: TextRule) => rule.id ? "id:" + rule.id : "name:" + rule.name;

export function filterChoices(rules: TextRule[]) {
  const named = (label: string) => ({ id: label, label });
  return [...builtIns.map(named), ...rules.map(rule => ({ id: ruleId(rule), label: rule.name })), ...whitespace.map(named)];
}

export function syncTabFilters(selected: Set<string>, rules: TextRule[], initial?: string[]) {
  const valid = new Set(filterChoices(rules).map(c => c.id));
  if (initial) {
    selected.clear();
    for (const id of initial) if (valid.has(id)) selected.add(id);
  }
  for (const id of selected) if (!valid.has(id)) selected.delete(id);
}

export function textOptions(selected: string[], rules: TextRule[], whole: boolean, original: boolean, path = ""): TextOptions {
  const enabled = (name: string) => !original && selected.includes(name);
  return {
    ignore_whitespace: enabled(ignoreSpaces),
    json: enabled(builtIns[0]), embedded: enabled(builtIns[1]), expect_json: /\.(json|jsonl|ndjson)$/i.test(path),
    timestamps: enabled(builtIns[2]), uuids: enabled(builtIns[3]),
    rules: rules.filter(rule => enabled(ruleId(rule))), whole, original,
  };
}

export function canFilter(diff: FileDiff) {
  return diff.old?.kind === "blob" && diff.new?.kind === "blob" && !diff.limited && !diff.tooLarge &&
    !diff.file.binary && !diff.file.lfs && !diff.submodule && !diff.file.submodule && !diff.file.eol;
}

// Null sources route highlighting to patch text and keep context reads away from the original blobs.
export function projected(diff: FileDiff, hunks: Hunk[]): FileDiff {
  return { ...diff, hunks, old: null, new: null, lineEndings: undefined };
}
