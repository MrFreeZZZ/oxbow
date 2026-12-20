import { isImeEscape } from "./shortcuts.ts";

const DELAY = 250;
const messages = new WeakMap<Element, () => string>();

/** Some descriptions, such as a tab's current branch, are only known at hover time. */
export function tooltip(node: HTMLElement, read: () => string) {
  node.dataset.tooltip = "";
  messages.set(node, read);
  return {
    update(next: () => string) { messages.set(node, next); },
    destroy() { messages.delete(node); },
  };
}

function position(tip: HTMLElement, owner: Element) {
  const rect = owner.getBoundingClientRect();
  const menu = owner.closest('[role="menu"]')?.getBoundingClientRect();
  const { width, height } = tip.getBoundingClientRect();
  let x = rect.left + (rect.width - width) / 2;
  let y = rect.bottom + 6;
  if (menu && (menu.left > width + 14 || menu.right + width + 14 < innerWidth)) {
    x = menu.left > width + 14 ? menu.left - width - 6 : menu.right + 6;
    y = rect.top;
  } else if (y + height > innerHeight - 8) y = rect.top - height - 6;
  tip.style.left = Math.max(8, Math.min(x, innerWidth - width - 8)) + "px";
  tip.style.top = Math.max(8, Math.min(y, innerHeight - height - 8)) + "px";
}

/** One timer and description per window, including virtual rows and disabled controls. */
export function installTooltips() {
  let owner: Element | null = null;
  let timer: number | undefined;
  const tip = document.createElement("div");
  tip.className = "action-tooltip";
  tip.id = "action-tooltip";
  tip.setAttribute("role", "tooltip");

  function hide() {
    if (!owner) return;
    window.clearTimeout(timer);
    observer.disconnect();
    if (tip.parentNode) {
      const ids = owner.getAttribute("aria-describedby")?.split(/\s+/).filter(id => id !== tip.id);
      if (ids?.length) owner.setAttribute("aria-describedby", ids.join(" "));
      else owner.removeAttribute("aria-describedby");
      tip.remove();
    }
    owner = null;
  }

  // A virtual row may be removed or reused without sending pointerout.
  const observer = new MutationObserver(records => {
    if (!owner?.isConnected || records.some(record => record.type === "attributes")) hide();
  });

  function show() {
    if (!owner?.getClientRects().length || owner.closest("[inert]")) return hide();
    const message = messages.get(owner)?.() ?? owner.getAttribute("data-tooltip");
    if (!message) return hide();
    tip.textContent = message;
    (owner.closest("dialog[open]") ?? document.body).append(tip);
    const previous = owner.getAttribute("aria-describedby");
    owner.setAttribute("aria-describedby", [previous, tip.id].filter(Boolean).join(" "));
    position(tip, owner);
    observer.observe(document.body, { childList: true, subtree: true });
    observer.observe(owner, { attributes: true, attributeFilter: ["data-tooltip"] });
  }

  function schedule(next: Element | null) {
    if (owner === next) return;
    hide();
    owner = next;
    if (owner) timer = window.setTimeout(show, DELAY);
  }

  function target(node: EventTarget | null) {
    return node instanceof Element ? node.closest("[data-tooltip]") : null;
  }

  document.addEventListener("pointerover", event => {
    if (event.buttons || event.pointerType === "touch") return;
    const next = target(event.target);
    if (!next || next !== target(event.relatedTarget)) schedule(next);
  }, true);
  document.addEventListener("pointerout", event => {
    if (owner && owner === target(event.target) && owner !== target(event.relatedTarget)) hide();
  }, true);
  document.addEventListener("focus", event => {
    const node = event.target;
    schedule(node instanceof Element && node.matches("[data-tooltip]:focus-visible") ? node : null);
  }, true);
  document.addEventListener("blur", hide, true);
  document.addEventListener("pointerdown", hide, true);
  document.addEventListener("click", hide, true);
  window.addEventListener("blur", hide);
  window.addEventListener("resize", hide);
  window.addEventListener("scroll", hide, true);
  window.addEventListener("keydown", event => {
    if (!owner || event.key !== "Escape" || isImeEscape(event)) return;
    if (tip.isConnected) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
    hide();
  }, true);
}
