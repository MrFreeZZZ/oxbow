// Two installed packages deliberately share a display name. Rust reads the prepared files
// from this run's profile. No extension directory, file chooser or registry is involved.
import assert from "node:assert/strict";
import { git, read, repo, write } from "./fixtures.mjs";

const slot = "oxbow.theme.manual";
const name = "Twin Midnight";

function theme(publisher, version, strip, background, added, removed, number, fontStyle) {
  const packageId = publisher === "Atlas" ? "a76a5425-7dbd-443e-8dea-2202b57047b5" : "b5ab3161-8c76-4352-b73d-74f717fea6bd";
  const entry = {
    id: `user/${packageId}/dark/dark`, packageId, variantId: "dark", look: "dark", highContrast: false,
    name, publisher, source: "vsix", version: version + ".0.0", revision: "rev" + version,
  };
  const payload = {
    colors: {
      "editorGroupHeader.tabsBackground": strip,
      "editor.background": background,
      "diffEditor.insertedLineBackground": added,
      "diffEditor.removedLineBackground": removed,
    },
    syntax: { brackets: [], settings: [{ scope: "constant.numeric", settings: { foreground: number, fontStyle } }] },
  };
  const rgb = hex => "rgb(" + hex.slice(1).match(/../g).map(pair => parseInt(pair, 16)).join(", ") + ")";
  const expected = {
    strip: rgb(strip), background: rgb(background), added: rgb(added), removed: rgb(removed),
    number: rgb(number), italic: fontStyle.includes("italic"), bold: fontStyle.includes("bold"),
  };
  return { entry, payload, expected };
}

const atlas = theme("Atlas", 1, "#123456", "#102030", "#224433", "#552211", "#efbc23", "italic");
const boreal = theme("Boreal", 2, "#321456", "#251035", "#143322", "#652532", "#45fceb", "bold");
const updated = theme("Boreal", 3, "#152642", "#131b27", "#162745", "#323056", "#f285a7", "bold italic");

function catalog(config, generation, second) {
  for (const { entry, payload } of [atlas, second]) {
    write(config, `themes/packages/${entry.packageId}/${entry.revision}/dark.json`, JSON.stringify(payload));
  }
  write(config, "themes/index.json", JSON.stringify({ version: 1, generation, installed: [atlas.entry, second.entry] }));
}

async function openDiff(page) {
  await page.until(() => page.button("Changes")?.disabled === false, "working copy");
  await page.click("Changes");
  (await page.until(() => page.all("button.name", "amount.ts")[0], "amount.ts")).click();
  await page.until(() => page.button("Stage Hunk"), "working copy diff");
}

async function openPicker(app, second = boreal) {
  const mod = process.platform === "darwin" ? "Meta" : "Ctrl";
  await app.keys(mod + "+k", mod + "+t");
  const rows = await app.js(async (page, name) => {
    const input = await page.until(() => page.all('input[aria-label="Search themes"]')[0], "theme picker");
    if (document.activeElement !== input) throw new Error("theme search did not get focus");
    input.value = name;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await page.paint();
    return page.all("#theme-options [role=option]").map(row => [row.id, page.words(row.querySelector(".hint"))]);
  }, name);
  assert.deepEqual(rows, [atlas, second].map(({ entry }) => [
    "pick-" + entry.id, `${entry.publisher} · VSIX · ${entry.version}`,
  ]));
}

async function measure(page, { step, expected, preview }) {
  // Syntax arrives after the window palette. Read both on the same frame.
  const snapshot = () => {
    const strip = page.all(".repo-tab-view.active .strip")[0];
    const added = page.all(".code .diff-row.added")[0];
    const removed = page.all(".code .diff-row.removed")[0];
    const token = added && [...added.querySelectorAll(".syntax-token")].find(el => el.textContent === "42");
    if (!strip || !removed || !token) return null;
    const style = getComputedStyle(token);
    const bg = el => getComputedStyle(el).backgroundColor;
    return {
      strip: bg(strip), background: bg(added.closest(".code")), added: bg(added), removed: bg(removed),
      number: style.color, italic: style.fontStyle === "italic", bold: Number(style.fontWeight) >= 700,
    };
  };
  const picker = '[role=dialog][aria-label="Color Theme"]';
  await page.until(() => !!page.all(picker).length === preview, step + " picker state");
  try {
    await page.until(() => snapshot()?.number === expected.number, step + " syntax");
  } catch (error) {
    throw new Error(`${error}. Expected ${JSON.stringify(expected)}, got ${JSON.stringify(snapshot())}`);
  }
  await page.paint();
  const { session } = await window.__TAURI_INTERNALS__.invoke("theme_preview_state");
  return {
    colors: snapshot(),
    selection: session && {
      slot: session.slot, prepared: session.prepared, pending: session.pending,
      row: document.querySelector('#theme-options [aria-selected="true"]')?.id,
    },
  };
}

