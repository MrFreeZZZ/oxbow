import { compareLabel, compareRef } from "./compareRefs.ts";
import type { CompareMode, Comparison, History, OutsideChange } from "./types";

export type Revision = { kind: "reference"; ref: string } | { kind: "commit"; id: string; summary: string };
export type WorkingScope = "allChanges" | "stagedOnly";
export type WorkingTarget = { kind: "workingCopy"; scope: WorkingScope };
export type ComparisonQuery = { base: Revision; target: Revision | WorkingTarget; mode: CompareMode };
export type ComparisonDraft = { base: Revision | null; target: Revision | WorkingTarget | null };
export type CompareLocation = { custom?: ComparisonQuery; base: string; target: string | WorkingTarget; mode: CompareMode };
export interface WorkingComparison {
  comparison: Comparison;
  scope: WorkingScope;
  unmergedPaths: string[];
}

export const scopeLabel = (scope: WorkingScope) => scope === "allChanges" ? "All Changes" : "Staged Only";
export const scopeIcon = (scope: WorkingScope) => scope === "allChanges" ? "layers" : "list-checks";
export const revisionValue = (r: Revision) => r.kind === "reference" ? r.ref : r.id;

export function comparisonTitle(base: string, target: CompareLocation["target"]) {
  const name = typeof target === "string" ? compareLabel(target) : "Working Copy · " + scopeLabel(target.scope);
  return name + " with " + compareLabel(base);
}

export function locationOf(query: ComparisonQuery): CompareLocation {
  return {
    custom: query,
    base: revisionValue(query.base),
    target: query.target.kind === "workingCopy" ? query.target : revisionValue(query.target),
    mode: query.mode,
  };
}

// Keep search results outside the loaded graph available after Back, swaps and scope changes.
export function commitSubject(query: ComparisonQuery | undefined, id: string) {
  if (!query) return;
  for (const side of [query.base, query.target]) {
    if (side.kind === "commit" && side.id === id) return side.summary;
  }
}

export function defaultComparison(history: History): ComparisonDraft {
  const { branch, commit } = history.head;
  const current = branch && compareRef("local", branch);
  return {
    base: history.trunkRef && history.trunkRef !== current ? { kind: "reference", ref: history.trunkRef } : null,
    target: current ? { kind: "reference", ref: current } :
      commit ? { kind: "commit", id: commit, summary: history.rows.find(r => r.id === commit)?.summary ?? "" } : null,
  };
}

export function revisionId(side: ComparisonDraft["target"], history: History) {
  if (!side || side.kind === "workingCopy") return null;
  if (side.kind === "commit") return side.id;
  return history.refs.find(r => (r.kind === "local" || r.kind === "remote" || r.kind === "tag")
    && compareRef(r.kind, r.name) === side.ref)?.target ?? null;
}

export function tracksBranch(base: string, target: string) {
  return [base, target].some(ref => ref === "HEAD" || ref.startsWith("refs/heads/") || ref.startsWith("refs/remotes/"));
}

// A fixed commit needs no tracking. A missing ref must still signal a change.
export function comparisonTip(value: string, history: History) {
  if (value === "HEAD") return history.head.commit;
  if (value.startsWith("refs/")) return revisionId({ kind: "reference", ref: value }, history);
  return undefined;
}

export function canCompare(draft: ComparisonDraft, history: History) {
  const a = revisionId(draft.base, history);
  if (!a || !history.head.commit) return false;
  if (draft.target?.kind === "workingCopy") return true;
  const b = revisionId(draft.target, history);
  return !!b && a !== b;
}

// Ref-only changes are tracked separately by the selected base and checkout IDs.
export function workingChange(scope: WorkingScope, change: Pick<OutsideChange, "git" | "files" | "refsOnly">) {
  return !change.refsOnly && (change.git || (change.files && scope === "allChanges"));
}
