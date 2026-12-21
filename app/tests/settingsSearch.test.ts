import assert from "node:assert/strict";
import test from "node:test";
import { filterGroup, highlightTerms, searchTerms, storedSetting } from "../src/lib/settingsSearch.ts";
import type { Group, Row } from "../src/lib/settingsRows.ts";
import type { PrefKey } from "../src/lib/prefs.svelte.ts";

const pref = (id: PrefKey, label: string): Row => ({ id, label, setting: { kind: "pref", key: id } });
const fonts = { title: "Code text", rows: [pref("oxbow.text.font", "Font"), pref("oxbow.text.fontSize", "Size")] };
const theme: Group = {
  title: "Theme",
  setting: { kind: "prefGroup", keys: ["oxbow.theme.detectSystem", "oxbow.theme.dark", "oxbow.theme.light"], retiredKeys: ["oxbow.theme.variant"] },
  rows: [{ id: "theme", label: "Theme", setting: { kind: "pref", key: () => "oxbow.theme.light", resetWithGroup: true } }],
};
const find = (group: Group, query: string, stored?: string) =>
  filterGroup("Appearance", group, searchTerms(query), stored === undefined ? undefined : (key) => key === stored);

test("settings search combines words across labels, groups and camel-case IDs", () => {
  for (const q of ["font size", " Size   FONT ", "code size", "oxbow.text.fontSize", "appearance size"]) {
    assert.deepEqual(find(fonts, q)?.rows, [fonts.rows[1]]);
  }
  assert.equal(find(fonts, "font color"), null);
  assert.deepEqual(find(theme, "dark mode")?.rows, theme.rows);
  assert.deepEqual(find(theme, "Code theme")?.rows, theme.rows);
  const fetch = pref("oxbow.fetch.auto", "Fetch remotes automatically");
  assert.deepEqual(find({ title: "Fetch", rows: [fetch] }, "auto fetch")?.rows, [fetch]);
});

test("Changed combines with search and follows reset scope including retired keys", () => {
  assert.deepEqual(find(fonts, "", "oxbow.text.fontSize")?.rows, [fonts.rows[1]]);
  assert.equal(find(fonts, "size", "oxbow.text.font"), null);
  assert.equal(find(fonts, "", ""), null);
  assert.deepEqual(find(theme, "", "oxbow.theme.variant")?.rows, theme.rows);
  assert.equal(storedSetting(theme.rows[0].setting, (key) => key === "oxbow.theme.light"), true);
  assert.equal(storedSetting(undefined, () => true), false);
  const list: Group = { title: "Prefixes", setting: { kind: "prefGroup", keys: ["oxbow.branch.prefixes"] },
    rows: [{ id: "a", label: "feature/" }, pref("oxbow.branch.repoPrefixes", "Also offer repository prefixes")] };
  assert.deepEqual(find(list, "", "oxbow.branch.repoPrefixes")?.rows, [list.rows[1]]);
  assert.deepEqual(find(list, "", "oxbow.branch.prefixes")?.rows, [list.rows[0]]);
  assert.equal(find(list, "feature", "oxbow.branch.repoPrefixes"), null);
});

test("highlights literal terms without interpreting patterns or losing original text", () => {
  const chunks = highlightTerms("Size [a.*] and SIZE", searchTerms("[a.*] size"));
  assert.equal(chunks.join(""), "Size [a.*] and SIZE");
  assert.deepEqual(chunks.filter((_, i) => i % 2), ["Size", "[a.*]", "SIZE"]);
});