export default {
  name: "themes",
  async run(ctx) {
    const dir = repo(`${ctx.dir}/themes`, 1);
    write(dir, "amount.ts", "const amount = 31;\n");
    git(dir, "add", "amount.ts");
    git(dir, "commit", "-qm", "Initial amount");
    write(dir, "amount.ts", "const amount = 42;\n");
    catalog(ctx.config, 1, boreal);
    const initial = {
      "oxbow.theme.detectSystem": false, [slot]: atlas.entry.id,
      "oxbow.theme.light": "ayu/dark", "oxbow.theme.dark": "github/light", "oxbow.text.fontSize": 16,
    };
    let saved = JSON.stringify(initial);
    write(ctx.config, "settings.json", saved);
    let app = await ctx.start();
    await app.js(async page => page.until(() => page.all(".welcome button.action").length, "Home"));
    for (const answer of ["Cancel", "Uninstall"]) {
      await openPicker(app);
      await app.js(async (page, { id, answer }) => {
        document.getElementById("pick-" + id).closest(".lineup").querySelector(".gear").click();
        await page.click("Uninstall…");
        await page.answer(answer);
        await page.until(() => !document.querySelector(".picker, [role=alertdialog]"), "Home after confirmation");
      }, { id: boreal.entry.id, answer });
      const { installed } = JSON.parse(read(ctx.config, "themes/index.json"));
      assert.deepEqual(installed.map(t => t.id), answer === "Cancel" ? [atlas.entry.id, boreal.entry.id] : [atlas.entry.id]);
      assert.equal(read(ctx.config, "settings.json"), saved);
    }

    catalog(ctx.config, 3, boreal);
    app = await ctx.start(dir);
    const check = async (step, { entry, expected }, preview = false) => {
      const result = await app.js(measure, { step, expected, preview });
      const { id, revision, version } = entry;
      assert.deepEqual(result.colors, expected, step);
      assert.deepEqual(result.selection, preview ? { slot, prepared: { id, revision }, pending: false, row: "pick-" + id } : null, step);
      const installed = JSON.parse(read(ctx.config, "themes/index.json")).installed.find(t => t.id === id);
      assert.equal(installed.version, version, step);
      assert.equal(installed.revision, revision, step);
      assert.equal(read(ctx.config, "settings.json"), saved, step);
    };

    await app.js(openDiff);
    await check("startup", atlas);
    await openPicker(app);
    await app.keys("ArrowDown");
    await check("preview second publisher", boreal, true);
    await app.keys("Escape");
    await check("cancel", atlas);
    await openPicker(app);
    await app.keys("ArrowDown", "Enter");
    await app.js(async page => page.until(() => !page.all("#theme-options").length, "theme applied"));
    saved = read(ctx.config, "settings.json");
    assert.deepEqual(JSON.parse(saved), { ...initial, [slot]: boreal.entry.id }, "Enter changes only the manual theme");
    await check("accept", boreal);

    // Advance the package revision under the same ID while the diff stays open.
    catalog(ctx.config, 4, updated);
    await app.js(async () => window.__TAURI_INTERNALS__.invoke("theme_catalog"));
    await check("new revision", updated);
    await openPicker(app, updated);
    await check("preview first publisher after update", atlas, true);
    await app.keys("Escape");
    await check("cancel restores new revision", updated);
    app = await ctx.start(dir);
    await app.js(openDiff);
    await check("restart", updated);
  },
};
