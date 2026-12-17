import { accelerator, assign, bindingsOf, changedKeys, commandIds, conflicts, defaultsOf, imageZoomKey, isImeEscape, Keymap, pressed, refusal, resetKeys, scopeOf, strokeOf, unassign, validCombo, type Custom, type ShortcutId } from "../src/lib/shortcuts.ts";
import { fit, rank, type PaletteItem } from "../src/lib/palette.ts";
import assert from "node:assert/strict";

type Press = Partial<Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "isComposing" | "keyCode">>;
const press = (p: Press) => ({ key: "", code: "", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...p }) as KeyboardEvent;
const id = (hit: ReturnType<Keymap["match"]>) => (hit && "id" in hit ? hit.id : null);

assert.equal(imageZoomKey(press({ key: "+" })), "in");
assert.equal(imageZoomKey(press({ key: "-" })), "out");
assert.equal(imageZoomKey(press({ key: "0" })), "fit");
assert.equal(imageZoomKey(press({ key: "1" })), "actual");
assert.equal(imageZoomKey(press({ key: "0", metaKey: true })), null);
assert.equal(imageZoomKey(press({ key: "=", ctrlKey: true })), null);
assert.equal(imageZoomKey(press({ key: "Escape", isComposing: true })), null);
assert.equal(imageZoomKey(press({ key: "Escape", keyCode: 229 })), null);

// Installing a new version cannot take F10 from an existing assignment.
assert.deepEqual(bindingsOf("mainMenu", { fetch: ["F10"] }, false), []);
assert.equal(id(new Keymap(false, () => ({ fetch: ["F10"] })).match(press({ key: "F10", code: "F10" }))), "fetch");
assert.deepEqual(bindingsOf("mainMenu", { mainMenu: ["Alt+M"] }, false), ["Alt+M"]);

assert.equal(isImeEscape(press({ key: "Escape", isComposing: true })), true);
assert.equal(isImeEscape(press({ key: "Escape", isComposing: false, keyCode: 229 })), true);
assert.equal(isImeEscape(press({ key: "Escape", isComposing: false, keyCode: 27 })), false);

for (const onMac of [true, false]) {
  assert.deepEqual(defaultsOf("nextRepoTab", onMac), ["Ctrl+Tab"]);
  assert.deepEqual(defaultsOf("previousRepoTab", onMac), ["Ctrl+Shift+Tab"]);
  const map = new Keymap(onMac);
  const tab = { key: "Tab", code: "Tab", ctrlKey: true };
  assert.equal(id(map.match(press(tab))), "nextRepoTab");
  assert.equal(id(map.match(press({ ...tab, shiftKey: true }))), "previousRepoTab");
  const own = new Keymap(onMac, () => ({ nextRepoTab: ["Mod+F6"], previousRepoTab: ["Mod+Shift+F6"] }));
  const next = { key: "F6", code: "F6", metaKey: onMac, ctrlKey: !onMac };
  assert.equal(id(own.match(press(next))), "nextRepoTab");
  assert.equal(id(own.match(press({ ...next, shiftKey: true }))), "previousRepoTab");
  assert.equal(own.match(press(tab)), null);
}

for (const onMac of [true, false]) {
  const space = press({ key: " ", code: "Space" });
  const shiftSpace = press({ key: " ", code: "Space", shiftKey: true });
  assert.ok(pressed("openFileDiff", space, {}, onMac));
  assert.ok(pressed("tickFile", shiftSpace, {}, onMac));
  assert.ok(!pressed("tickFile", space, {}, onMac));
  assert.ok(!pressed("openFileDiff", shiftSpace, {}, onMac));
  const existing: Custom = { tickFile: ["Space"], stageFile: ["Shift+Space"] };
  assert.deepEqual(bindingsOf("openFileDiff", existing, onMac), []);
  assert.ok(pressed("tickFile", space, existing, onMac));
  assert.ok(pressed("stageFile", shiftSpace, existing, onMac));
  assert.deepEqual(bindingsOf("tickFile", { stageFile: ["Shift+Space"] }, onMac), []);
  const remapped = assign("openFileDiff", "F8", {}, onMac, "Space");
  assert.ok(pressed("openFileDiff", press({ key: "F8", code: "F8" }), remapped, onMac));
  assert.ok(!pressed("openFileDiff", space, remapped, onMac));
  assert.ok(pressed("tickFile", shiftSpace, remapped, onMac));
  assert.deepEqual(bindingsOf("openFileDiff", { openFileDiff: [] }, onMac), []);
}

