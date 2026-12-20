import assert from "node:assert/strict";
import { prepareTheme } from "../src/lib/themeCatalog.ts";
import { defaultCodeTheme, themeVariables } from "../src/lib/themes.ts";
import type { CachedTheme } from "../src/lib/lookCache.ts";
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
assert.deepEqual(filtered, { "oxbow.theme.light": defaultCodeTheme("light") });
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
  "oxbow.theme.manual": defaultCodeTheme("light"),
  "oxbow.theme.light": "nightowl/dark",
  "oxbow.theme.dark": "ayu/dark",
});

for (const mode of ["light", "dark"] as const) {
  storage.setItem(LOOK_CACHE_KEY, JSON.stringify({ "oxbow.theme": "estuary", "oxbow.appearance": mode }));
  assert.deepEqual(readLookCache(acceptAll, storage), {
    "oxbow.theme.detectSystem": false,
    "oxbow.theme.manual": defaultCodeTheme(mode),
    "oxbow.theme.light": defaultCodeTheme("light"),
    "oxbow.theme.dark": defaultCodeTheme("dark"),
  });
}
storage.setItem(LOOK_CACHE_KEY, JSON.stringify({
  "oxbow.theme.manual": "user/missing/estuary/dark",
  "oxbow.theme.light": "estuary/dark",
  "oxbow.theme.dark": "estuary/light",
  "oxbow.text.font": "estuary/light",
}));
const beforeRead = storage.writes;
assert.deepEqual(readLookCache(acceptAll, storage), {
  "oxbow.theme.manual": "user/missing/estuary/dark",
  "oxbow.theme.light": defaultCodeTheme("dark"),
  "oxbow.theme.dark": defaultCodeTheme("light"),
  "oxbow.text.font": "estuary/light",
});
assert.equal(storage.writes, beforeRead);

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

// Cache only the color roles for the selected version, never TextMate rules.
const entry = {
  id: "user/p1/soft/light", packageId: "p1", variantId: "soft", look: "light", revision: "r1",
  source: "file", name: "Soft", highContrast: false,
} as const;
const { theme } = prepareTheme(entry, {
  colors: {
    "editor.background": "#FFEEDD", "sideBar.background": "#FFF0F0",
    "diffEditor.insertedLineBackground": "#01234533", "diffEditor.insertedTextBorder": "#abc8",
  },
  syntax: { settings: [{ scope: "comment", settings: { foreground: "#1234AB" } }], brackets: [] },
});
const selected = { ...preferences, "oxbow.theme.dark": entry.id } as Record<string, unknown>;
writeLookCache(key => selected[key], storage, [{ theme, revision: entry.revision }]);
const external = JSON.parse(storage.getItem(LOOK_CACHE_KEY)!);
assert.equal(external.version, 1);
assert.equal(external.themes.length, 1);
assert.equal(external.themes[0].revision, "r1");
assert.doesNotMatch(JSON.stringify(external), /settings|scope|brackets|syntax/);
const restored: CachedTheme[] = [];
readLookCache(acceptAll, storage, restored);
const restoredVars = themeVariables(restored[0].theme);
assert.deepEqual(restoredVars, themeVariables(theme));
assert.equal(restoredVars["--diff-add-border"], "#AABBCC88");
assert.ok(!("--diff-del-border" in restoredVars));
for (const corrupt of [
  { version: 2 },
  { themes: [null] },
  { "oxbow.theme.dark": "user/p1/other/light" },
  { themes: [{ revision: "../r2", theme }] },
  ...[
    { look: "dark" },
    { palette: { ...theme.palette, bg: "url(file:///example)" } },
    { workbench: { "sideBar.background": "var(--fake)" } },
    { workbench: { unknown: "#AABBCC" } },
    { diffLayers: { addLine: "red" } },
    { diffLayers: { unknown: "#000000" } },
  ].map(fields => ({ themes: [{ revision: "r1", theme: { ...theme, ...fields } }] })),
]) {
  storage.setItem(LOOK_CACHE_KEY, JSON.stringify({ ...external, ...corrupt }));
  const items: CachedTheme[] = [];
  assert.equal(readLookCache(acceptAll, storage, items)["oxbow.text.fontSize"], 16);
  assert.deepEqual(items, []);
}
