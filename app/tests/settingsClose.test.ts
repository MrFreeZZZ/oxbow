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
  Function("getCurrentWindow", "backgroundIntensity", "saveIntensity", handler)(
    () => testWindow,
    { get saving() { return writes.length > 0; } },
    async () => writes.shift(),
  );
  await handleClose({ preventDefault: () => { prevented = true; } });
  assert.equal(writes.length, 0);
  assert.equal(prevented, true);
  assert.equal(destroyed, false);
});