for (const onMac of [true, false]) {
  const enter = { key: "Enter", code: "Enter", metaKey: onMac, ctrlKey: !onMac };
  const open = press({ ...enter, shiftKey: true });
  const submit = press(enter);
  assert.equal(id(new Keymap(onMac).match(open)), "commit");
  assert.equal(pressed("commitNow", open, {}, onMac), false);
  assert.equal(pressed("commitNow", submit, {}, onMac), true);

  const reassigned = new Keymap(onMac, () => ({ commit: ["Mod+F6"] }));
  assert.equal(reassigned.match(open), null);
  assert.equal(id(reassigned.match(press({ ...enter, key: "F6", code: "F6" }))), "commit");

  const existing: Custom = { commitNow: ["Mod+Shift+Enter"] };
  assert.deepEqual(bindingsOf("commit", existing, onMac), []);
  assert.equal(changedKeys("commit", existing), false);
  assert.equal(changedKeys("commit", { ...existing, commit: [] }), true);
  assert.equal(changedKeys("commit", { commit: defaultsOf("commit", onMac) }), true);
  assert.equal(changedKeys("pull", { pull: [] }), true);
  assert.equal(changedKeys("pull", resetKeys("pull", { pull: [] })), false);
  assert.equal(new Keymap(onMac, () => existing).match(open), null);
  assert.equal(pressed("commitNow", open, existing, onMac), true);
}

// The Mac's keys are VS Code's: ⇧⌘P, ⌘B, ⌥⌘B, ⇧⌘U, ⌃⇧G, ⌘G.
{
  const map = new Keymap(true);
  assert.equal(id(map.match(press({ key: "P", code: "KeyP", metaKey: true, shiftKey: true }))), "palette");
  assert.equal(id(map.match(press({ key: "F1", code: "F1" }))), "palette");
  assert.equal(id(map.match(press({ key: "p", code: "KeyP", metaKey: true }))), "quickOpen");
  assert.equal(id(map.match(press({ key: "t", code: "KeyT", metaKey: true }))), "goToBranch");
  assert.equal(id(map.match(press({ key: "b", code: "KeyB", metaKey: true }))), "sidebar");
  // ⌥ turns B into ∫ on the Mac: the key's place still says B.
  assert.equal(id(map.match(press({ key: "∫", code: "KeyB", metaKey: true, altKey: true }))), "details");
  assert.equal(id(map.match(press({ key: "U", code: "KeyU", metaKey: true, shiftKey: true }))), "console");
  assert.equal(id(map.match(press({ key: "`", code: "Backquote", ctrlKey: true }))), "console");
  assert.equal(id(map.match(press({ key: "G", code: "KeyG", ctrlKey: true, shiftKey: true }))), "changes");
  assert.equal(id(map.match(press({ key: "g", code: "KeyG", metaKey: true }))), "findNext");
  assert.equal(id(map.match(press({ key: "G", code: "KeyG", metaKey: true, shiftKey: true }))), "findPrevious");
  assert.equal(id(map.match(press({ key: "Z", code: "KeyZ", metaKey: true, shiftKey: true }))), "redo");
  assert.equal(id(map.match(press({ key: "r", code: "KeyR", ctrlKey: true }))), "openRecent");
  assert.equal(id(map.match(press({ key: "r", code: "KeyR", metaKey: true }))), "reload");
  assert.equal(id(map.match(press({ key: "+", code: "Equal", metaKey: true, shiftKey: true }))), "zoomIn");
  assert.equal(id(map.match(press({ key: "Tab", code: "Tab", ctrlKey: true }))), "nextRepoTab");
  assert.equal(id(map.match(press({ key: "1", code: "Digit1", metaKey: true }))), "repoTabNumber");
  assert.equal(id(map.match(press({ key: "9", code: "Digit9", metaKey: true }))), "repoTabNumber");
  assert.equal(id(map.match(press({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true }))), "previousRepoTab");
  assert.equal(id(map.match(press({ key: "ArrowLeft", code: "ArrowLeft", metaKey: true, altKey: true }))), "previousTab");
  // The old keys still work.
  assert.equal(id(map.match(press({ key: "s", code: "KeyS", metaKey: true, ctrlKey: true }))), "sidebar");
  // A plain letter is no shortcut, and neither is a modifier on its own.
  assert.equal(map.match(press({ key: "b", code: "KeyB" })), null);
  assert.equal(map.match(press({ key: "Meta", code: "MetaLeft", metaKey: true })), null);
}

