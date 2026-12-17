import assert from "node:assert/strict";
import { test } from "node:test";
import { candidateRows, refreshListing, reimportKind, changeRows, updatePreview } from "../src/lib/themeImport.ts";
import { themeSample, filterThemes } from "../src/lib/themePicker.ts";

test("local results keep both versions and identify the second variant independently", () => {
  const packages = ["1.0", "2.0"].map((version, index) => ({
    key: "key" + index, name: "night", displayName: "Night Sky", publisher: "Ocean", version,
    license: "MIT", warnings: [], source: "vscode" as const,
    variants: ["Midnight", "Midnight Soft"].map((name, i) => ({
      variantId: "v" + i, name, look: "dark" as const, highContrast: false, inferred: false,
    })),
  }));
  const rows = candidateRows(packages);
  assert.equal(new Set(rows.map(r => r.id)).size, 4);
  const soft = filterThemes(rows, "sky ocean soft");
  assert.deepEqual(soft.map(t => [t.id, t.version, t.license]), [
    ["user/key0/v1/dark", "1.0", "MIT"], ["user/key1/v1/dark", "2.0", "MIT"],
  ]);
  const updated = refreshListing({ title: "Extensions", packages }, {
    name: "night", inferred: false, warnings: [], duplicate: null,
    entries: [{ ...rows[2], packageName: "Night 3", version: "3.0", license: "BSD", revision: "new" }],
  });
  assert.equal(updated.packages[0], packages[0]);
  const refreshed = candidateRows(updated.packages);
  assert.deepEqual(refreshed.map(t => t.id), rows.slice(0, 3).map(t => t.id));
  assert.deepEqual(filterThemes(refreshed, "3.0").map(t => [t.name, t.packageName, t.license]), [["Midnight", "Night 3", "BSD"]]);
  assert.deepEqual(filterThemes(refreshed, "2.0"), []);
});

test("an explicit type replaces the inferred base after the JSON changes", () => {
  const pkg = {
    key: "key", source: "file" as const, name: "Snow", displayName: "Snow", warnings: [],
    variants: [{ variantId: "v", name: "Snow", look: "dark" as const, highContrast: false, inferred: true }],
  };
  const listing = refreshListing({ title: "Snow.json", packages: [pkg] }, {
    name: "Snow", inferred: false, warnings: [], duplicate: null,
    entries: [{ ...candidateRows([pkg])[0], id: "user/key/v/light", look: "light", revision: "new" }],
  });
  assert.equal(listing.packages[0].variants[0].inferred, false);
  assert.deepEqual(candidateRows(listing.packages).map(t => t.id), ["user/key/v/light"]);
});

test("the installed catalog paints a checked sample without loading the payload", () => {
  const entry = {
    id: "user/pkg/soft/dark", name: "Soft", source: "vsix" as const, packageId: "pkg", variantId: "soft",
    look: "dark" as const, revision: "v1", highContrast: false,
  };
  const sample = ["#122233", "#DDEEFF", "#123456", "#111111"];
  assert.deepEqual(themeSample({ ...entry, sample }), { bg: sample[0], kw: sample[1], fn: sample[2], str: sample[3] });
  assert.deepEqual(themeSample({ ...entry, sample: ["url(external)", null, "var(--unknown)"] }), themeSample(entry));
});

test("package management only offers local sources for reimport", () => {
  assert.deepEqual(["file", "vsix", "vscode", "openvsx", "builtin"].map(source =>
    reimportKind(source as Parameters<typeof reimportKind>[0])), ["file", "vsix", "folder", undefined, undefined]);
});

test("updates preview the same variant after a rename and list removals independently of labels", () => {
  const pkg = {
    key: "candidate", source: "openvsx" as const, name: "night", displayName: "Night", warnings: [],
    variants: ["another", "original"].map((variantId, i) => ({
      variantId, name: i ? "Renamed" : "Midnight", look: "dark" as const, highContrast: false, inferred: false,
    })),
  };
  const [added, renamed] = candidateRows([pkg]);
  const [old] = candidateRows([{ ...pkg, key: "installed", variants: [{ ...pkg.variants[1], name: "Midnight" }] }]);
  assert.deepEqual(updatePreview(pkg, old), renamed);
  assert.deepEqual(updatePreview(pkg, { ...old, variantId: "gone" }), added);
  const plan = {
    planId: "plan", previous: [old], removed: [], added: [added], replacements: [],
    entries: [added, { ...old, name: renamed.name }],
  };
  assert.deepEqual(changeRows(plan).map(t => [t.name, t.meta]), [["Midnight", "Added"], ["Midnight → Renamed", "Updated"]]);
});

test("confirmation names all affected settings even when a single theme disappears", () => {
  const entry = {
    id: "user/pkg/soft/light", name: "Soft", source: "vsix" as const, packageId: "pkg", variantId: "soft",
    look: "light" as const, revision: "v1", highContrast: false,
  };
  const rows = changeRows({
    planId: "plan", previous: [entry], removed: [entry], added: [], entries: [],
    replacements: [
      { slot: "oxbow.theme.manual", id: entry.id, replacement: "vscode-2026/light" },
      { slot: "oxbow.theme.light", id: entry.id, replacement: "vscode-2026/light" },
      { slot: "oxbow.theme.dark", id: entry.id, replacement: "vscode-2026/dark" },
    ],
  });
  assert.deepEqual(rows.map(row => [row.name, row.meta]), [
    ["Soft", "Removed"], ["Manual", "Soft → Light 2026"], ["Light", "Soft → Light 2026"], ["Dark", "Soft → Dark 2026"],
  ]);
});
