import { lane } from "./format.ts";
import { lucideArrowUp } from "./icons.ts";
import type { Hunk } from "./types";

/** Editable controls own Escape while focused. A dismissed preview consumes the key. */
export function dismissPreviewOnEscape(event: KeyboardEvent, dismiss: () => void) {
  if (event.key !== "Escape" || event.defaultPrevented) return;
  const target = event.target as HTMLElement | null;
  if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA" || target?.isContentEditable) return;
  dismiss();
  event.preventDefault();
  event.stopPropagation();
}

/** Keep both sides of a large replacement in the preview, even before Lazy draws its rows. */
export function changePreview(hunk: Hunk) {
  let removed = 0;
  let added = 0;
  const lines: Hunk["lines"] = [];
  for (const line of hunk.lines) {
    if (line.kind === "removed" && removed < 3) {
      removed++;
      lines.push(line);
    } else if (line.kind === "added" && added < 3) {
      added++;
      lines.push(line);
    }
    if (removed === 3 && added === 3) break;
  }
  return (lines.length ? lines : hunk.lines.slice(0, 6)).map(line => ({
    kind: line.kind,
    text: line.text.length > 180 ? `${line.text.slice(0, 180)}…` : line.text,
  }));
}

const previewHunks = new WeakMap<Element, Hunk>();

/** Leave preview text in the source hunk until the scroll rail asks for it. */
export function previewHunk(node: HTMLElement, hunk: Hunk) {
  previewHunks.set(node, hunk);
  return { update(next: Hunk) { previewHunks.set(node, next); } };
}

export const DIFF_TOP_THRESHOLD = 132;
export const DIFF_TOP_HEIGHT = 32;
export const DIFF_TOP_MARGIN = 16;

export function shouldShowDiffTop(scrollTop: number): boolean {
  return scrollTop > DIFF_TOP_THRESHOLD;
}

export function diffTopPlacement(clientHeight: number, paddingRight: number): { top: number; right: number } {
  return {
    top: Math.max(8, clientHeight - DIFF_TOP_MARGIN - DIFF_TOP_HEIGHT),
    right: Math.max(0, DIFF_TOP_MARGIN - paddingRight),
  };
}

export function diffTopBehavior(reducedMotion: boolean): ScrollBehavior {
  return reducedMotion ? "instant" : "smooth";
}

export function isFileHeaderStuck(scrollTop: number, top: number, bottom: number, headerHeight: number): boolean {
  return headerHeight > 0 && scrollTop > top + 1 && scrollTop + headerHeight < bottom;
}

const endAnchors = new WeakMap<Element, (preserveViewport: boolean) => void>();
const heightAdjustments = new WeakMap<Element, { from: number; to: number }>();

/** When Lazy replaces an estimate, keep the same rows on screen. */
export function compensateScrollHeight(root: Element, grew: number) {
  const before = root.scrollTop;
  root.scrollTop += grew;
  if (root.scrollTop === before) return;
  const previous = heightAdjustments.get(root);
  heightAdjustments.set(root, { from: previous?.to === before ? previous.from : before, to: root.scrollTop });
}

export function watchScrollPosition(root: Element, changed: () => void) {
  let top = root.scrollTop;
  const onScroll = () => {
    const now = root.scrollTop;
    const adjustment = heightAdjustments.get(root);
    heightAdjustments.delete(root);
    const compensated = adjustment?.from === top && adjustment.to === now;
    const moved = now !== top;
    top = now;
    if (moved && !compensated) changed();
  };
  root.addEventListener("scroll", onScroll, { passive: true });
  return () => root.removeEventListener("scroll", onScroll);
}

/** Release the bottom hold before a jump initiated outside the scrolling pane. */
export function cancelDiffEndAnchor(root: Element | null | undefined, preserveViewport = false) {
  if (root) endAnchors.get(root)?.(preserveViewport);
}