// A Russian layout types no Latin letters: ⌘P and ⌘, are still found by the key's place.
{
  const map = new Keymap(true);
  assert.equal(id(map.match(press({ key: "з", code: "KeyP", metaKey: true }))), "quickOpen");
  assert.equal(id(map.match(press({ key: "б", code: "Comma", metaKey: true }))), "settings");
  assert.equal(id(map.match(press({ key: "ё", code: "Backquote", ctrlKey: true }))), "console");
}

// Chords: ⌘K then ⌘M, or F; anything else after ⌘K is missed; the second key must come soon.
{
  const map = new Keymap(true);
  assert.deepEqual(map.match(press({ key: "k", code: "KeyK", metaKey: true }), 0), { chord: "Mod+K" });
  // Holding ⌘ down again between the two keys changes nothing.
  assert.equal(map.match(press({ key: "Meta", code: "MetaLeft", metaKey: true }), 100), null);
  assert.equal(id(map.match(press({ key: "m", code: "KeyM", metaKey: true }), 200)), "expand");
  map.match(press({ key: "k", code: "KeyK", metaKey: true }), 1000);
  assert.equal(id(map.match(press({ key: "f", code: "KeyF" }), 1500)), "closeRepo");
  map.match(press({ key: "k", code: "KeyK", metaKey: true }), 2000);
  assert.deepEqual(map.match(press({ key: "x", code: "KeyX" }), 2500), { missed: "Mod+K X" });
  map.match(press({ key: "k", code: "KeyK", metaKey: true }), 3000);
  assert.equal(id(map.match(press({ key: "b", code: "KeyB", metaKey: true }), 9000)), "sidebar");
}

// Elsewhere Ctrl is Mod, and the Windows key is part of no combo.
{
  const map = new Keymap(false);
  assert.equal(id(map.match(press({ key: "P", code: "KeyP", ctrlKey: true, shiftKey: true }))), "palette");
  assert.equal(id(map.match(press({ key: "b", code: "KeyB", ctrlKey: true, altKey: true }))), "details");
  assert.equal(id(map.match(press({ key: "r", code: "KeyR", ctrlKey: true }))), "openRecent");
  assert.equal(id(map.match(press({ key: "F5", code: "F5" }))), "reload");
  assert.equal(id(map.match(press({ key: "y", code: "KeyY", ctrlKey: true }))), "redo");
  assert.equal(id(map.match(press({ key: "F3", code: "F3", shiftKey: true }))), "findPrevious");
  assert.equal(map.match(press({ key: "b", code: "KeyB", metaKey: true })), null);
  assert.equal(strokeOf(press({ key: "Unidentified", code: "Tab", ctrlKey: true, shiftKey: true }), false), "Shift+Mod+Tab");
}

for (const onMac of [true, false]) {
  const mod = { metaKey: onMac, ctrlKey: !onMac };
  const k = press({ key: "k", code: "KeyK", ...mod });
  const t = press({ key: "t", code: "KeyT", ...mod });
  let mine: Custom = {};
  const map = new Keymap(onMac, () => mine);
  assert.equal(id(map.match(t)), "goToBranch");
  map.match(k);
  assert.equal(id(map.match(t)), "colorTheme");
  map.match(k, 0);
  assert.equal(map.menuChord("colorTheme", "CmdOrCtrl+T", 100), true);
  assert.equal(map.menuChord("colorTheme", "CmdOrCtrl+T", 200), false);
  map.match(k, 0);
  assert.equal(map.menuChord("colorTheme", "CmdOrCtrl+T", 3100), false);
  assert.deepEqual(conflicts("push", "Mod+K Mod+T", mine, onMac), [{ id: "colorTheme", combo: "Mod+K Mod+T" }]);
  mine = { push: ["Mod+K Mod+T"] };
  assert.deepEqual(bindingsOf("colorTheme", mine, onMac), []);
  map.match(k);
  assert.equal(map.menuChord("colorTheme", "CmdOrCtrl+T"), false);
  assert.equal(id(map.match(t)), "push");
  mine = assign("colorTheme", "Mod+F6", {}, onMac, "Mod+K Mod+T");
  assert.equal(id(map.match(press({ key: "F6", code: "F6", ...mod }))), "colorTheme");
  map.match(k);
  assert.deepEqual(map.match(t), { missed: "Mod+K Mod+T" });
}

