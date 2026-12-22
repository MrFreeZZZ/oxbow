import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import * as ts from "./transpile.ts";
import { compile } from "svelte/compiler";
import * as runtime from "svelte/internal/server";
import { render } from "svelte/server";
import { shellSyntaxPath } from "../src/lib/browseCodeSyntax.ts";
import { commandsProblem, type UserCommand } from "../src/lib/userCommands.ts";
import { filterGroup, searchTerms } from "../src/lib/settingsSearch.ts";
import { changedKeys, commandIds, commandOf, type ShortcutId } from "../src/lib/shortcuts.ts";
import type { Request } from "../src/lib/confirm.svelte.ts";
import type { GroupResetKeys } from "../src/lib/prefs.svelte.ts";

function moduleOf(name: string) {
  const src = fs.readFileSync(new URL(`../src/lib/${name}.ts`, import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
  return ts.transpile(src, { target: ts.ScriptTarget.ES2022 });
}

test("the temporary script field stays out of the tab order until it can accept edits", () => {
  const sheet = fs.readFileSync(new URL("../src/lib/ConfirmSheet.svelte", import.meta.url), "utf8");
  const fallback = sheet.match(/\{#snippet scriptFallback\(loading: boolean\)\}([\s\S]*?)\{\/snippet\}/)?.[1];
  assert.ok(fallback);
  const source = `<script>
    let { loading } = $props();
    const text = { value: "cargo test" }, field = { label: "Script" };
  </script>${fallback}`;
  const module = compile(source, { generate: "server" }).js.code
    .replace(/^import .*;\n/gm, "").replace("export default function", "return function");
  const Component = Function("$", module)(runtime);
  const pending = render(Component, { props: { loading: true } }).body;
  assert.match(pending, /<textarea[^>]*\bdisabled(?:[=\s>])/);
  assert.match(pending, /cargo test/);
  const failed = render(Component, { props: { loading: false } }).body;
  assert.doesNotMatch(failed, /<textarea[^>]*\bdisabled(?:[=\s>])/);
});

test("Custom Commands validates, saves and reorders commands through Settings rows", async () => {
  const existing: UserCommand = { id: "build", name: "Build", script: "cargo build", repository: "" };
  let list = [existing];
  let opened: Request | undefined;
  let shellReads = 0;
  const receive = (next: Request) => { opened = next; };
  const save = async (key: string, value: UserCommand[]) => {
    assert.equal(key, "oxbow.commands");
    list = value;
  };
  const commandsSection: typeof import("../src/lib/settingsCommands.ts").commandsSection = Function(
    "confirm", "prefs", "api", "shellSyntaxPath", "menuIcons", "commandsProblem", moduleOf("settingsCommands") + "; return commandsSection;",
  )({ run: receive }, { get: () => list, set: save, save }, { userCommandShell: async () => { shellReads++; return "zsh"; } }, shellSyntaxPath, {}, commandsProblem);
  const rows = () => commandsSection.groups()[0].rows;
  const open = async (index: number) => {
    opened = undefined;
    const control = rows().at(index)?.control;
    assert.ok(control?.type === "button");
    await control.run({} as Parameters<typeof control.run>[0]);
    assert.ok(opened);
    return opened as Request;
  };
  const field = (request: Request, label: string) => request.fields!.find((item) => item.label === label)!.text!;

  const adding = await open(-1);
  assert.equal(adding.invalid, "Type a name");
  const named = field(adding, "Name").edit("  Test  ");
  assert.equal(named.invalid, "Type a script");
  assert.equal(field(named, "Script").codePath, shellSyntaxPath("zsh"));
  const scripted = field(named, "Script").edit("cargo test\n");
  const ready = field(scripted, "Repository").edit("  /repos/example  ");
  assert.equal(ready.invalid, null);
  await ready.local!.run();
  const [build, added] = list;
  assert.equal(build, existing);
  assert.deepEqual(added, { id: added.id, name: "Test", script: "cargo test\n", repository: "/repos/example" });
  assert.match(added.id, /^[\w-]+$/);

  const edit = await open(1);
  const row = rows()[1];
  const editAction = row.more!()[0];
  assert.ok(editAction.kind === "item" && row.control?.type === "button");
  assert.equal(editAction.label, "Edit…");
  assert.equal(editAction.run, row.control.run);
  assert.deepEqual(row.more!().map(item => item.kind === "item" ? item.label : item.kind),
    ["Edit…", "sep", "Move Up", "sep", "Remove Command"]);
  assert.equal(shellReads, 1);
  const menu = (index: number, label: string) => rows()[index].more?.().find((item) => item.kind === "item" && item.label === label);
  const move = menu(1, "Move Up");
  assert.ok(move?.kind === "item");
  await move.run();
  assert.deepEqual(list.map((item) => item.id), [added.id, existing.id]);
  const remove = menu(0, "Remove Command");
  assert.ok(remove?.kind === "item");
  await remove.run();
  await assert.rejects(edit.local!.run(), /command was removed/);
  assert.deepEqual(list, [existing]);
});

test("remote menus distinguish fetch and push addresses and reuse the Edit dialog", () => {
  const source = fs.readFileSync(new URL("../src/lib/settingsGit.ts", import.meta.url), "utf8");
  const code = source.slice(source.indexOf("function remoteRow("), source.indexOf("export const repoSection:"));
  const copied: string[] = [];
  const rowFor = Function("copy", "menuIcons", ts.transpile(code) + ";return remoteRow;")(
    (_: string, value: string) => copied.push(value), { up: "arrow-up", down: "arrow-down" });
  for (const pushUrl of ["", "fetch", "push"]) {
    const row = rowFor({ name: "origin", fetchUrl: "fetch", pushUrl });
    const items = row.more();
    assert.equal(items[0].run, row.control.run);
    assert.deepEqual(items.map((item: { label?: string }) => item.label ?? "sep"),
      ["Edit…", ...(pushUrl === "push" ? ["Copy Fetch URL", "Copy Push URL"] : ["Copy Address"]), "sep", "Remove origin…"]);
    for (const copy of items.slice(1, -2)) copy.run();
  }
  assert.deepEqual(copied, ["fetch", "fetch", "fetch", "push"]);
});

test("fixed shortcuts only copy their ID and editable commands offer copying before removal", () => {
  const copied: string[] = [];
  const keyRow = Function("$state", "commandOf", "copy", "menuIcons", "bindingsOf", "changedKeys", "defaultsOf", "keys",
    moduleOf("settingsKeys.svelte") + ";return keyRow;",
  )((value: unknown) => value, commandOf, (_: string, value: string) => copied.push(value), {},
    () => ["A"], () => true, () => ["B"], (value: string) => value);
  const labels = (items: { label?: string }[]) => items.map(item => item.label).filter(Boolean);
  const fixed = keyRow("repoTabNumber").more();
  assert.deepEqual(labels(fixed), ["Copy Command ID"]);
  fixed[0].run();
  assert.deepEqual(copied, ["repoTabNumber"]);
  assert.deepEqual(labels(keyRow("push").more()),
    ["Change A…", "Add Another Key…", "Copy Command ID", "Remove A", "Reset to Default (B)"]);
});

test("keyboard aliases find commands across categories and in saved overrides", () => {
  const model = { changedOnly: false, query: "" };
  const section: typeof import("../src/lib/settingsKeys.svelte.ts").keysSection = Function(
    "$state", "model", "commandIds", "commandOf", "changedKeys", "nameOf", "shortcutEdit",
    moduleOf("settingsKeys.svelte") + ";return keysSection;",
  )((value: unknown) => value, model, commandIds, commandOf,
    (id: ShortcutId) => changedKeys(id, { push: ["Mod+Shift+K"], pull: [] }),
    (id: ShortcutId) => commandOf(id).category + ": " + commandOf(id).title, { note: () => null });
  model.query = "git";
  const categories = section.groups();
  assert.deepEqual(categories.slice(0, 3).map(group => group.title), ["Shortcut Overrides", "Git", "Changes"]);
  assert.deepEqual(categories[1].rows.slice(0, 4).map(row => row.id), ["keys:commit", "keys:fetch", "keys:pull", "keys:push"]);
  for (const changedOnly of [false, true]) {
    model.changedOnly = changedOnly;
    for (const query of ["hotkeys push", "keybindings push", "keyboard push", "hotkeys pull"]) {
      model.query = query;
      const groups = section.groups().map((group) => filterGroup(section.label, group, searchTerms(query),
        changedOnly ? (key) => key === "oxbow.keyboard.shortcuts" : undefined)).filter(Boolean);
      assert.deepEqual(groups.map((group) => group?.title), [changedOnly ? "Shortcut Overrides" : "Git"]);
      const expected = query.endsWith("push") ? ["keys:push"] :
        changedOnly ? ["keys:pull"] : ["keys:pull", "keys:pullRebase", "keys:pullMerge"];
      assert.deepEqual(groups[0]?.rows.map((row) => row.id), expected);
    }
  }
});

test("Settings reset waits for confirmation and offers the same reset again on failure", async () => {
  let opened: Request | undefined;
  const order: unknown[] = [];
  let fails = true;
  const confirm = { request: null as Request | null, run: (next: Request) => { opened = next; } };
  const reset: typeof import("../src/lib/settingsReset.ts").confirmSettingReset = Function(
    "confirm", "prefs", moduleOf("settingsReset") + "; return confirmSettingReset;",
  )(confirm, { saveGroupReset: async (keys: GroupResetKeys) => { order.push(keys); if (fails) throw new Error("Disk full"); } });
  const keys = ["oxbow.theme", "oxbow.theme.variant"] as const;
  reset(keys, "Code theme", "Reset the code theme?", () => order.push("before"));
  assert.ok(opened?.always && opened.danger);
  assert.deepEqual(order, []);
  confirm.request = opened;
  reset(["oxbow.commands"], "Commands", "Remove all commands?");
  assert.equal(opened.title, "Reset Code theme?");
  await assert.rejects(opened.local!.run(), /Disk full/);
  const recovery = opened.recover?.({ kind: "other", output: "Disk full", incoming: [], remoteTip: null, hook: null });
  assert.deepEqual(recovery?.body, ["Disk full"]);
  const retry = await recovery?.alt?.request();
  assert.equal(retry, opened);
  fails = false;
  assert.equal(await retry!.local!.run(), "Code theme reset to defaults.");
  assert.deepEqual(order, ["before", keys, "before", keys]);
});

test("an open settings gear menu copies the current theme slot", () => {
  const component = fs.readFileSync(new URL("../src/lib/SettingsWindow.svelte", import.meta.url), "utf8");
  const source = component.slice(component.indexOf("  function menuEntries("), component.indexOf("  }", component.indexOf("return [...entries, ...more];")) + 3);
  const helpers = moduleOf("settingsRows");
  const copied: string[] = [];
  let active: "oxbow.theme.light" | "oxbow.theme.dark" = "oxbow.theme.light";
  const values = { "oxbow.theme.light": "ayu/light", "oxbow.theme.dark": "github/dark" };
  const makeEntries = Function("prefs", "copy", "menuIcons", "openJson", "defaultLabel",
    helpers + ts.transpile(source) + "; return menuEntries;",
  )({ get: (key: keyof typeof values) => values[key], hasStored: (key: string) => key in values },
    (_: string, value: string) => copied.push(value), {}, () => {}, () => "Light 2026");
  const group = (keys: string[]) => makeEntries({ setting: { kind: "prefGroup", keys } });
  const grouped = group(Object.keys(values));
  assert.deepEqual(grouped.map((item: { label?: string }) => item.label ?? "sep"),
    ["Default: Light 2026", "Copy Setting ID", "Copy Setting as JSON", "Edit in settings.json", "sep", "Reset Setting"]);
  assert.equal(grouped.at(-1).off, false);
  assert.equal(group(["oxbow.commands"]).at(-1).off, true);
  const entries = makeEntries({
    id: "theme",
    label: "Theme",
    setting: { kind: "pref", key: () => active, resetWithGroup: true },
  });
  active = "oxbow.theme.dark";
  entries.find(({ label }: { label: string }) => label === "Copy Setting ID").run();
  entries.find(({ label }: { label: string }) => label === "Copy Setting as JSON").run();
  assert.deepEqual(copied, ["oxbow.theme.dark", '"oxbow.theme.dark": "github/dark"']);
});

test("the gear uses the control label for a default without changing the saved value", () => {
  const defaults = { "oxbow.diff.wrap": true, "oxbow.diff.layout": "unified", "oxbow.background.intensity": 20 };
  const { defaultLabel, prefRow } = Function("$state", "defaults", "prefs", "Latest",
    moduleOf("settingsRows") + moduleOf("settingsModel.svelte") + ";return {defaultLabel, prefRow};",
  )((value: unknown) => value, defaults, { set: () => assert.fail("changed a setting to read its default") }, class {});
  assert.equal(defaultLabel(prefRow("oxbow.diff.wrap", "Wrap", "switch")), "On");
  assert.equal(defaultLabel(prefRow("oxbow.diff.layout", "Layout", "seg", {
    options: () => [{ label: "Unified", value: "unified" }, { label: "Side by Side", value: "split" }],
  })), "Unified");
  assert.equal(defaultLabel({ setting: { kind: "pref", key: "oxbow.background.intensity" }, control: { type: "range", suffix: "%" } }), "20%");
  assert.equal(defaultLabel({ setting: { kind: "git" } }), undefined);
});
