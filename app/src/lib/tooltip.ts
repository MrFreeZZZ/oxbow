let nextId = 0;
type Message = string | (() => string);

/** Pointing and keyboard focus share one dismissible description, outside clipping panels. */
export function tooltip(button: HTMLElement, message?: Message) {
  let tip: HTMLElement | null = null;
  let timer: number | undefined;
  let previous: string | null;

  function hide() {
    window.clearTimeout(timer);
    if (!tip) return;
    if (previous) button.setAttribute("aria-describedby", previous);
    else button.removeAttribute("aria-describedby");
    tip.remove();
    tip = null;
    document.removeEventListener("keydown", dismiss, true);
    window.removeEventListener("scroll", hide, true);
    window.removeEventListener("resize", hide);
  }
  function dismiss(event: KeyboardEvent) {
    if (event.key !== "Escape" || !tip) return;
    event.preventDefault();
    event.stopPropagation();
    hide();
  }
  function show() {
    if (!message || tip || !button.isConnected) return;
    const rect = button.getBoundingClientRect();
    tip = document.createElement("div");
    tip.className = "action-tooltip";
    tip.id = `action-tooltip-${++nextId}`;
    tip.setAttribute("role", "tooltip");
    tip.textContent = typeof message === "function" ? message() : message;
    previous = button.getAttribute("aria-describedby");
    button.setAttribute("aria-describedby", [previous, tip.id].filter(Boolean).join(" "));
    document.body.append(tip);
    const menu = button.closest('[role="menu"]')?.getBoundingClientRect();
    const { width, height } = tip.getBoundingClientRect();
    let x = rect.left + (rect.width - width) / 2;
    let y = rect.bottom + 6;
    if (menu && (menu.left > width + 14 || menu.right + width + 14 < innerWidth)) {
      x = menu.left > width + 14 ? menu.left - width - 6 : menu.right + 6;
      y = rect.top;
    } else if (y + height > innerHeight - 8) y = rect.top - height - 6;
    tip.style.left = Math.max(8, Math.min(x, innerWidth - width - 8)) + "px";
    tip.style.top = Math.max(8, Math.min(y, innerHeight - height - 8)) + "px";
    document.addEventListener("keydown", dismiss, true);
    window.addEventListener("scroll", hide, true);
    window.addEventListener("resize", hide);
  }
  function schedule() {
    if (!message) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(show, 450);
  }
  function focus() {
    if (button.matches(":focus-visible")) schedule();
  }
  const events = { focus, pointerenter: schedule, pointerleave: hide, blur: hide, pointerdown: hide, click: hide };
  function listen(on: boolean) {
    for (const [type, fn] of Object.entries(events)) {
      if (on) button.addEventListener(type, fn);
      else button.removeEventListener(type, fn);
    }
  }
  if (message) listen(true);
  return {
    update(value?: Message) {
      if (message === value) return;
      hide();
      if (!!value !== !!message) listen(!!value);
      message = value;
    },
    destroy() { hide(); listen(false); },
  };
}