// No two commands that can meet share a combo: the window's with any, a screen's with its own.
for (const onMac of [true, false]) {
  assert.equal(commandIds(onMac).includes("mainMenu"), !onMac);
  assert.equal(id(new Keymap(onMac).match(press({ key: "F10", code: "F10" }))), onMac ? null : "mainMenu");
  for (const a of commandIds(onMac)) {
    for (const c of defaultsOf(a, onMac)) {
      assert.ok(validCombo(c), `${a}: ${c}`);
      const others = conflicts(a, c, {}, onMac);
      assert.deepEqual(others, [], `${onMac ? "mac" : "other"}: ${c} is both ${a} and ${others.map((o) => o.id).join(", ")}`);
    }
  }
}

// Your own keys go over the defaults, at once: a new one works, the old one no longer does.
{
  let mine: Custom = {};
  const map = new Keymap(true, () => mine);
  assert.equal(id(map.match(press({ key: "b", code: "KeyB", metaKey: true }))), "sidebar");
  mine = { sidebar: ["Ctrl+Mod+B"], push: ["Mod+Shift+K"] };
  assert.equal(map.match(press({ key: "b", code: "KeyB", metaKey: true })), null);
  assert.equal(id(map.match(press({ key: "b", code: "KeyB", metaKey: true, ctrlKey: true }))), "sidebar");
  // A command with no key of its own, and on a Russian layout too.
  assert.equal(id(map.match(press({ key: "Л", code: "KeyK", metaKey: true, shiftKey: true }))), "push");
  // An empty list takes the keys away.
  mine = { palette: [] };
  assert.equal(map.match(press({ key: "F1", code: "F1" })), null);
  // A chord of your own.
  mine = { fetch: ["Mod+K Mod+P"] };
  assert.deepEqual(map.match(press({ key: "k", code: "KeyK", metaKey: true }), 0), { chord: "Mod+K" });
  assert.equal(id(map.match(press({ key: "p", code: "KeyP", metaKey: true }), 100)), "fetch");
  // A screen's keys are no window shortcut.
  assert.equal(map.match(press({ key: "g", code: "KeyG" })), null);
  assert.equal(map.match(press({ key: "Enter", code: "Enter", metaKey: true })), null);
}

// A screen's command checks its own key: ⌘↩ commits, G marks good, yours if you changed them.
{
  const enter = press({ key: "Enter", code: "Enter", metaKey: true });
  assert.ok(pressed("commitNow", enter, {}, true));
  assert.ok(!pressed("commitNow", press({ key: "Enter", code: "Enter" }), {}, true));
  assert.ok(pressed("commitNow", press({ key: "Enter", code: "Enter", ctrlKey: true }), {}, false));
  assert.ok(!pressed("commitNow", enter, { commitNow: ["Ctrl+Enter"] }, true));
  assert.ok(pressed("bisectGood", press({ key: "п", code: "KeyG" }), {}, true));
  assert.ok(!pressed("bisectGood", press({ key: "g", code: "KeyG", metaKey: true }), {}, true));
  assert.ok(pressed("stackUp", press({ key: "ArrowUp", code: "ArrowUp", altKey: true }), {}, true));
}

// Giving a key takes it from the command that had it; one equal to the defaults is not kept.
{
  let mine = assign("push", "Mod+B", {}, true);
  assert.deepEqual(mine, { push: ["Mod+B"], sidebar: ["Ctrl+Mod+S"] });
  assert.deepEqual(conflicts("fetch", "Mod+B", mine, true), [{ id: "push", combo: "Mod+B" }]);
  mine = assign("sidebar", "Mod+B", mine, true, undefined);
  // Push had no key before, so nothing is kept for it.
  assert.deepEqual(mine, { sidebar: ["Ctrl+Mod+S", "Mod+B"] });
  // In place of a key, and back to the defaults' order: nothing kept for it.
  mine = assign("sidebar", "Mod+B", { sidebar: ["Ctrl+Mod+S"] }, true, "Ctrl+Mod+S");
  assert.deepEqual(mine, { sidebar: ["Mod+B"] });
  assert.deepEqual(unassign("sidebar", "Mod+B", mine, true), { sidebar: [] });
  assert.deepEqual(resetKeys("sidebar", mine), {});
  assert.deepEqual(bindingsOf("sidebar", {}, true), ["Mod+B", "Ctrl+Mod+S"]);
  // ⌘K alone would cut off the chords that start with it.
  assert.deepEqual(conflicts("fetch", "Mod+K", {}, true).map((c) => c.id).sort(), ["closeRepo", "colorTheme", "expand"]);
  // Two screens never meet: Edit Stack's S and bisect's S are both fine.
  assert.deepEqual(conflicts("stackSquash", "S", {}, true), []);
  assert.deepEqual(conflicts("bisectGood", "S", {}, true).map((c) => c.id), ["bisectSkip"]);
  assert.equal(scopeOf("fetch"), "window");
}

