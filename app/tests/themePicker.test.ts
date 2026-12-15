import assert from "node:assert/strict";
import { test } from "node:test";
import { adjacentTheme, filterThemes, pickerKey, pickerThemes, themeGroup, type PickerTheme } from "../src/lib/themePicker.ts";
import { Keymap } from "../src/lib/shortcuts.ts";
import { CODE_THEMES, defaultCodeTheme, sortedCodeThemes } from "../src/lib/themes.ts";

const extra: PickerTheme = {
  source: "vsix", name: "Ayu Light", publisher: "Ocean", packageName: "Daybreak",
  packageId: "pkg", variantId: "a", id: "user/pkg/a/light", revision: "v1", look: "light", highContrast: false,
};
const hc: PickerTheme = { ...extra, highContrast: true, name: "Bright", id: "user/pkg/b/light", variantId: "b" };

test("the gear and Details keep screen shortcuts out while native controls and Color Theme still work", () => {
  const map = new Keymap(true, () => ({ colorTheme: ["Mod+K Mod+T", "Mod+F6"] }));
  function press(key: string, details = false, search = false, metaKey = false) {
    const event = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), { key, metaKey }) as KeyboardEvent;
    const action = pickerKey(event, details, search);
    assert.ok(event.cancelBubble, key);
    if (action !== "window") return action;
    assert.ok(!event.defaultPrevented, key);
    return map.match(event);
  }
  for (const details of [false, true]) {
    for (const key of ["g", "b", "s", "d", "Enter", " "]) assert.equal(press(key, details), null);
    assert.equal(press("Tab", details), "Tab");
    assert.equal(press("Escape", details), "Escape");
    assert.deepEqual(press("k", details, false, true), { chord: "Mod+K" });
    assert.ok(map.menuChord("colorTheme", "CmdOrCtrl+T"));
    assert.deepEqual(press("F6", details, false, true), { id: "colorTheme" });
  }
  assert.equal(press("g", false, true), null);
  assert.equal(press("Enter", false, true), "Enter");
  assert.equal(press("ArrowDown", false, true), "ArrowDown");
});

test("the picker and closed field use the OS slot even with the opposite theme selected", () => {
  for (const mode of ["manual", "light", "dark"] as const) {
    const first = mode === "dark" ? "dark" : "light";
    const second = first === "dark" ? "light" : "dark";
    const rows = pickerThemes(sortedCodeThemes(), `oxbow.theme.${mode}`);
    const expected = [first, second].flatMap(look => [
      defaultCodeTheme(look), ...CODE_THEMES.filter(t => t.look === look && t.id !== defaultCodeTheme(look))
        .sort((a, b) => a.name.localeCompare(b.name, "en")).map(t => t.id),
    ]);
    assert.deepEqual(rows.map(t => t.id), expected);
    const boundary = expected.indexOf(defaultCodeTheme(second));
    assert.equal(adjacentTheme(rows, expected[boundary], -1)?.id, expected[boundary - 1]);
    assert.equal(adjacentTheme(rows, expected[boundary - 1], 1)?.id, expected[boundary]);
    assert.equal(adjacentTheme(rows, expected[0], -1), undefined);
    assert.equal(adjacentTheme(rows, expected.at(-1)!, 1), undefined);
    assert.equal(adjacentTheme(rows, "missing", 1), undefined);
  }
});

test("package search keeps identities, groups high contrast last and leaves no pick for empty results", () => {
  const rows = pickerThemes(sortedCodeThemes({ generation: 1, installed: [hc, extra] }), "oxbow.theme.dark");
  assert.deepEqual([...new Set(rows.map(themeGroup))], ["Dark themes", "Light themes", "High Contrast"]);
  assert.equal(rows.at(-1)?.id, hc.id);
  assert.deepEqual(filterThemes(rows, " AYU   light ").map(t => t.id), ["ayu/light", extra.id]);
  assert.deepEqual(filterThemes(rows, "DAYbreak ocean VSIX ayu"), [extra]);
  assert.deepEqual(filterThemes(rows, "Oxbow ayu light").map(t => t.id), ["ayu/light"]);
  assert.equal(adjacentTheme(filterThemes(rows, "daybreak"), extra.id, 1)?.id, hc.id);
  assert.equal(filterThemes(rows, "unknown").length, 0);
});
