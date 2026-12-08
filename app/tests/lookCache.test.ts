import assert from "node:assert/strict";
import { LOOK_CACHE_KEY, LOOK_KEYS, readLookCache, writeLookCache, type LookKey } from "../src/lib/lookCache.ts";

class MemoryStorage {
  data = new Map<string, string>();
  writes = 0;
  getItem(key: string): string | null {
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.writes++;
    this.data.set(key, value);
  }
}

const storage = new MemoryStorage();
const acceptAll = (_key: LookKey, value: unknown) => value !== null;

writeLookCache({
  "oxbow.theme": "nightowl",
  "oxbow.theme.textContrast": 200,
  "oxbow.appearance": "light",
  "oxbow.text.fontSize": 16,
  // Unknown key should not be persisted even if forced via cast.
  ...({ "oxbow.unknown": "ignored" } as Record<string, unknown>),
}, storage);

const storedRaw = JSON.parse(storage.getItem(LOOK_CACHE_KEY)!);
assert.equal("oxbow.unknown" in storedRaw, false);

const roundTrip = readLookCache(acceptAll, storage);
assert.deepEqual(roundTrip, {
  "oxbow.theme": "nightowl",
  "oxbow.theme.textContrast": 200,
  "oxbow.appearance": "light",
  "oxbow.text.fontSize": 16,
});
writeLookCache(roundTrip, storage);
assert.equal(storage.writes, 1, "another window with the same snapshot needn't write it again");

// Reject invalid entries selectively while keeping valid ones.
storage.setItem(LOOK_CACHE_KEY, JSON.stringify({
  "oxbow.theme": "estuary",
  "oxbow.theme.variant": "dark",
  "oxbow.text.fontSize": "not-a-number",
  "oxbow.unknown": 123,
  __proto__: { polluted: true },
}));
const filtered = readLookCache(
  (key, value) => key === "oxbow.text.fontSize" ? typeof value === "number" : typeof value === "string",
  storage,
);
assert.deepEqual(filtered, { "oxbow.theme": "estuary" });
assert.equal(Object.hasOwn(filtered, "__proto__"), false);

storage.setItem(LOOK_CACHE_KEY, JSON.stringify({ "oxbow.appearance": "light", "oxbow.theme": "dracula", "oxbow.theme.variant": "dark" }));
const legacy = { "oxbow.appearance": "light", "oxbow.theme": "dracula" };
assert.deepEqual(readLookCache(acceptAll, storage), legacy);
writeLookCache(legacy, storage);
assert.deepEqual(JSON.parse(storage.getItem(LOOK_CACHE_KEY)!), legacy);

// Malformed and non-object payloads fail safely to {}.
for (const bad of ["not-json", "[]", '"str"', "null", "42"]) {
  storage.setItem(LOOK_CACHE_KEY, bad);
  assert.deepEqual(readLookCache(acceptAll, storage), {});
}

// Throwing or missing storage must not throw.
const throwing = {
  getItem() { throw new Error("denied"); },
  setItem() { throw new Error("quota"); },
};
assert.deepEqual(readLookCache(acceptAll, throwing), {});
assert.deepEqual(readLookCache(acceptAll, null), {});
writeLookCache({ [LOOK_KEYS[0]]: "dark" }, throwing);
writeLookCache({ [LOOK_KEYS[0]]: "dark" }, null);
