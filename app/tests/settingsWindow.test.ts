import assert from "node:assert/strict";
import fs from "node:fs";
import test, { type TestContext } from "node:test";
import * as ts from "./transpile.ts";
import { compileModule } from "svelte/compiler";
import * as runtime from "svelte/internal/client";
import { REPOSITORY_IDENTITY_GROUP, REPOSITORY_TAB_TAGS_GROUP, settingsRoute } from "../src/lib/settingsNavigation.ts";
import { filterGroup, searchTerms } from "../src/lib/settingsSearch.ts";

const read = (file: string) => fs.readFileSync(new URL("../src/lib/" + file, import.meta.url), "utf8");
const windowSource = read("SettingsWindow.svelte");
const git = read("settingsGit.ts");
function between(source: string, start: string, end: string) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, start);
  return source.slice(from, to);
}
const part = (start: string, end: string) => between(windowSource, start, end);

// Run the window's derived groups and effects with the same Identity switch and Jump actions as the UI.
const jump = part("{:else if !searching && (shown.length", "{:else}");
const expression = (start: string, end: string) => between(jump, start, end).slice(start.length);
const script = `
function mount(location, localStorage, groups, document) {
  const model = $state({ loading: true, query: "", changedOnly: false, repo: null,
    git: { global: { "user.name": "Alex", "user.email": "alex@example.com" } } });
  ${between(read("settingsModel.svelte.ts"), "function config(", "export const truthy")}
  ${between(git, "const ownIdentity =", "async function chooseGit")}
  function writeGit(scope, changes) {
    for (const [key, value] of changes) {
      if (value === null) delete model.repo[scope][key];
      else model.repo[scope][key] = value;
    }
  }
  const gitEdit = (scope, key, label) => ({ id: key, label });
  const gitSetting = () => undefined;
  const repoSection = ${between(git, "export const repoSection: Section = ", '      {\n        title: "Remotes"')
    .replace("export const repoSection: Section = ", "")}]; } };
  const sections = ["general", "keys", "repoFiles"].map(id => ({ id, label: id, groups: () => groups }));
  sections.push(repoSection);
  ${part("const shownSections =", "let sidebar:")}
  const sidebar = { querySelector: () => null };
  ${part("const initial = settingsRoute", "function rememberPosition")}
  ${part("const stored =", "const hits =")}
  const confirm = { request: null };
  scroll = {};
  jump = { focus() { document.focusButton(); } };
  ${part("$effect(() => {\n    if (!scroll || confirm.request)", "function tagSummary")}
  return {
    model,
    get current() { return current.id; },
    get rows() { return shown[0]?.rows; },
    get hasJump() { return ${expression("{:else if ", "}")}; },
    get open() { return jumpOpen; },
    click: ${expression("onclick={", "}>")},
    close: ${expression("onClose={", "}\n")},
    get entries() { return ${expression("entries={", "}\n")}; }
  };
}`;
const js = compileModule(ts.transpile(script, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext }),
  { filename: "settings-window.svelte.js", generate: "client" }).js.code
  .replace(/^import \* as \$ from ['"]svelte\/internal\/client['"];?$/m, "");
const mount = Function("$", "settingsRoute", "searchTerms", "filterGroup", "REPOSITORY_IDENTITY_GROUP",
  "REPOSITORY_TAB_TAGS_GROUP", js + ";return mount;")(
    runtime, settingsRoute, searchTerms, filterGroup, REPOSITORY_IDENTITY_GROUP, REPOSITORY_TAB_TAGS_GROUP);

const key = "oxbow.settings.lastSection";
function start(t: TestContext, last: string, hash = "#settings", groups: object[] = []) {
  const saved = new Map([[key, last]]);
  const events: unknown[] = [];
  let view: ReturnType<typeof mount>;
  const stop = runtime.effect_root(() => {
    view = mount({ hash }, {
      getItem: (name: string) => saved.get(name),
      setItem: (name: string, value: string) => saved.set(name, value),
    }, groups, {
      focusButton: () => events.push("button"),
      getElementById: (id: string) => ({
        scrollIntoView: (options: object) => events.push(["scroll", id, options]),
        focus: (options: object) => events.push(["focus", id, options]),
      }),
    });
  });
  t.after(() => stop());
  runtime.flush();
  assert.equal(saved.get(key), last, "do not replace the previous section while repository data is loading");
  function loaded(local?: Record<string, string>) {
    view.model.repo = local && { name: "work", local };
    view.model.loading = false;
    runtime.flush();
  }
  return { view, loaded, saved, events };
}

test("Settings restores visible pages, falls back without a repository and respects explicit routes", t => {
  for (const last of ["repo", "repoFiles"]) {
    const missing = start(t, last);
    missing.loaded();
    assert.equal(missing.view.current, "general");
    assert.equal(missing.saved.get(key), "general");
    const opened = start(t, last);
    opened.loaded({});
    assert.equal(opened.view.current, last);
    assert.equal(opened.saved.get(key), last);
  }
  for (const [last, hash, expected] of [["keys", "#settings", "keys"], ["removed", "#settings", "general"],
    ["keys", "#settings/general", "general"]]) {
    const f = start(t, last, hash);
    f.loaded();
    assert.equal(f.view.current, expected);
    assert.equal(f.saved.get(key), expected);
  }
});

test("Jump to a group omits untitled and search rows, restores focus and reveals the chosen heading", t => {
  const groups = [{ title: "First" }, {}, { title: "Key search", detail: "shortcutSearch" }, { title: "Last", id: "last" }]
    .map(g => ({ ...g, rows: [{ id: "sample", label: "Setting" }] }));
  const { view, loaded, events } = start(t, "general", "#settings", groups);
  loaded();
  assert.equal(view.hasJump, true);
  view.click();
  assert.equal(view.open, true);
  assert.deepEqual(view.entries.map((entry: { label: string }) => entry.label), ["First", "Last"]);
  view.close();
  assert.equal(view.open, false);
  assert.deepEqual(events, ["button"]);
  view.click();
  view.entries[1].run();
  runtime.flush();
  assert.deepEqual(events.slice(1), [["scroll", "last", { block: "start" }], ["focus", "last", { preventScroll: true }]]);
  view.entries[0].run();
  runtime.flush();
  assert.deepEqual(events.at(-1), ["focus", "general-0", { preventScroll: true }]);
  view.model.query = "Setting";
  assert.equal(view.hasJump, false);
  assert.ok(view.entries.length >= 4, "search still has enough groups for a menu");
  assert.equal(start(t, "general", "#settings", groups.slice(0, 3)).view.hasJump, false);
  assert.equal(start(t, "keys", "#settings", groups.slice(0, 2)).view.hasJump, true);
});

test("Identity collapses to its switch until either local value is set, and search reveals the fields", t => {
  const { view, loaded } = start(t, "repo");
  loaded({});
  const labels = () => view.rows.map((row: { label: string }) => row.label);
  const toggle = view.rows[0].control;
  const title = "Use a different identity in this repository";
  assert.deepEqual(labels(), [title]);
  toggle.set(true);
  assert.deepEqual(labels(), [title, "Name", "Email"]);
  assert.equal(view.model.repo.local["user.email"], "alex@example.com");
  toggle.set(false);
  assert.deepEqual(labels(), [title]);
  view.model.query = "Identity";
  assert.deepEqual(labels(), [title, "Name", "Email"]);
  view.model.query = "";
  for (const name of ["user.name", "user.email"]) {
    view.model.repo.local[name] = "";
    assert.deepEqual(labels(), [title, "Name", "Email"]);
    delete view.model.repo.local[name];
    assert.deepEqual(labels(), [title]);
  }
});