test("script previews bound repeated highlights and still find matches near the end", () => {
  const script = "e".repeat(64000) + " deploy";
  const command: Row = { id: "command:build", label: "Build", sub: script, excerpt: true };
  assert.deepEqual(find({ rows: [command] }, "deploy")?.rows, [command]);
  const end = highlightTerms(script, ["deploy"], true);
  assert.equal(end[1], "deploy");
  assert.ok(end.join("").length < 200);
  assert.ok(highlightTerms(script, ["e"], true).length < 400);
  assert.deepEqual(highlightTerms(script, []), [script]);
  const edges = "x".repeat(12) + "📦" + "x".repeat(23) + "deploy" + "x".repeat(149) + "📦" + "x".repeat(15);
  const excerpt = highlightTerms(edges, ["deploy"], true);
  assert.equal(excerpt[1], "deploy");
  assert.equal(excerpt.join(""), "…" + edges.slice(12, -15) + "…");
});

test("shortcut overrides keep their reset heading but only changed commands appear", () => {
  const keys: Group = { title: "Shortcut Overrides", setting: { kind: "prefGroup", keys: ["oxbow.keyboard.shortcuts"] }, rows: [] };
  const git: Group = { title: "Git", rows: [
    { id: "keys:push", label: "Push", changed: () => true },
    { id: "keys:pull", label: "Pull", changed: () => false },
  ] };
  const stored = "oxbow.keyboard.shortcuts";
  const combined = { ...keys, rows: git.rows };
  assert.deepEqual(find(combined, "", stored)?.rows, [git.rows[0]]);
  assert.deepEqual(find(combined, "hotkeys push", stored)?.rows, [git.rows[0]]);
  assert.equal(find(combined, "pull", stored), null);
  assert.equal(find(keys, "", stored), null);
  assert.equal(find({ ...keys, rows: [git.rows[1]] }, "shortcut", stored), null);
  assert.deepEqual(find(git, "", stored)?.rows, [git.rows[0]]);
  assert.equal(find(git, "pull", stored), null);
  assert.equal(find(keys, "push", stored), null);
});

test("Changed excludes Git config and includes a stored fallback even with no visible change", () => {
  const row = { ...pref("oxbow.diff.wrap", "Wrap long lines"), control: { type: "switch" as const, get: () => true, set: () => {} } };
  const identity: Row = { id: "git:local:identity", label: "Identity", setting: {
    kind: "git", scope: "local", keys: ["user.name"], commands: () => [], reset: async () => {},
  } };
  assert.deepEqual(filterGroup("Git", { rows: [identity, row] }, [], () => true)?.rows, [row]);
});

test("former Settings paths still find moved rows", () => {
  for (const [section, title, query, id] of [
    ["Updates", "Version", "General Check Now", "update-check"],
    ["External Tools", "Open In", "General Windows", "oxbow.windows.showOpenInEditor"],
    ["Appearance", "History & Branch Graph", "Interface"],
    ["Appearance", "History & Branch Graph", "Branches & graph"],
    ["Diff", "Layout", "Diff display"],
    ["Diff", "Display", "Diff & Text"],
    ["Text Filters", "Custom Filters", "Diff & Text"],
    ["Fonts & Spacing", "Code Text", "Diff & Text"],
    ["Branches", "Creating a Branch", "Where a new branch starts"],
    ["Safety & Recovery", "Recovery", "Undo history"],
    ["Safety & Recovery", "Recovery", "Local History"],
  ]) {
    const row = { id: id ?? "test", label: "Setting" };
    assert.deepEqual(filterGroup(section, { title, rows: [row] }, searchTerms(query))?.rows, [row], query);
  }
});

test("Secrets Check keeps its switch independent from the Secret Patterns list in Changed", () => {
  const toggle = pref("oxbow.commit.checkSecrets", "Check for secrets before committing");
  const pattern = { id: "pattern", label: "Example" };
  const secrets: Group = {
    title: "Secrets Check", resetLabel: "Secret Patterns",
    setting: { kind: "prefGroup", keys: ["oxbow.secrets.patterns"] },
    rows: [toggle, pattern],
  };
  assert.deepEqual(find(secrets, "secret patterns", "oxbow.secrets.patterns")?.rows, [pattern]);
  assert.deepEqual(find(secrets, "", "oxbow.commit.checkSecrets")?.rows, [toggle]);
});
