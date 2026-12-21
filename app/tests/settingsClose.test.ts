import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("../src/lib/SettingsWindow.svelte", import.meta.url), "utf8");
const handler = source.slice(source.indexOf("  let closingIntensity"), source.indexOf("  const flushIntensity"));
assert.ok(handler.includes("onCloseRequested"));

test("a second slider flush cannot erase the first failure when closing Settings", async () => {
  const writes = [false, true];
  let prevented = false;
  let destroyed = false;
  let handleClose!: (event: { preventDefault(): void }) => Promise<void>;
  const testWindow = {
    destroy: async () => { destroyed = true; },
    onCloseRequested: (listener: typeof handleClose) => { handleClose = listener; },
  };
  Function("getCurrentWindow", "backgroundIntensity", "saveIntensity", "sidebarTransparency", "saveSidebarTransparency", handler)(
    () => testWindow,
    { get saving() { return writes.length > 0; } },
    async () => writes.shift(),
    { get saving() { return false; } },
    async () => true,
  );
  await handleClose({ preventDefault: () => { prevented = true; } });
  assert.equal(writes.length, 0);
  assert.equal(prevented, true);
  assert.equal(destroyed, false);
});

test("every Settings listener is released even when registration finishes after close", async () => {
  const ts = await import("./transpile.ts");
  const cleanup = source.slice(source.indexOf("  function disposeOnClose"), source.indexOf("  let closingIntensity"));
  const close: (() => void)[] = [];
  const register = Function("onDestroy", ts.transpile(cleanup) + "; return disposeOnClose;")((fn: () => void) => close.push(fn));
  const pending = Promise.withResolvers<() => void>();
  let released = 0;
  register(Promise.resolve(() => released++));
  register(pending.promise);
  register(Promise.reject(new Error("not available")));
  for (const fn of close) fn();
  pending.resolve(() => released++);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(released, 2);
  for (const name of ["repo-changed", "settings-section", "trust-changed", "account-changed"]) {
    assert.ok(source.replace("<string>", "").includes('disposeOnClose(listen("' + name + '"'));
  }
});

test("filtered background source and image keep the Choose Image control", () => {
  const condition = source.match(/\{#if (group.preview === "background"[^}]+)\}<div class="background-choices"><BackgroundChoices/)![1];
  const show = Function("group", "searching", "return " + condition);
  for (const id of ["oxbow.background.source", "oxbow.background.image"]) {
    assert.equal(show({ preview: "background", rows: [{ id }] }, true), true);
  }
  assert.equal(show({ preview: "background", rows: [{ id: "oxbow.background.intensity" }] }, true), false);
});
