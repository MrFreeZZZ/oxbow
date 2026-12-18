import type { CiJob, RunSummary } from "../../src/lib/ci/types.ts";
import run from "./ciRun.json" with { type: "json" };

// Shared with the Rust IPC round-trip test.
export const githubRun = run as RunSummary;

export const gitlabRun: RunSummary = {
  ...githubRun,
  key: {
    target: { ...githubRun.key.target, provider: "gitlab", host: "gitlab.example/forge", path: "team/tools/atlas", projectId: "456" },
    id: "98765",
  },
  number: "2845", source: "merge_request_event", workflow: null, attempt: null,
  rawStatus: "failed", conclusion: null, reviews: ["84"], webUrl: null,
};

export function failedJobs(run: RunSummary): CiJob[] {
  const lab = run.key.target.provider === "gitlab";
  return ([
    ["Build", "Build", "passed", 32],
    ["Test", "Lint", "passed", 13],
    ["Test", "Unit tests", "passed", 28],
    ["Test", "Integration tests", "failed", 63],
    ["Package", "Upload artifacts", "skipped", null],
  ] as const).map(([stage, name, status, duration], index) => {
    const raw = status === "passed" ? "success" : status;
    return {
      key: { run: run.key, attempt: run.attempt, id: String(100 + index) },
      name: lab ? name.toLowerCase().replaceAll(" ", "-") : name,
      stage: lab ? stage : null, status, rawStatus: lab ? raw : "completed",
      conclusion: lab ? null : status === "failed" ? "failure" : raw,
      startedAt: duration && run.finishedAt ? run.finishedAt - duration : null,
      finishedAt: duration ? run.finishedAt : null, duration, webUrl: null,
      allowFailure: false, retried: false, steps: [], actions: [],
    };
  });
}
