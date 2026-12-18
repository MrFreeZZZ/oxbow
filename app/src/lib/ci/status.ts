import type { LucideName } from "../LucideIcon.svelte";
import type { CiStatus } from "./types.ts";

export interface StatusPresentation {
  label: string;
  ariaLabel: string;
  icon: LucideName;
  token: "accent-text" | "green" | "orange" | "red" | "text2";
}

const states: Record<CiStatus, [string, LucideName, StatusPresentation["token"], string?]> = {
  running: ["Running", "loader-circle", "accent-text"],
  failed: ["Failed", "circle-x", "red"],
  passed: ["Passed", "circle-check", "green"],
  warning: ["Warning", "triangle-alert", "orange", "Passed with warnings"],
  queued: ["Queued", "clock", "orange"],
  canceled: ["Canceled", "circle-stop", "text2"],
  skipped: ["Skipped", "circle-dashed", "text2"],
  manual: ["Manual", "square-play", "text2"],
  waiting: ["Approval", "lock", "orange", "Waiting for approval"],
  unknown: ["Unknown", "circle-help", "text2"],
};

export function statusPresentation(status: CiStatus, raw?: string | null): StatusPresentation {
  const [short, icon, token, full] = states[status];
  const label = status === "unknown" && raw ? raw : short;
  return { label, icon, token, ariaLabel: full ?? label };
}

interface Timing {
  startedAt: number | null;
  finishedAt: number | null;
  duration?: number | null;
  status: CiStatus;
}

export function ciDuration(row: Timing, now = Date.now() / 1000): string {
  if (row.startedAt == null || !Number.isFinite(row.startedAt)) return "—";
  const end = row.finishedAt ?? (row.status === "running" ? now : null);
  const seconds = row.duration ?? (end == null ? NaN : Math.floor(end - row.startedAt));
  if (!Number.isFinite(seconds) || seconds < 0) return "—";
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}
