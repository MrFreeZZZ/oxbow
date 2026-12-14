import type { OpEntry } from "./types";

export type StepTarget = { id: string; after: boolean; later: number };

/** Only the first step of the original, newest-first log can be undone. */
export function stepTarget(all: readonly OpEntry[], id: string): StepTarget | null {
  const later = all.findIndex(entry => entry.id === id);
  return later < 0 ? null : { id, after: later > 0, later };
}
