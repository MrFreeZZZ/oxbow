import assert from "node:assert/strict";
import { LOOK_CACHE_KEY, readLookCache, writeLookCache, type LookKey } from "../src/lib/lookCache.ts";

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

const preferences: Record<string, unknown> = {
  "oxbow.theme.dark": "nightowl/dark",
  "oxbow.theme.detectSystem": false,
  "oxbow.text.fontSize": 16,
  "oxbow.unknown": "ignored",
};
writeLookCache((key) => preferences[key], storage);

const storedRaw = JSON.parse(storage.getItem(LOOK_CACHE_KEY)!);
assert.equal("oxbow.unknown" in storedRaw, false);

const roundTrip = readLookCache(acceptAll, storage);
assert.deepEqual(roundTrip, {
  "oxbow.theme.dark": "nightowl/dark",
  "oxbow.theme.detectSystem": false,
  "oxbow.text.fontSize": 16,
});
writeLookCache((key) => roundTrip[key], storage);
assert.equal(storage.writes, 1, "another window with the same snapshot needn't write it again");

// Reject invalid entries selectively while keeping valid ones.
storage.setItem(LOOK_CACHE_KEY, JSON.stringify({
  "oxbow.theme.light": "estuary/light",
  "oxbow.theme.variant": "dark",
  "oxbow.text.fontSize": "not-a-number",
  "oxbow.unknown": 123,
  __proto__: { polluted: true },
}));
const filtered = readLookCache(
  (key, value) => key === "oxbow.text.fontSize" ? typeof value === "number" : typeof value === "string",
  storage,
);
assert.deepEqual(filtered, { "oxbow.theme.light": "estuary/light" });
assert.equal(Object.hasOwn(filtered, "__proto__"), false);

storage.setItem(LOOK_CACHE_KEY, JSON.stringify({ "oxbow.appearance": "light", "oxbow.theme": "dracula", "oxbow.theme.variant": "dark", "oxbow.theme.textContrast": 200 }));
const legacy: Partial<Record<LookKey, unknown>> = {
  "oxbow.theme.detectSystem": false,
  "oxbow.theme.manual": "dracula/light",
  "oxbow.theme.light": "dracula/light",
  "oxbow.theme.dark": "dracula/dark",
};
assert.deepEqual(readLookCache(acceptAll, storage), legacy);
writeLookCache((key) => legacy[key], storage);
assert.deepEqual(JSON.parse(storage.getItem(LOOK_CACHE_KEY)!), legacy);

// A stale pair can fill missing slots, but never overrides an explicit choice.
storage.setItem(LOOK_CACHE_KEY, JSON.stringify({
  "oxbow.theme": "ayu",
  "oxbow.appearance": "dark",
  "oxbow.theme.detectSystem": true,
  "oxbow.theme.manual": "estuary/light",
  "oxbow.theme.light": "nightowl/dark",
}));
assert.deepEqual(readLookCache(acceptAll, storage), {
  "oxbow.theme.detectSystem": true,
  "oxbow.theme.manual": "estuary/light",
  "oxbow.theme.light": "nightowl/dark",
  "oxbow.theme.dark": "ayu/dark",
});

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
const disabled: Partial<Record<LookKey, unknown>> = { "oxbow.theme.detectSystem": false };
writeLookCache((key) => disabled[key], throwing);
writeLookCache((key) => disabled[key], null);
