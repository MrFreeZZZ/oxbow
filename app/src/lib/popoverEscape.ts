import { isImeEscape } from "./shortcuts.ts";

// Window popovers share one Escape handler so the latest one closes before the view underneath.
const open: { node: HTMLElement; close: () => void }[] = [];

function onKey(event: KeyboardEvent) {
  if (event.key !== "Escape" || event.defaultPrevented || isImeEscape(event)) return;
  if (document.querySelector('[role="menu"]:not([inert] *)')) return;
  for (let i = open.length - 1; i >= 0; i--) {
    const entry = open[i];
    if (entry.node.closest("[inert]")) continue;
    const modal = document.querySelector('[aria-modal="true"]:not([inert] *)');
    if (modal && !modal.contains(entry.node)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    entry.close();
    return;
  }
}

export function popoverEscape(node: HTMLElement, close: () => void) {
  const entry = { node, close };
  if (!open.length) window.addEventListener("keydown", onKey, true);
  open.push(entry);
  return {
    update(close: () => void) {
      entry.close = close;
    },
    destroy() {
      open.splice(open.indexOf(entry), 1);
      if (!open.length) window.removeEventListener("keydown", onKey, true);
    },
  };
}
