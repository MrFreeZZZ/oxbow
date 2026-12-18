// Mirrors oxbow_core::ci. IDs stay strings. All timestamps and durations are in seconds.

export type CiProvider =
  "github" | "gitlab";

export interface CiTarget {
  provider: CiProvider;
  host: string;
  projectId: string;
  webUrl?: string;
  path: string;
  account: string;
  session: string;
}

export interface RunKey {
  target: CiTarget;
  id: string;
}

export interface JobKey {
  run: RunKey;
  attempt: number | null;
  id: string;
}

export type CiStatus =
  "running" | "queued" | "passed" | "failed" | "canceled" |
  "skipped" | "manual" | "waiting" | "warning" | "unknown";

export type CiError =
  "signedOut" | "forbidden" | "unavailable" | "notFound" | "offline" |
  "rateLimited" | "unsupported" | "stale" | "canceled" | "unknownOutcome";

export type CiRefType =
  "branch" | "tag" | "unknown";

export type CiAction =
  "cancelRun" | "rerunFailed" | "rerunAll" | "runAgain" | "rerunJob" |
  "cancelJob" | "playJob" | "playStage" | "approve" | "reject";

export interface CiQuery {
  workflowId?: string | null;
  refName?: string | null;
  source?: string | null;
  sha?: string | null;
  status?: CiStatus | null;
}

export interface CiRateLimit {
  remaining: number | null;
  resetAt: number | null;
  retryAfter: number | null;
}

export interface CiPage<T> {
  items: T[];
  etag: string | null;
  unchanged: boolean;
  nextCursor: string | null;
  complete: boolean;
  rateLimit: CiRateLimit | null;
}

export interface CiSummary {
  running: number | null;
  queued: boolean;
  fresh: boolean;
  complete: boolean;
  rateLimit: CiRateLimit | null;
}

export interface CiWorkflow {
  id: string;
  name: string;
  path: string;
}

export type Artifact = { id: string; name: string; size: number | null; expired: boolean; job: string | null };
export type CiFileRef = { kind: "log"; key: JobKey } | { kind: "artifact"; key: RunKey; id: string; name: string };
export type LogWindow = { text: string; skippedLines: number; truncated: boolean };
export type LogCursor = { bytes: number; version: string };
export type LogChunk = LogWindow & { cursor: LogCursor; append: boolean };
export type CiRef = { name: string; kind: CiRefType; sha: string };
export type WorkflowInput = { key: string; label: string; kind: "boolean"|"number"|"choice"|"string"|"environment"; required: boolean; default: string | null; options: string[] };
type Fields = Record<string,string>;
type RunOrigin = { run: string; sha: string };
export type CiIntent =
  | { kind: "start"; reference: CiRef; workflow: string | null; fields: Fields }
  | RunOrigin & { kind: "run"; attempt: number | null; action: CiAction; reference: CiRef | null }
  | RunOrigin & { kind: "job"; attempt: number | null; job: string; status: CiStatus; action: CiAction; fields: Fields }
  | RunOrigin & { kind: "stage"; stage: string; jobs: string[]; fields: Fields }
  | RunOrigin & { kind: "deployment"; job: string; deployment: string; environment: string; approve: boolean; play: boolean; comment: string };
export type CiOutcome = {run:string|null; job:string|null; started:string[]; stopped:string|null; approvedOnly:boolean; uncertain:boolean};

export interface RunSummary {
  key: RunKey;
  number: string;
  title: string;
  source: string;
  actor: string | null;
  workflow: CiWorkflow | null;
  attempt: number | null;
  refName: string;
  refType: CiRefType;
  sha: string;
  createdAt: number | null;
  startedAt: number | null;
  finishedAt: number | null;
  duration: number | null;
  status: CiStatus;
  rawStatus: string;
  conclusion: string | null;
  reviews: string[];
  webUrl: string | null;
}

export interface CiStep {
  number: number;
  name: string;
  status: CiStatus;
  rawStatus: string;
  conclusion: string | null;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface CiJob {
  gate?: "unknown" | "ready" | { waiting: string };
  deployment?: { id: string; environment: string; pending: number; rejected: boolean } | null;
  key: JobKey;
  name: string;
  stage: string | null;
  status: CiStatus;
  rawStatus: string;
  conclusion: string | null;
  startedAt: number | null;
  finishedAt: number | null;
  duration: number | null;
  webUrl: string | null;
  allowFailure: boolean;
  retried: boolean;
  steps: CiStep[];
  actions: CiAction[];
}

export interface RunDetail {
  summary: RunSummary;
  jobs: CiJob[];
  stages: string[] | null;
  jobsComplete: boolean;
  reviewsComplete: boolean;
  actions: CiAction[];
}
