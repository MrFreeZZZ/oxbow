import type { CiProvider, RunSummary } from "./types.ts";

export function historyRuns(rows: RunSummary[], sha: string) {
  return rows.filter(row => row.sha === sha);
}

export function reviewRuns(rows: RunSummary[], provider: CiProvider, number: number) {
  return rows.filter(row => row.key.target.provider === provider && row.reviews.includes(String(number)));
}

export const fullSha = (sha: string) => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha);

export function sourceLocation(raw: string, line: number, sha: string) {
  const path = raw.replace(/:\d+$/, "").replace(/^\.\//, "");
  if (!fullSha(sha) || !Number.isSafeInteger(line) || line < 1 ||
      /[\\:\x00-\x1f\x7f]/.test(path) || path.split("/").some(part => !part || part === "." || part === "..")) return null;
  return { rev: sha, path, line, label: null };
}
