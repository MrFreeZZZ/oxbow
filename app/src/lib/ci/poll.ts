import type { CiRateLimit, CiSummary, CiTarget } from "./types.ts";

export interface PollContext {
  hidden: boolean;
  active: boolean;
  ci: boolean;
  busy: boolean;
}

export function nextDelayMs(context: PollContext): number {
  if (context.hidden) return 300_000;
  if (!context.active) return 120_000;
  if (!context.busy) return 60_000;
  return context.ci ? 5_000 : 15_000;
}

const accountKey = (target: CiTarget) => JSON.stringify([target.provider, target.host, target.account]);

// A summary has no session-bound keys. Runs, jobs and actions must stay in their own tab.
const pending = new Map<string, Promise<CiSummary>>();
export function sharedSummary(target: CiTarget, read: () => Promise<CiSummary>): Promise<CiSummary> {
  const key = JSON.stringify([accountKey(target), target.projectId, target.path]);
  const existing = pending.get(key);
  if (existing) return existing;
  const result = read().finally(() => pending.delete(key));
  pending.set(key, result);
  return result;
}

export class PollBudget {
  #until = new Map<string, number>();

  update(target: CiTarget, limit: CiRateLimit | null, now = Date.now()) {
    if (!limit) return;
    const reset = limit.remaining === 0 ? (limit.resetAt ? 1000 * limit.resetAt : now + 60_000) : 0;
    const retry = limit.retryAfter ? now + 1000 * limit.retryAfter : 0;
    const key = accountKey(target);
    if (reset || retry) this.#until.set(key, Math.max(reset, retry, this.#until.get(key) ?? 0));
  }

  wait(target: CiTarget, now = Date.now()): number {
    const key = accountKey(target);
    const ms = (this.#until.get(key) ?? 0) - now;
    if (ms > 0) return ms;
    this.#until.delete(key);
    return 0;
  }
}
