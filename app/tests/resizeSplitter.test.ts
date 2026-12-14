import assert from "node:assert/strict";
import { test } from "node:test";
import { resizeSplitter } from "../src/lib/resizeSplitter.ts";

for (const end of ["pointerup", "pointercancel", "lostpointercapture"]) {
  test(`the splitter clears its highlight and saves the width on ${end}`, () => {
    const attributes = new Set<string>();
    const document = new EventTarget();
    const target = Object.assign(new EventTarget(), {
      ownerDocument: document,
      setPointerCapture: (id: number) => assert.equal(id, 1),
      setAttribute: (name: string) => attributes.add(name),
      removeAttribute: (name: string) => attributes.delete(name),
    });
    const deltas: number[] = [];
    let saves = 0;

    resizeSplitter({
      button: 0, isPrimary: true, pointerId: 1, clientX: 100, currentTarget: target,
    } as unknown as PointerEvent, (delta) => deltas.push(delta), () => saves++);

    // A detached captured element sends lostpointercapture to the document.
    const send = (type: string, pointerId: number, clientX = 0) => {
      const lost = type === "lostpointercapture";
      const event = new Event(lost ? "lostpointercapture" : type);
      (lost ? document : target).dispatchEvent(Object.assign(event, { pointerId, clientX }));
    };
    send("pointerleave", 1);
    send("pointermove", 2, 140);
    send(end, 2);
    send("pointermove", 1, 125);
    assert.deepEqual(deltas, [25]);
    assert.ok(attributes.has("data-resizing"));
    assert.equal(saves, 0);

    send(end, 1);
    send("lostpointercapture", 1);
    send("pointermove", 1, 150);
    assert.deepEqual(deltas, [25]);
    assert.ok(!attributes.has("data-resizing"));
    assert.equal(saves, 1);
  });
}

test("vertical drags coalesce in a frame and flush the last movement before saving", () => {
  let draw: (() => void) | null = null;
  const document = Object.assign(new EventTarget(), {
    defaultView: {
      requestAnimationFrame(fn: () => void) { assert.equal(draw, null); draw = fn; return 1; },
      cancelAnimationFrame() { draw = null; },
    },
  });
  const target = Object.assign(new EventTarget(), {
    ownerDocument: document, setPointerCapture() {}, setAttribute() {}, removeAttribute() {},
  });
  const calls: (number | string)[] = [];
  const start = () => resizeSplitter({
    button: 0, isPrimary: true, clientY: 10, pointerId: 1, currentTarget: target,
  } as unknown as PointerEvent, dy => calls.push(dy), () => calls.push("save"), "y");
  const send = (name: string, clientY: number) => target.dispatchEvent(Object.assign(new Event(name), { pointerId: 1, clientY }));
  start();
  send("pointermove", 22);
  send("pointermove", 40);
  assert.deepEqual(calls, []);
  draw!();
  draw = null;
  send("pointermove", 28);
  send("pointerup", 28);
  assert.equal(draw, null);
  assert.deepEqual(calls, [30, 18, "save"]);
  target.setPointerCapture = () => { throw new Error("pointer already released"); };
  start();
  send("pointermove", 99);
  send("pointerup", 99);
  assert.equal(draw, null);
  assert.equal(calls.length, 3);
});
