// How a window keeps its settings in step with settings.json while it saves them too. The backend
// numbers every change it writes, so a window takes a change only when it is newer than what it
// has for that key, whatever order the words arrive in. Saves of one key run one after another,
// in the order they were made, so the last one made is the one that stays.

/** Whether the change is newer than both the last event for the key and the last full load. */
export function isNewer(revisions: Record<string, number>, loaded: number, key: string, revision: number): boolean {
  return revision > Math.max(revisions[key] ?? -1, loaded);
}

/** The values after loading `values`, read at change `revision`: a key changed since keeps the
 *  value it has now. */
export function loadedOver(now: Record<string, unknown>, revisions: Record<string, number>, revision: number, values: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(now), ...Object.keys(values)])) {
    const value = (revisions[key] ?? -1) > revision ? now[key] : values[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Runs the saves of each key one after another, in the order they were made. A save that a
 *  newer one of the same key replaced before its turn is skipped and resolves to `skipped`. */
export class SaveQueue {
  #tails = new Map<string, Promise<unknown>>();
  #newest = new Map<string, number>();
  #count = 0;

  /** Wait for writes already queued by this window before reading their result from disk. */
  async settle(): Promise<void> {
    while (this.#tails.size) await Promise.all(this.#tails.values());
  }

  /** `work` gets whether its save is still the newest of its key, asked as it finishes. */
  run<T>(key: string, work: (newest: () => boolean) => Promise<T>, skipped: T): Promise<T> {
    const id = ++this.#count;
    this.#newest.set(key, id);
    const newest = () => this.#newest.get(key) === id;
    return this.after([key], async () => {
      if (!newest()) return skipped;
      try { return await work(newest); }
      finally { if (newest()) this.#newest.delete(key); }
    });
  }

  /** Run a step between earlier and later saves of these keys, even when a later save is queued. */
  after<T>(keys: readonly string[], work: () => Promise<T>): Promise<T> {
    const next = Promise.all(keys.map((key) => this.#tails.get(key))).then(work);
    const tail = next.catch(() => {}).then(() => {
      for (const key of keys) if (this.#tails.get(key) === tail) this.#tails.delete(key);
    });
    for (const key of keys) this.#tails.set(key, tail);
    return next;
  }
}