export function diffEndAnchor(root: HTMLElement) {
  let end = 0;
  let ignoreGrowth = false;
  let settle: ReturnType<typeof setTimeout> | undefined;
  const max = () => root.scrollHeight - root.clientHeight;
  function cancel() {
    clearTimeout(settle);
    end = 0;
  }
  function restore(limit: number) {
    if (limit < end || root.scrollTop <= 0) cancel();
    else if (root.scrollTop < limit) root.scrollTop = limit;
  }
  endAnchors.set(root, (preserveViewport) => {
    cancel();
    if (preserveViewport) ignoreGrowth = true;
  });
  return {
    cancel,
    destroy() {
      cancel();
      endAnchors.delete(root);
    },
    sync(previousEnd?: number) {
      const limit = max();
      if (ignoreGrowth) {
        // Expanding context can leave the viewport exactly where the old bottom was.
        if (previousEnd !== undefined || Math.abs(root.scrollTop - limit) > 1) return;
        ignoreGrowth = false;
      }
      const reached = previousEnd ?? limit;
      if (!end && reached > 0 && Math.abs(root.scrollTop - reached) <= 1) {
        // WebKit can report an older scroll limit after painting a larger virtual block.
        end = limit;
        settle = setTimeout(() => {
          restore(max());
          cancel();
        }, 300);
      }
      if (end) restore(limit);
    },
  };
}

function createDiffTopButton(): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "top diff-top";
  button.setAttribute("aria-label", "Go to the top of the diff");
  button.dataset.tooltip = "Go to the Top of the Diff";
  button.hidden = true;

  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", lucideArrowUp);
  svg.append(path);

  button.append(svg);
  return button;
}

/** Fixed overlays still use window coordinates when the diff has paint containment. */
export function placeDiffOverlay(node: HTMLElement, fromHeader = false) {
  // File History also needs to escape the sticky header and its inline-size container.
  const nearest = node.closest(".diff-paint-contained") ?? (fromHeader ? node.closest(".diff-scroll") : null);
  if (!nearest) return;
  let contained = nearest;
  for (;;) {
    const outer = contained.parentElement?.closest(".diff-paint-contained");
    if (!outer) break;
    contained = outer;
  }
  if (!contained.parentNode) return;
  const active = node.ownerDocument.activeElement;
  contained.after(node);
  if (active && active instanceof HTMLElement && node.contains(active) && node.ownerDocument.activeElement !== active) {
    active.focus({ preventScroll: true });
  }
  return { destroy() { node.remove(); } };
}

const MARK_HEIGHT = 12;