// Keys a command can't have.
{
  assert.match(refusal("push", "K", true)!, /Add ⌘, ⌃ or ⌥/);
  assert.match(refusal("push", "Shift+K", false)!, /Add Ctrl or Alt/);
  assert.equal(refusal("push", "F6", true), null);
  assert.equal(refusal("push", "Mod+K F", true), null);
  assert.match(refusal("push", "Mod+Q", true)!, /quits Oxbow/);
  assert.match(refusal("push", "Mod+1", true)!, /repository tab/);
  assert.match(refusal("push", "Mod+9", false)!, /repository tab/);
  assert.equal(refusal("push", "Ctrl+1", true), null);
  assert.deepEqual(defaultsOf("repoTabNumber", true), ["Mod+1", "Mod+2", "Mod+3", "Mod+4", "Mod+5", "Mod+6", "Mod+7", "Mod+8", "Mod+9"]);
  assert.deepEqual(bindingsOf("repoTabNumber", { repoTabNumber: [] }, true), defaultsOf("repoTabNumber", true));
  assert.equal(changedKeys("repoTabNumber", { repoTabNumber: ["Mod+F6"] }), false);
  assert.deepEqual(assign("repoTabNumber", "Mod+F6", { sidebar: ["Mod+B"] }, true), { sidebar: ["Mod+B"] });
  assert.deepEqual(assign("push", "Mod+3", {}, false), {});
  assert.deepEqual(unassign("repoTabNumber", "Mod+1", {}, true), {});
  assert.deepEqual(resetKeys("repoTabNumber", { repoTabNumber: [] }), { repoTabNumber: [] });
  assert.match(refusal("push", "Ctrl+C", false)!, /copies/);
  assert.equal(refusal("bisectGood", "N", true), null);
  assert.match(refusal("commitNow", "Enter", true)!, /types in text fields/);
  assert.match(refusal("stackPick", "Mod+K P", true)!, /one press/);
  assert.ok(!validCombo("Mod+Hyper+K"));
  assert.ok(!validCombo("Mod+K Mod+M Mod+X"));
  assert.ok(!validCombo(""));
  assert.ok(validCombo("Alt+Shift+F5"));
}

// The app menu's Settings… shows the same key; a chord it can't show.
{
  assert.equal(accelerator("Mod+,"), "CmdOrCtrl+,");
  assert.equal(accelerator("Ctrl+Alt+S"), "Ctrl+Alt+S");
  assert.equal(accelerator("Mod+K Mod+S"), null);
  assert.equal(accelerator(null), null);
}

// The palette finds commands by words, word starts and initials.
{
  assert.deepEqual(fit("Git: Push", "push")?.hits, [5, 6, 7, 8]);
  assert.ok(fit("View: Toggle Sidebar", "tog side"));
  assert.deepEqual(fit("View: Show Current Branch Only", "scb")?.hits, [6, 11, 19]);
  assert.equal(fit("Git: Fetch", "pull"), null);
  // At a word's start beats inside a word.
  assert.ok(fit("Git: Stash", "st")!.score > fit("View: Show History", "st")!.score);

  const item = (id: string, category: string, title: string): PaletteItem => ({ id, category, title, run: () => {} });
  const items = [item("push", "Git", "Push"), item("pull", "Git", "Pull"), item("fetch", "Git", "Fetch"), item("settings", "Preferences", "Open Settings")];
  // Nothing typed: the ones used lately, newest first, then the rest by name.
  assert.deepEqual(
    rank(items, "", ["settings", "push"]).map((r) => [r.item.id, r.recent]),
    [["settings", true], ["push", true], ["fetch", false], ["pull", false]],
  );
  assert.deepEqual(rank(items, "pu", ["pull"]).map((r) => r.item.id), ["pull", "push"]);
}
