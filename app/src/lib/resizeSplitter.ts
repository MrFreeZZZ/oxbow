export function resizeSplitter(event: PointerEvent, resize: (delta: number) => void, save: () => void, axis: "x" | "y" = "x") {
  if (event.button !== 0 || !event.isPrimary) return;
  const target = event.currentTarget as HTMLElement;
  const { clientX, clientY, pointerId } = event;
  const document = target.ownerDocument;
  try { target.setPointerCapture(pointerId); } catch { return; }
  target.setAttribute("data-resizing", "");

  const win = document.defaultView;
  let frame: number | undefined, delta = 0;
  const flush = () => {
    frame = undefined;
    resize(delta);
  };
  const move = (next: PointerEvent) => {
    if (next.pointerId !== pointerId) return;
    delta = axis === "x" ? next.clientX - clientX : next.clientY - clientY;
    if (!win) flush();
    else frame ??= win.requestAnimationFrame(flush);
  };
  const finish = (next: PointerEvent) => {
    if (next.pointerId !== pointerId) return;
    target.removeEventListener("pointermove", move);
    target.removeEventListener("pointerup", finish);
    target.removeEventListener("pointercancel", finish);
    document.removeEventListener("lostpointercapture", finish, true);
    if (frame !== undefined) {
      win?.cancelAnimationFrame(frame);
      flush();
    }
    target.removeAttribute("data-resizing");
    save();
  };
  target.addEventListener("pointermove", move);
  target.addEventListener("pointerup", finish);
  target.addEventListener("pointercancel", finish);
  // When a captured element is removed, the browser dispatches this event at the document.
  document.addEventListener("lostpointercapture", finish, true);
}