/** One navigation rail for the entire scrolling diff, including lazy blocks in every file. */
export function diffScroll(root: HTMLElement, color: number) {
  root.classList.add("diff-scroll", "thin-scroll");
  const endAnchor = diffEndAnchor(root);
  const anchor = document.createElement("div");
  anchor.className = "diff-rail-anchor";
  const rail = document.createElement("nav");
  rail.className = "diff-rail";
  rail.style.setProperty("--diff-rail-color", lane(color));
  rail.style.setProperty("--diff-rail-mark-height", `${MARK_HEIGHT}px`);
  rail.setAttribute("aria-label", "Changes in this diff");
  const topButton = createDiffTopButton();
  anchor.append(rail, topButton);
  root.prepend(anchor);

  type FileRange = { element: HTMLElement; header: HTMLElement | null; top: number; bottom: number; headerHeight: number };
  type Mark = {
    element: HTMLElement;
    button: HTMLButtonElement;
    file?: FileRange;
    index: number;
    top: number;
    bottom: number;
    visible: boolean;
  };
  let marksByElement = new Map<Element, Mark>();
  let filesByElement = new Map<Element, FileRange>();
  let marks: Mark[] = [];
  let files: FileRange[] = [];
  const resizedFiles = new Set<FileRange>();
  let frame = 0;
  let fullMeasurePending = true;
  let structureDirty = true;
  let scrolled = false;
  let focused: Mark | undefined;
  let stuckFile: HTMLElement | undefined;
  let viewHeight = 0;
  let railHeight = 0;
  let measuredEnd = 0;
  let hovered: Mark | null = null;
  let previewMarks: Mark[] = [];
  let escaped = false;
  let dismissTimer: ReturnType<typeof setTimeout> | undefined;
  let scrollingToTop = false;
  let topSettleTimer: ReturnType<typeof setTimeout> | undefined;
  const preview = document.createElement("div");
  preview.className = "diff-preview";
  preview.id = `diff-preview-${crypto.randomUUID()}`;
  preview.setAttribute("role", "tooltip");
  preview.hidden = true;
  anchor.append(preview);
  const previewOverlay = placeDiffOverlay(preview);

  function hidePreview() {
    clearTimeout(dismissTimer);
    if (!hovered) return;
    hovered.button.removeAttribute("aria-describedby");
    hovered = null;
    preview.hidden = true;
    rail.classList.remove("previewing");
    for (const mark of previewMarks) mark.button.style.removeProperty("--mark-width");
    previewMarks = [];
  }

  function dismissSoon() {
    clearTimeout(dismissTimer);
    dismissTimer = setTimeout(hidePreview, 160);
  }

  function showPreview(mark: Mark) {
    clearTimeout(dismissTimer);
    if (hovered === mark) return;
    hidePreview();
    hovered = mark;
    mark.button.setAttribute("aria-describedby", preview.id);
    const path = mark.element.closest<HTMLElement>("section.file")?.dataset.path ?? "Change";
    const title = document.createElement("div");
    title.className = "diff-preview-title";
    title.textContent = path;
    const range = document.createElement("div");
    range.className = "diff-preview-range";
    range.textContent = (mark.element.dataset.diffChange ?? "").slice(path.length).replace(/^ · /, "");
    const code = document.createElement("div");
    code.className = "diff-preview-code";
    const hunk = previewHunks.get(mark.element);
    for (const line of hunk ? changePreview(hunk) : []) {
      const row = document.createElement("div");
      row.className = `diff-preview-line ${line.kind}`;
      // Diff text is repository content, never markup.
      row.textContent = line.text || " ";
      code.append(row);
    }
    preview.replaceChildren(title, range, code);
    preview.hidden = false;
    rail.classList.add("previewing");
    const start = Math.max(0, mark.index - 3);
    const end = Math.min(marks.length, mark.index + 4);
    previewMarks = marks.slice(start, end);
    for (const item of previewMarks) {
      item.button.style.setProperty("--mark-width", `${32 - Math.abs(item.index - mark.index) * 6}px`);
    }
    const box = mark.button.getBoundingClientRect();
    const width = preview.offsetWidth;
    const height = preview.offsetHeight;
    const left = box.right + 12;
    preview.style.left = `${Math.max(8, Math.min(left, window.innerWidth - width - 8))}px`;
    preview.style.top = `${Math.max(8, Math.min(box.top + box.height / 2 - height / 2, window.innerHeight - height - 8))}px`;
  }

  function schedule(measureAll = false, scan = false) {
    fullMeasurePending ||= measureAll;
    structureDirty ||= scan;
    if (!frame) frame = requestAnimationFrame(update);
  }

  function clearScrollingToTop() {
    scrollingToTop = false;
    clearTimeout(topSettleTimer);
    topSettleTimer = undefined;
    delete root.dataset.scrollingToTop;
  }

  function toTop() {
    endAnchor.cancel();
    hidePreview();
    const reduced = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const behavior = diffTopBehavior(reduced);
    if (behavior === "smooth") {
      clearScrollingToTop();
      scrollingToTop = true;
      root.dataset.scrollingToTop = "1";
      topSettleTimer = setTimeout(clearScrollingToTop, 1200);
    } else {
      clearScrollingToTop();
    }
    root.scrollTo({ top: 0, behavior });
  }

  function syncTop(top: number) {
    if (top <= 0 && scrollingToTop) clearScrollingToTop();
    const showTop = shouldShowDiffTop(top);
    const hideRail = marks.length === 0;
    if (topButton.hidden === showTop) topButton.hidden = !showTop;
    if (rail.hidden !== hideRail) rail.hidden = hideRail;
    if (anchor.hidden !== (hideRail && !showTop)) anchor.hidden = hideRail && !showTop;
  }

  function syncStuck(top: number) {
    let start = 0;
    let end = files.length;
    while (start < end) {
      const mid = (start + end) >>> 1;
      if (files[mid].top + 1 < top) start = mid + 1;
      else end = mid;
    }
    const file = files[start - 1];
    const next = file && isFileHeaderStuck(top, file.top, file.bottom, file.headerHeight) ? file.element : undefined;
    if (next === stuckFile) return;
    if (stuckFile) delete stuckFile.dataset.stuck;
    if (next) next.dataset.stuck = "";
    stuckFile = next;
  }

  function jump(mark: Mark) {
    endAnchor.cancel();
    clearScrollingToTop();
    // Read the position afresh: mounting a lazy block can correct its estimated height.
    const top = mark.element.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop;
    root.scrollTo({ top: Math.max(0, top - (mark.file?.headerHeight ?? 0)), behavior: "instant" });
  }

  const resized = new ResizeObserver(entries => {
    for (const { target } of entries) {
      const file = filesByElement.get(target) ?? marksByElement.get(target)?.file;
      if (!file) {
        schedule(true);
        return;
      }
      resizedFiles.add(file);
    }
    schedule();
  });
  let observed = new Set<Element>();
  resized.observe(root);

  function setFocused(mark: Mark | undefined) {
    if (mark === focused) return;
    if (focused) focused.button.tabIndex = -1;
    focused = mark;
    if (mark) mark.button.tabIndex = 0;
  }

  function createMark(element: HTMLElement): Mark {
    const button = document.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    const mark: Mark = { element, button, index: 0, top: 0, bottom: 0, visible: false };
    button.addEventListener("click", () => jump(mark));
    button.addEventListener("pointerenter", () => { if (!escaped) showPreview(mark); });
    button.addEventListener("pointerleave", dismissSoon);
    button.addEventListener("focus", () => {
      escaped = false;
      setFocused(mark);
      showPreview(mark);
    });
    button.addEventListener("blur", dismissSoon);
    return mark;
  }

  function scanElements() {
    const elements = root.querySelectorAll<HTMLElement>("[data-diff-change]");
    files = Array.from(root.querySelectorAll<HTMLElement>("section.file:not(.shut)"), element => ({
      element, header: element.querySelector<HTMLElement>(":scope > header"), top: 0, bottom: 0, headerHeight: 0,
    }));
    filesByElement = new Map(files.map(file => [file.element, file]));
    const nextObserved = new Set<Element>([...elements, ...filesByElement.keys()]);
    for (const element of observed) if (!nextObserved.has(element)) resized.unobserve(element);
    for (const element of nextObserved) if (!observed.has(element)) resized.observe(element);
    observed = nextObserved;
    const previous = marks;
    const nextMarks = new Map<Element, Mark>();
    marks = Array.from(elements, (element, index) => {
      const mark = marksByElement.get(element) ?? createMark(element);
      const file = element.closest<HTMLElement>("section.file");
      mark.file = file ? filesByElement.get(file) : undefined;
      mark.index = index;
      nextMarks.set(element, mark);
      return mark;
    });
    marksByElement = nextMarks;
    return previous;
  }

  function writeButtons(previous: Mark[]) {
    for (const { element, button } of marks) {
      const label = element.dataset.diffChange ?? "Change";
      if (button.getAttribute("aria-label") !== label) button.setAttribute("aria-label", label);
    }
    if (previous.length === marks.length && marks.every((mark, index) => mark === previous[index])) return;

    hidePreview();
    for (const mark of previous) if (!marksByElement.has(mark.element)) mark.button.remove();
    // Reorder around the active button so it stays connected and keeps its focus.
    const active = document.activeElement;
    const activeIndex = marks.findIndex(mark => mark.button === active);
    const placeBefore = (mark: Mark, next: Element | null) => {
      const button = mark.button;
      if (button.parentElement !== rail || button.nextElementSibling !== next) rail.insertBefore(button, next);
      return button;
    };
    let next: Element | null = null;
    for (let i = marks.length - 1; i > activeIndex; i--) next = placeBefore(marks[i], next);
    next = marks[activeIndex]?.button ?? null;
    for (let i = activeIndex - 1; i >= 0; i--) next = placeBefore(marks[i], next);

    if (!focused || !marksByElement.has(focused.element)) {
      setFocused(marks[Math.min(focused?.index ?? 0, marks.length - 1)]);
    }
  }

  function measure() {
    const origin = root.getBoundingClientRect().top - root.scrollTop;
    for (const file of files) {
      const box = file.element.getBoundingClientRect();
      file.top = box.top - origin;
      file.bottom = file.top + box.height;
      if (fullMeasurePending || resizedFiles.has(file)) file.headerHeight = file.header?.getBoundingClientRect().height ?? 0;
    }
    for (const mark of marks) {
      if (!fullMeasurePending && mark.file && !resizedFiles.has(mark.file)) continue;
      const box = mark.element.getBoundingClientRect();
      // Other files can move without changing the positions of their marks inside them.
      mark.top = box.top - origin - (mark.file?.top ?? 0);
      mark.bottom = mark.top + box.height;
    }
    resizedFiles.clear();
  }

  function update() {
    frame = 0;
    const previous = structureDirty ? scanElements() : undefined;
    let placement: ReturnType<typeof diffTopPlacement> | undefined;
    const previousRailHeight = railHeight;
    if (fullMeasurePending || resizedFiles.size) {
      viewHeight = root.clientHeight;
      const paddingRight = parseFloat(getComputedStyle(root).paddingRight) || 0;
      placement = diffTopPlacement(viewHeight, paddingRight);
      railHeight = Math.min(marks.length * MARK_HEIGHT, Math.max(0, viewHeight - 16));
      const end = root.scrollHeight - viewHeight;
      if (end > measuredEnd && !scrollingToTop) endAnchor.sync(measuredEnd);
      measuredEnd = end;
      measure();
    }
    fullMeasurePending = structureDirty = false;

    const top = root.scrollTop;
    const bottom = top + viewHeight;
    const isVisible = (mark: Mark) => {
      const fileTop = mark.file?.top ?? 0;
      return mark.bottom + fileTop > top + (mark.file?.headerHeight ?? 0) && mark.top + fileTop < bottom;
    };
    // Read the rail's scroll position before updating styles or classes.
    if (marks.length * MARK_HEIGHT > railHeight && !rail.matches(":hover, :focus-within")) {
      const first = marks.find(isVisible);
      if (first) {
        const y = first.index * MARK_HEIGHT;
        const scroll = rail.scrollTop;
        if (y < scroll || y + MARK_HEIGHT > scroll + railHeight) {
          // A newly sized rail may still clamp to its old scroll range in this frame.
          if (previous || railHeight !== previousRailHeight) schedule();
          else rail.scrollTop = y - railHeight / 2;
        }
      }
    }
    if (previous) writeButtons(previous);
    if (placement) {
      topButton.style.top = `${placement.top}px`;
      topButton.style.right = `${placement.right}px`;
      rail.style.maxHeight = `${Math.max(0, viewHeight - 16)}px`;
      rail.style.top = `${Math.max(8, (viewHeight - railHeight) / 2)}px`;
    }
    if (scrolled) {
      scrolled = false;
      hidePreview();
    }
    syncTop(top);
    syncStuck(top);
    for (const mark of marks) {
      const visible = isVisible(mark);
      if (visible === mark.visible) continue;
      mark.button.classList.toggle("visible", visible);
      mark.visible = visible;
    }
  }

  function onKey(event: KeyboardEvent) {
    const index = marks.findIndex(mark => mark.button === event.target);
    if (index < 0) return;
    let next: number;
    switch (event.key) {
      case "ArrowDown": next = Math.min(index + 1, marks.length - 1); break;
      case "ArrowUp": next = Math.max(index - 1, 0); break;
      case "Home": next = 0; break;
      case "End": next = marks.length - 1; break;
      default: return;
    }
    event.preventDefault();
    marks[next].button.focus({ preventScroll: true });
    rail.scrollTop = next * MARK_HEIGHT - railHeight / 2;
    jump(marks[next]);
  }

  const changed = new MutationObserver(records => {
    const structure = "section.file, [data-diff-change]";
    let movedFiles = false;
    for (const { target, type, addedNodes, removedNodes } of records) {
      if (anchor.contains(target)) continue;
      if (type === "attributes") return schedule(true, true);
      if (target instanceof Element && target.closest(".lazy, .hunk, [data-context-fold]")) continue;
      if ([...addedNodes, ...removedNodes].some(node =>
        node instanceof Element && (node.matches(structure) || node.querySelector(structure)))) return schedule(true, true);
      // Content between files, such as the Amend list, can move files without resizing them.
      if (!(target instanceof Element && target.closest("section.file"))) movedFiles = true;
    }
    if (movedFiles) schedule(true);
  });
  changed.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-diff-change", "data-diff-expanded"] });
  const onScroll = () => {
    if (scrollingToTop && root.scrollTop <= 0) clearScrollingToTop();
    if (!scrollingToTop) endAnchor.sync();
    scrolled = true;
    schedule();
  };
  const onResize = () => { hidePreview(); schedule(true); };
  const onInterrupt = (event: Event) => {
    endAnchor.cancel();
    if (!scrollingToTop) return;
    if (event.target instanceof Node && topButton.contains(event.target)) return;
    clearScrollingToTop();
  };
  const onDrag = (event: PointerEvent) => { if (event.buttons) endAnchor.cancel(); };
  const onEscape = (event: KeyboardEvent) => {
    if (root.closest("[inert]")) return;
    if (!hovered || event.key !== "Escape" || document.querySelector('[role="menu"]:not([inert] *)')) return;
    const modal = (event.target as Element | null)?.closest?.('[aria-modal="true"]');
    if (modal && !modal.contains(root)) return;
    dismissPreviewOnEscape(event, () => {
      // Shrinking the rail can put another mark under a stationary pointer.
      escaped = true;
      hidePreview();
    });
  };
  rail.addEventListener("pointermove", event => {
    if (!escaped || (!event.movementX && !event.movementY)) return;
    escaped = false;
    const button = (event.target as Element).closest("button");
    const mark = marks.find(item => item.button === button);
    if (mark) showPreview(mark);
  });
  topButton.addEventListener("click", toTop);
  preview.addEventListener("pointerenter", () => clearTimeout(dismissTimer));
  preview.addEventListener("pointerleave", dismissSoon);
  rail.addEventListener("scroll", hidePreview, { passive: true });
  window.addEventListener("resize", onResize);
  document.addEventListener("keydown", onEscape, true);
  root.addEventListener("scroll", onScroll, { passive: true });
  root.addEventListener("wheel", onInterrupt, { passive: true });
  root.addEventListener("touchstart", onInterrupt, { passive: true });
  root.addEventListener("touchmove", endAnchor.cancel, { passive: true });
  root.addEventListener("pointerdown", onInterrupt);
  root.addEventListener("pointermove", onDrag, { passive: true });
  root.addEventListener("keydown", onInterrupt);
  rail.addEventListener("keydown", onKey);
  schedule(true, true);
  return {
    update(color: number) {
      rail.style.setProperty("--diff-rail-color", lane(color));
    },
    destroy() {
      endAnchor.destroy();
      hidePreview();
      clearScrollingToTop();
      cancelAnimationFrame(frame);
      changed.disconnect();
      resized.disconnect();
      topButton.removeEventListener("click", toTop);
      root.removeEventListener("scroll", onScroll);
      root.removeEventListener("wheel", onInterrupt);
      root.removeEventListener("touchstart", onInterrupt);
      root.removeEventListener("touchmove", endAnchor.cancel);
      root.removeEventListener("pointerdown", onInterrupt);
      root.removeEventListener("pointermove", onDrag);
      root.removeEventListener("keydown", onInterrupt);
      window.removeEventListener("resize", onResize);
      document.removeEventListener("keydown", onEscape, true);
      rail.removeEventListener("keydown", onKey);
      if (stuckFile) delete stuckFile.dataset.stuck;
      previewOverlay?.destroy();
      anchor.remove();
      root.classList.remove("diff-scroll", "thin-scroll");
    },
  };
}
