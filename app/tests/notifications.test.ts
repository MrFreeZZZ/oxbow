import assert from "node:assert/strict";
import test from "node:test";
import {
  NOTIFICATION_POSITIONS,
  NOTIFICATION_STYLES,
  notificationPositionLabel,
  notificationPreviewText,
  notificationStyleLabel,
} from "../src/lib/notifications.ts";

test("notification position and style options match expected defaults and labels", () => {
  assert.deepEqual(
    NOTIFICATION_POSITIONS.map((item) => item.value),
    ["bottomCenter", "bottomRight", "topRight", "topCenter"],
  );
  assert.deepEqual(
    NOTIFICATION_STYLES.map((item) => item.value),
    ["softGraphite", "softSteel", "smoky", "classic"],
  );
  assert.equal(notificationPositionLabel("topCenter"), "Top center");
  assert.equal(notificationStyleLabel("softGraphite"), "Soft graphite");
  assert.equal(notificationPreviewText("bottomRight", "classic"), "Bottom right · Classic.");
});
